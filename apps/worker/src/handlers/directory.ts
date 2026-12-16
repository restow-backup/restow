/**
 * `directory` queue: Entra directory sync for one M365 source.
 *
 * The engine lives in @restow/core (directory/sync.ts) and never touches the
 * database; this handler supplies what it needs from Postgres and the process
 * environment: the Graph client for the source's customer tenant and a
 * repository that loads the directory state from `sources.config` and
 * `protected_objects`, and commits one run (users, objects, orphans, delta
 * link) in a single tenant-pinned transaction. The outcome (counts, warnings,
 * or the failure reason) is written back to the source so the UI shows it
 * without reading job logs. While the run goes on, its phase and every wait
 * Microsoft Graph imposes are kept in `jobs.payload.runtime` (the backup
 * handler's PhaseRecorder), so the directory view can show the pause.
 *
 * A run enumerates the whole directory when there is no delta link yet, when
 * an admin asked for it, and at least every DIRECTORY_FULL_SYNC_HOURS; in
 * between it reads only the changes.
 *
 * The backup app registration is resolved when the Graph client is built,
 * exactly as the backup handler does it (../entra-app.ts): the environment's
 * ENTRA_CLIENT_* when set, otherwise the registration saved under Settings →
 * Microsoft 365. A source may carry its own client secret in `secret_ref`,
 * which takes precedence.
 *
 * Environment:
 *   DIRECTORY_FULL_SYNC_HOURS  hours between full enumerations (default 24)
 */
import { randomUUID } from "node:crypto";
import {
  type BackupJobPayload,
  ClientCredentialsTokenProvider,
  capWarnings,
  type DirectoryCommit,
  DirectoryConflictError,
  type DirectoryJobPayload,
  type DirectoryLastRun,
  type DirectoryPlan,
  type DirectoryRepository,
  type DirectorySnapshot,
  type DirectorySyncResult,
  type FailureRecord,
  FetchGraphClient,
  type FirstBackupCandidate,
  FULL_SYNC_INTERVAL_MS,
  fullSyncReason,
  type GraphClient,
  type GroupMailboxPlan,
  type GroupMembership,
  JobAbortedError,
  type KnownGroupMailbox,
  type KnownObject,
  type KnownSite,
  type Logger,
  type MembershipsRecord,
  membershipRoles,
  type NewlyActiveObject,
  needsFirstBackup,
  type ObjectStatusReason,
  type PlannedObject,
  protectionVersion,
  readDirectoryState,
  readProtection,
  type SitePlan,
  syncDirectory,
  type ThrottleInfo,
  toRefreshCallback,
  toTokenCallback,
  writeDirectoryState,
} from "@restow/core";
import {
  countTenantLicensedMailboxes,
  type Database,
  directoryMemberships,
  type FailureRecordJson,
  jobs,
  protectedObjects,
  readLicenseLimits,
  type Source,
  safeErrorMessage,
  snapshots,
  sources,
  tenants,
  users,
} from "@restow/db";
import { and, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import type PgBoss from "pg-boss";
import { appendAuditEntry } from "../audit.js";
import { type EntraAppLookup, processEntraApp } from "../entra-app.js";
import { jobFailureRecord } from "../failure.js";
import { raiseInactiveNotices } from "../inactive-notices.js";
import { pgBossExecutor } from "../pg-boss-tx.js";
import type { TenantTx, TenantTxRunner } from "../progress.js";
import { sendOptionsFor } from "../queues.js";
import {
  appCredentialsForSource,
  bossFor,
  mergeJobPayload,
  PhaseRecorder,
  RUNTIME_KEY,
} from "./backup.js";
import {
  InvalidPayloadError,
  type JobHandler,
  tenantRunner,
  type WorkerJobContext,
} from "./framework.js";

type Env = Record<string, string | undefined>;

/** Rows per statement for batched reads and writes. */
const ROW_BATCH = 500;
/**
 * Membership rows per DELETE or INSERT statement (#89): a few hundred kilobytes of array
 * literals at most, whatever the size of the group.
 */
export const MEMBERSHIP_WRITE_SLICE = 5000;

/**
 * Builds the Graph client for a source, reporting every throttling wait to
 * `throttled`; injectable so tests use the fake Graph.
 */
export type GraphClientFactory = (
  source: Source,
  ctx: WorkerJobContext,
  throttled: (info: ThrottleInfo) => void,
) => Promise<GraphClient>;

export interface DirectoryHandlerDeps {
  readonly graphClientFor: GraphClientFactory;
  /** Longest time between full enumerations. */
  readonly fullSyncIntervalMs?: number;
}

/**
 * A Postgres array literal sent as one parameter, so a chunk of thousands of memberships is one
 * statement with three parameters instead of one per value. Only for values without commas,
 * quotes, braces or spaces: uuids from the database and the two membership roles.
 */
function arrayLiteral(values: readonly string[]): string {
  return `{${values.join(",")}}`;
}

function chunks<T>(items: readonly T[], size = ROW_BATCH): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    result.push(items.slice(i, i + size));
  }
  return result;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** DIRECTORY_FULL_SYNC_HOURS as milliseconds; invalid values fall back to the default. */
export function fullSyncIntervalFrom(env: Env): number {
  const hours = Number(env.DIRECTORY_FULL_SYNC_HOURS?.trim());
  return Number.isFinite(hours) && hours > 0 ? hours * 60 * 60 * 1000 : FULL_SYNC_INTERVAL_MS;
}

/** Client-credentials Graph client for the source's customer tenant. */
export async function graphClientForSource(
  source: Source,
  ctx: WorkerJobContext,
  throttled: (info: ThrottleInfo) => void,
  entraApp: EntraAppLookup = processEntraApp,
): Promise<GraphClient> {
  if (!source.entraTenantId) {
    throw new InvalidPayloadError(
      `source "${source.name}" has no Entra tenant id; admin consent is outstanding`,
    );
  }
  // A missing or unusable registration is configuration, not a transient
  // failure: it is rejected without retry (InvalidPayloadError).
  const app = await appCredentialsForSource({ ctx, source }, { entraApp });
  const tokens = new ClientCredentialsTokenProvider({ tenantId: source.entraTenantId, app });
  return new FetchGraphClient({
    accessTokenProvider: toTokenCallback(tokens),
    refreshAccessToken: toRefreshCallback(tokens),
    onThrottle: throttled,
    signal: ctx.signal,
  });
}

// ---------------------------------------------------------------------------
// Postgres repository
// ---------------------------------------------------------------------------

async function selectSource(
  tx: TenantTx,
  tenantId: string,
  sourceId: string,
  lock: boolean,
): Promise<Source> {
  const query = tx
    .select()
    .from(sources)
    .where(and(eq(sources.tenantId, tenantId), eq(sources.id, sourceId)));
  const [row] = await (lock ? query.for("update") : query).limit(1);
  if (!row) {
    throw new Error(`source ${sourceId} no longer exists`);
  }
  return row;
}

/** Unique violation, possibly wrapped by the driver layer. */
function isUniqueViolation(error: unknown): boolean {
  const candidate = error as { code?: string; cause?: { code?: string } } | null;
  return (candidate?.code ?? candidate?.cause?.code) === "23505";
}

/** Loads and commits the directory of one source. */
export class PgDirectoryRepository implements DirectoryRepository {
  constructor(
    private readonly run: TenantTxRunner,
    private readonly tenantId: string,
    private readonly sourceId: string,
    private readonly logger: Logger,
    /**
     * How many more mailboxes the licence covers across the installation (docs/LICENSING.md
     * "Limits"); null: no limit. Absent: no limit is applied (tests, installations without one).
     */
    private readonly mailboxRoom?: () => Promise<number | null>,
  ) {}

  async load(): Promise<DirectorySnapshot> {
    return this.run(async (tx) => {
      const source = await selectSource(tx, this.tenantId, this.sourceId, false);
      const rows = await tx
        .select({
          externalId: protectedObjects.externalId,
          kind: protectedObjects.kind,
          status: protectedObjects.status,
          statusReason: protectedObjects.statusReason,
          origin: protectedObjects.origin,
          displayName: protectedObjects.displayName,
          ownerId: users.entraObjectId,
          ownerUpn: users.upn,
          ownerEmail: users.email,
        })
        .from(protectedObjects)
        .leftJoin(users, eq(protectedObjects.userId, users.id))
        .where(
          and(
            eq(protectedObjects.tenantId, this.tenantId),
            eq(protectedObjects.sourceId, this.sourceId),
            ne(protectedObjects.kind, "imap"),
          ),
        );
      // Sites and group mailboxes belong to no user: they are planned apart (core
      // directory/sites.ts, group-mailboxes.ts), and must never reach the users' plan,
      // which orphans objects without an owner.
      const knownSites: KnownSite[] = rows
        .filter((row) => row.kind === "site")
        .map((row) => ({
          externalId: row.externalId,
          status: row.status,
          statusReason: row.statusReason,
          origin: row.origin,
          displayName: row.displayName,
        }));
      const knownGroups: KnownGroupMailbox[] = rows
        .filter((row) => row.kind === "group")
        .map((row) => ({
          externalId: row.externalId,
          status: row.status,
          origin: row.origin,
          displayName: row.displayName,
        }));
      const known: KnownObject[] = rows.flatMap((row) =>
        row.kind === "imap" || row.kind === "site" || row.kind === "group"
          ? []
          : [
              {
                externalId: row.externalId,
                kind: row.kind,
                status: row.status,
                statusReason: row.statusReason,
                origin: row.origin,
                displayName: row.displayName,
                owner:
                  row.ownerId && row.ownerEmail
                    ? { entraObjectId: row.ownerId, upn: row.ownerUpn, email: row.ownerEmail }
                    : null,
              },
            ],
      );
      const state = readDirectoryState(source.config);
      return {
        deltaLink: state.deltaLink,
        known,
        sharedOrBlockedIds: new Set(state.sharedOrBlockedIds),
        protection: readProtection(source.config),
        version: protectionVersion(source.config),
        knownSites,
        knownGroups,
        groupsDeltaLink: state.groupsDeltaLink,
        membershipsSyncedAt: state.membershipsSyncedAt,
        membershipsRetryIds: state.membershipsRetryIds,
      };
    });
  }

  /**
   * Replace the stored membership of each group of the part and of its group-connected site
   * (#89), in one tenant-pinned transaction: rows of people no longer listed go, new ones come,
   * a changed role is updated, everything else stays untouched. The difference to the stored
   * rows is worked out here and sent in slices of {@link MEMBERSHIP_WRITE_SLICE} rows, so a group
   * with tens of thousands of members is several bounded statements, not one huge parameter.
   * A group the source does not have as an object, and a person not in the directory table,
   * are skipped. Returns the groups whose site is not (yet) an object of the source.
   */
  async writeMemberships(memberships: readonly GroupMembership[]): Promise<readonly string[]> {
    if (memberships.length === 0) {
      return [];
    }
    return this.run(async (tx) => {
      const externalIds = [
        ...new Set(
          memberships.flatMap((membership) =>
            membership.siteId ? [membership.groupId, membership.siteId] : [membership.groupId],
          ),
        ),
      ];
      const objects = new Map<string, string>();
      for (const batch of chunks(externalIds)) {
        const rows = await tx
          .select({
            id: protectedObjects.id,
            kind: protectedObjects.kind,
            externalId: protectedObjects.externalId,
          })
          .from(protectedObjects)
          .where(
            and(
              eq(protectedObjects.tenantId, this.tenantId),
              eq(protectedObjects.sourceId, this.sourceId),
              inArray(protectedObjects.kind, ["group", "site"]),
              inArray(protectedObjects.externalId, batch),
            ),
          );
        for (const row of rows) {
          objects.set(`${row.kind}:${row.externalId}`, row.id);
        }
      }
      const entraIds = [
        ...new Set(memberships.flatMap((membership) => [...membershipRoles(membership).keys()])),
      ];
      const people = new Map<string, string>();
      for (const batch of chunks(entraIds)) {
        const rows = await tx
          .select({ id: users.id, entraObjectId: users.entraObjectId })
          .from(users)
          .where(and(eq(users.tenantId, this.tenantId), inArray(users.entraObjectId, batch)));
        for (const row of rows) {
          if (row.entraObjectId) {
            people.set(row.entraObjectId, row.id);
          }
        }
      }

      // Object id -> (user id -> role), as Graph lists it now.
      const wanted = new Map<string, Map<string, "owner" | "member">>();
      const siteMissing: string[] = [];
      for (const membership of memberships) {
        const group = objects.get(`group:${membership.groupId}`);
        // An unknown site (undefined) keeps its rows; a group without one has nothing to add.
        const site = membership.siteId ? objects.get(`site:${membership.siteId}`) : undefined;
        if (membership.siteId && !site) {
          // Not listed by the sites discovery yet (a Team created a moment ago): next run.
          siteMissing.push(membership.groupId);
        }
        const roles = membershipRoles(membership);
        for (const objectId of [group, site]) {
          if (!objectId || wanted.has(objectId)) {
            continue;
          }
          const rows = new Map<string, "owner" | "member">();
          for (const [entraId, role] of roles) {
            const userId = people.get(entraId);
            if (userId) {
              rows.set(userId, role);
            }
          }
          wanted.set(objectId, rows);
        }
      }
      if (wanted.size === 0) {
        return siteMissing;
      }

      const removed: Array<[string, string]> = [];
      const upserts: Array<[string, string, "owner" | "member"]> = [];
      const stored = new Map<string, Map<string, string>>();
      for (const batch of chunks([...wanted.keys()])) {
        const rows = await tx
          .select({
            objectId: directoryMemberships.protectedObjectId,
            userId: directoryMemberships.userId,
            role: directoryMemberships.role,
          })
          .from(directoryMemberships)
          .where(
            and(
              eq(directoryMemberships.tenantId, this.tenantId),
              inArray(directoryMemberships.protectedObjectId, batch),
            ),
          );
        for (const row of rows) {
          let byUser = stored.get(row.objectId);
          if (!byUser) {
            byUser = new Map();
            stored.set(row.objectId, byUser);
          }
          byUser.set(row.userId, row.role);
        }
      }
      for (const [objectId, rows] of wanted) {
        const before = stored.get(objectId) ?? new Map<string, string>();
        for (const userId of before.keys()) {
          if (!rows.has(userId)) {
            removed.push([objectId, userId]);
          }
        }
        for (const [userId, role] of rows) {
          if (before.get(userId) !== role) {
            upserts.push([objectId, userId, role]);
          }
        }
      }
      for (let i = 0; i < removed.length; i += MEMBERSHIP_WRITE_SLICE) {
        const slice = removed.slice(i, i + MEMBERSHIP_WRITE_SLICE);
        await tx.execute(sql`
          DELETE FROM directory_memberships d
          USING unnest(
            ${arrayLiteral(slice.map(([objectId]) => objectId))}::uuid[],
            ${arrayLiteral(slice.map(([, userId]) => userId))}::uuid[]
          ) AS n(object_id, user_id)
          WHERE d.tenant_id = ${this.tenantId}::uuid
            AND d.protected_object_id = n.object_id
            AND d.user_id = n.user_id
        `);
      }
      for (let i = 0; i < upserts.length; i += MEMBERSHIP_WRITE_SLICE) {
        const slice = upserts.slice(i, i + MEMBERSHIP_WRITE_SLICE);
        await tx.execute(sql`
          INSERT INTO directory_memberships (tenant_id, protected_object_id, user_id, role)
          SELECT ${this.tenantId}::uuid, n.object_id, n.user_id, n.role
          FROM unnest(
            ${arrayLiteral(slice.map(([objectId]) => objectId))}::uuid[],
            ${arrayLiteral(slice.map(([, userId]) => userId))}::uuid[],
            ${arrayLiteral(slice.map(([, , role]) => role))}::text[]
          )
            AS n(object_id, user_id, role)
          ON CONFLICT (protected_object_id, user_id) DO UPDATE
            SET role = excluded.role, updated_at = now()
            WHERE ${directoryMemberships}.role IS DISTINCT FROM excluded.role
        `);
      }
      return siteMissing;
    });
  }

  async recordMemberships(record: MembershipsRecord): Promise<void> {
    await this.run(async (tx) => {
      const source = await selectSource(tx, this.tenantId, this.sourceId, true);
      const state = readDirectoryState(source.config);
      await tx
        .update(sources)
        .set({
          config: writeDirectoryState(source.config, {
            ...state,
            membershipsSyncedAt:
              record.syncedAt === undefined ? state.membershipsSyncedAt : record.syncedAt,
            membershipsRetryIds: record.retryIds,
          }),
        })
        .where(eq(sources.id, this.sourceId));
    });
  }

  async commit(commit: DirectoryCommit, expectedVersion: string): Promise<void> {
    const room = this.mailboxRoom ? await this.mailboxRoom() : null;
    await this.run(async (tx) => {
      // The lock serialises this commit with rule and override edits from the API.
      const source = await selectSource(tx, this.tenantId, this.sourceId, true);
      if (protectionVersion(source.config) !== expectedVersion) {
        throw new DirectoryConflictError();
      }
      const userIds = await this.upsertUsers(tx, commit.plan);
      const limited = await this.withinMailboxLimit(tx, commit.plan, room);
      if (limited.skipped > 0) {
        this.logger.warn(
          "directory sync left mailboxes out: the licence's mailbox limit is reached",
          {
            skipped: limited.skipped,
          },
        );
      }
      await this.writeObjects(tx, limited.objects, userIds);
      await this.orphanObjects(tx, commit.plan.orphanExternalIds, commit.plan.orphanReasons);
      if (commit.sites) {
        await this.writeSites(tx, commit.sites);
        await this.orphanObjects(tx, commit.sites.orphanExternalIds, commit.sites.orphanReasons);
      }
      if (commit.groups) {
        await this.writeGroups(tx, commit.groups);
        await this.orphanObjects(tx, commit.groups.orphanExternalIds);
      }
      const state = readDirectoryState(source.config);
      await tx
        .update(sources)
        .set({
          config: writeDirectoryState(source.config, {
            ...state,
            deltaLink: commit.deltaLink,
            groupsDeltaLink: commit.groupsDeltaLink ?? state.groupsDeltaLink,
            sharedOrBlockedIds: commit.plan.sharedOrBlockedIds,
            mailboxLimit:
              limited.skipped > 0
                ? { skipped: limited.skipped, at: new Date().toISOString() }
                : null,
            lastFullSyncAt: commit.fullSyncAt ?? state.lastFullSyncAt,
          }),
        })
        .where(eq(sources.id, this.sourceId));
    });
  }

  /**
   * The licence's mailbox limit (docs/LICENSING.md "Limits") on the mailboxes this run would
   * protect for the first time or again: a mailbox of an account that can sign in, planned
   * active and not active yet, counts. Beyond the room left, such mailboxes are written as
   * excluded instead; what is protected already never changes. The next run plans them again
   * and protects them once there is room (a larger key, mailboxes given up elsewhere).
   */
  private async withinMailboxLimit(
    tx: TenantTx,
    plan: DirectoryPlan,
    room: number | null,
  ): Promise<{ objects: DirectoryPlan["objects"]; skipped: number }> {
    if (room === null) {
      return { objects: plan.objects, skipped: 0 };
    }
    const sharedOrBlocked = new Set(plan.sharedOrBlockedIds);
    const planned = plan.objects.filter(
      (object) =>
        object.kind === "mailbox" &&
        object.status === "active" &&
        !sharedOrBlocked.has(object.ownerId),
    );
    if (planned.length === 0) {
      return { objects: plan.objects, skipped: 0 };
    }
    const active = new Set<string>();
    for (const batch of chunks(planned.map((object) => object.externalId))) {
      const rows = await tx
        .select({ externalId: protectedObjects.externalId })
        .from(protectedObjects)
        .where(
          and(
            eq(protectedObjects.tenantId, this.tenantId),
            eq(protectedObjects.sourceId, this.sourceId),
            eq(protectedObjects.status, "active"),
            inArray(protectedObjects.externalId, batch),
          ),
        );
      for (const row of rows) {
        active.add(row.externalId);
      }
    }
    // In a stable order (by name), so the same mailboxes wait from run to run.
    const adding = planned
      .filter((object) => !active.has(object.externalId))
      .sort(
        (a, b) =>
          (a.displayName ?? "").localeCompare(b.displayName ?? "") ||
          a.externalId.localeCompare(b.externalId),
      );
    const left = new Set(adding.slice(room).map((object) => object.externalId));
    if (left.size === 0) {
      return { objects: plan.objects, skipped: 0 };
    }
    return {
      objects: plan.objects.map((object) =>
        left.has(object.externalId) ? { ...object, status: "excluded" as const } : object,
      ),
      skipped: left.size,
    };
  }

  /** Upsert the users of the plan (changed ones only); returns Entra object id -> users.id. */
  private async upsertUsers(tx: TenantTx, plan: DirectoryPlan): Promise<Map<string, string>> {
    const ids = new Map<string, string>();
    const existing = new Map<
      string,
      { id: string; email: string; upn: string | null; displayName: string | null }
    >();
    for (const batch of chunks(plan.users.map((user) => user.entraObjectId))) {
      const rows = await tx
        .select({
          id: users.id,
          entraObjectId: users.entraObjectId,
          email: users.email,
          upn: users.upn,
          displayName: users.displayName,
        })
        .from(users)
        .where(and(eq(users.tenantId, this.tenantId), inArray(users.entraObjectId, batch)));
      for (const row of rows) {
        if (row.entraObjectId) {
          existing.set(row.entraObjectId, row);
        }
      }
    }

    for (const user of plan.users) {
      const row = existing.get(user.entraObjectId);
      if (row) {
        ids.set(user.entraObjectId, row.id);
        const changed =
          row.email !== user.email || row.upn !== user.upn || row.displayName !== user.displayName;
        if (changed) {
          await this.updateUser(tx, row.id, user);
        }
        continue;
      }
      // A re-created account keeps its address: take that row over instead of
      // failing on the (tenant, email) unique index.
      const [inserted] = await tx
        .insert(users)
        .values({
          tenantId: this.tenantId,
          entraObjectId: user.entraObjectId,
          email: user.email,
          upn: user.upn,
          displayName: user.displayName,
          mailAddresses: [...(user.mailAddresses ?? [])],
        })
        .onConflictDoUpdate({
          target: [users.tenantId, users.email],
          set: {
            entraObjectId: user.entraObjectId,
            upn: user.upn,
            displayName: user.displayName,
            ...mailAddressesOf(user),
            updatedAt: sql`now()`,
          },
        })
        .returning({ id: users.id });
      if (!inserted) {
        throw new Error(`directory user ${user.entraObjectId} could not be stored`);
      }
      ids.set(user.entraObjectId, inserted.id);
    }
    return ids;
  }

  /**
   * Update one user. When the new address already belongs to another
   * directory row, the old address is kept (inside a savepoint, so the run
   * goes on) and the conflict is logged for the operator.
   */
  private async updateUser(
    tx: TenantTx,
    id: string,
    user: DirectoryPlan["users"][number],
  ): Promise<void> {
    try {
      await tx.transaction(async (savepoint) => {
        await savepoint
          .update(users)
          .set({
            email: user.email,
            upn: user.upn,
            displayName: user.displayName,
            ...mailAddressesOf(user),
          })
          .where(eq(users.id, id));
      });
    } catch (error) {
      if (!isUniqueViolation(error)) {
        throw error;
      }
      this.logger.warn("directory user address is taken by another entry; keeping the old one", {
        entraObjectId: user.entraObjectId,
      });
      await tx
        .update(users)
        .set({ upn: user.upn, displayName: user.displayName, ...mailAddressesOf(user) })
        .where(eq(users.id, id));
    }
  }

  /** Insert or update created/updated objects; re-scoped ones only change status. */
  private async writeObjects(
    tx: TenantTx,
    objects: readonly (Omit<PlannedObject, "kind"> & {
      readonly kind: PlannedObject["kind"] | "site" | "group";
    })[],
    userIds: ReadonlyMap<string, string>,
  ): Promise<void> {
    const upserts = objects.filter((object) => object.change !== "rescoped");
    for (const batch of chunks(upserts)) {
      await tx
        .insert(protectedObjects)
        .values(
          batch.map((object) => ({
            tenantId: this.tenantId,
            sourceId: this.sourceId,
            userId: userIds.get(object.ownerId) ?? null,
            kind: object.kind,
            origin: "directory_sync" as const,
            status: object.status,
            externalId: object.externalId,
            displayName: object.displayName,
            activeSince: object.status === "active" ? sql`now()` : null,
            // Active or excluded: never inactive (the 0069 trigger clears it as well).
            statusReason: null,
          })),
        )
        .onConflictDoUpdate({
          target: [protectedObjects.sourceId, protectedObjects.externalId],
          set: {
            userId: sql`excluded.user_id`,
            kind: sql`excluded.kind`,
            origin: sql`excluded.origin`,
            status: sql`excluded.status`,
            statusReason: null,
            displayName: sql`excluded.display_name`,
            // Only a transition into `active` moves the clock; staying
            // active (or excluded) across syncs must not push it out.
            activeSince: sql`case
              when excluded.status = 'active' and protected_objects.status is distinct from 'active'
                then now()
              else protected_objects.active_since
            end`,
            updatedAt: sql`now()`,
          },
        });
    }
    for (const status of ["active", "excluded"] as const) {
      const externalIds = objects
        .filter((object) => object.change === "rescoped" && object.status === status)
        .map((object) => object.externalId);
      for (const batch of chunks(externalIds)) {
        await tx
          .update(protectedObjects)
          .set({
            status,
            statusReason: null,
            ...(status === "active"
              ? {
                  activeSince: sql`case
                    when protected_objects.status is distinct from 'active' then now()
                    else protected_objects.active_since
                  end`,
                }
              : {}),
          })
          .where(
            and(
              eq(protectedObjects.tenantId, this.tenantId),
              eq(protectedObjects.sourceId, this.sourceId),
              inArray(protectedObjects.externalId, batch),
            ),
          );
      }
    }
  }

  /** Insert or update the sites of a run; re-scoped ones only change status. */
  private async writeSites(tx: TenantTx, plan: SitePlan): Promise<void> {
    await this.writeObjects(
      tx,
      plan.sites.map((site) => ({
        kind: "site" as const,
        externalId: site.externalId,
        ownerId: "",
        displayName: site.displayName,
        status: site.status,
        reason: site.reason,
        change: site.change,
      })),
      new Map(),
    );
  }

  /** Insert or update the group mailboxes of a run; re-scoped ones only change status. */
  private async writeGroups(tx: TenantTx, plan: GroupMailboxPlan): Promise<void> {
    await this.writeObjects(
      tx,
      plan.groups.map((group) => ({
        kind: "group" as const,
        externalId: group.externalId,
        ownerId: "",
        displayName: group.displayName,
        status: group.status,
        reason: group.reason,
        change: group.change,
      })),
      new Map(),
    );
  }

  /**
   * Mark objects orphaned, each with its reason (core directory/plan.ts `orphanReasons`): an
   * object missing from `reasons` was removed from the source, one listed there is a mailbox
   * whose account is disabled or unlicensed, or a OneDrive Microsoft locked. The 0069 trigger
   * starts the confirmation of every object that turns orphaned here (amber until confirmed).
   */
  private async orphanObjects(
    tx: TenantTx,
    externalIds: readonly string[],
    reasons: Readonly<Record<string, ObjectStatusReason>> = {},
  ): Promise<void> {
    const groups = new Map<ObjectStatusReason | null, string[]>();
    for (const externalId of externalIds) {
      const reason = reasons[externalId] ?? null;
      const list = groups.get(reason) ?? [];
      list.push(externalId);
      groups.set(reason, list);
    }
    for (const [reason, ids] of groups) {
      await this.orphanGroup(tx, ids, reason);
    }
  }

  private async orphanGroup(
    tx: TenantTx,
    externalIds: readonly string[],
    reason: ObjectStatusReason | null,
  ): Promise<void> {
    for (const batch of chunks(externalIds)) {
      await tx
        .update(protectedObjects)
        .set({ status: "orphaned", statusReason: reason })
        .where(
          and(
            eq(protectedObjects.tenantId, this.tenantId),
            eq(protectedObjects.sourceId, this.sourceId),
            eq(protectedObjects.origin, "directory_sync"),
            inArray(protectedObjects.externalId, batch),
          ),
        );
    }
  }
}

// ---------------------------------------------------------------------------
// Source state
// ---------------------------------------------------------------------------

/** Record the run's outcome on the source: state for the UI, status for the health view. */
async function recordOutcome(
  run: TenantTxRunner,
  tenantId: string,
  sourceId: string,
  lastRun: DirectoryLastRun,
  logger: Logger,
): Promise<void> {
  try {
    await run(async (tx) => {
      const source = await selectSource(tx, tenantId, sourceId, true);
      const state = readDirectoryState(source.config);
      await tx
        .update(sources)
        .set({
          config: writeDirectoryState(source.config, { ...state, lastRun }),
          lastSyncAt: lastRun.ok ? new Date(lastRun.finishedAt) : source.lastSyncAt,
          // A paused source stays paused; otherwise the sync result is the health.
          status: source.status === "disabled" ? source.status : lastRun.ok ? "active" : "error",
          errorMessage: lastRun.ok ? null : lastRun.error,
          failure: lastRun.ok ? null : ((lastRun.failure as FailureRecordJson | null) ?? null),
        })
        .where(eq(sources.id, sourceId));
    });
  } catch (error) {
    logger.warn("could not record the directory sync outcome on the source", {
      errorMessage: safeErrorMessage(error),
    });
  }
}

/**
 * Failure text for the operator: the message, never a stack, never a token,
 * and for a failed query the driver's message rather than the query with its
 * bound parameters.
 */
function failureMessage(error: unknown): string {
  return safeErrorMessage(error).slice(0, 1000);
}

function successRun(result: DirectorySyncResult, finishedAt: Date): DirectoryLastRun {
  return {
    startedAt: result.startedAt,
    finishedAt: finishedAt.toISOString(),
    ok: true,
    mode: result.mode,
    counts: result.counts,
    ...capWarnings(result.warnings),
    error: null,
    sitesDiscovered: result.sitesDiscovered,
    groupsDiscovered: result.groupsDiscovered,
    membershipsRead: result.membershipsRead,
  };
}

function failedRun(
  startedAt: Date,
  finishedAt: Date,
  error: unknown,
  step: string | null = null,
): DirectoryLastRun {
  return {
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    ok: false,
    mode: null,
    counts: null,
    warnings: [],
    warningCount: 0,
    error: failureMessage(error),
    failure: jobFailureRecord({
      error,
      now: finishedAt,
      step,
      abortReason: null,
      retry: null,
      queue: "directory",
    }) as FailureRecord,
  };
}

// ---------------------------------------------------------------------------
// First backup of newly-protected objects
// ---------------------------------------------------------------------------

/** What {@link enqueueFirstBackupsAfterSync} reads and writes; injectable for tests. */
export interface FirstBackupStore {
  /**
   * Resolve newly-active objects (named by external id, the only thing a
   * plan carries) to their protected-object id and first-backup state: only
   * Postgres knows the id and the final, committed status. An external id
   * that is not `active` any more by the time this runs (rescoped again by a
   * concurrent change) is left out, same as one the RLS-scoped query never
   * finds.
   */
  loadCandidates(
    externalIds: readonly string[],
  ): Promise<readonly (FirstBackupCandidate & { readonly externalId: string })[]>;
  /**
   * Send the pg-boss job and record its `jobs` lifecycle row as one atomic
   * step; null when the backup singleton key is already queued or active
   * (pg-boss reports nothing sent, so there is nothing to record).
   */
  enqueueBackup(payload: BackupJobPayload): Promise<string | null>;
  /** One audit entry naming every object actually queued, attributed to the system. */
  auditQueued(protectedObjectIds: readonly string[]): Promise<void>;
}

/**
 * Enqueue the first backup of every object this sync just made `active` for
 * the first time ({@link DirectorySyncResult.newlyActive}): new objects and
 * ones re-included after being excluded or orphaned. Uses the same selection
 * as an admin include or an IMAP account being added
 * (@restow/core's `needsFirstBackup`, unit tested there), so a
 * mailbox or OneDrive the directory just started protecting does not sit
 * idle until the tenant's backup schedule next runs. Idempotent through the
 * backup queue's singleton key (one queued/active job per object), the same
 * guarantee every other caller of this selection relies on. An object back
 * from `orphaned` ({@link NewlyActiveObject.resumed}) is queued even with
 * snapshots of its own, so it does not age from its last pre-orphan snapshot.
 *
 * `store` is expected to run every method against the same open transaction
 * (see {@link pgFirstBackupStore}), so the pg-boss send, the `jobs` row and
 * the audit entry of every object queued here commit or roll back together —
 * never a job the audit log does not know about. `signal` is checked between
 * objects so a cancelled or shutting-down job stops sending more of them
 * instead of racing the process exit; whatever was already queued in this
 * transaction is still committed and audited.
 */
export async function enqueueFirstBackupsAfterSync(options: {
  readonly tenantId: string;
  readonly newlyActive: readonly NewlyActiveObject[];
  readonly store: FirstBackupStore;
  readonly signal: AbortSignal;
  readonly logger: Logger;
  readonly jobIdGenerator?: () => string;
}): Promise<string[]> {
  const { tenantId, newlyActive, store, signal, logger } = options;
  if (newlyActive.length === 0) {
    return [];
  }
  const candidates = await store.loadCandidates(newlyActive.map((object) => object.externalId));
  // An object back from `orphaned` (account enabled or licensed again) has snapshots from
  // before, so it never needs a "first" backup; it is backed up now all the same, or it would
  // age from its last snapshot (overdue, stale readiness) until the tenant's schedule next runs.
  const resumed = new Set(
    newlyActive.filter((object) => object.resumed).map((object) => object.externalId),
  );
  const targets = candidates
    .filter(
      (candidate) =>
        needsFirstBackup(candidate) ||
        (resumed.has(candidate.externalId) && !candidate.hasQueuedOrActiveBackup),
    )
    .map((candidate) => candidate.protectedObjectId);
  const queued: string[] = [];
  for (const protectedObjectId of targets) {
    if (signal.aborted) {
      break;
    }
    const payload: BackupJobPayload = {
      jobId: (options.jobIdGenerator ?? randomUUID)(),
      tenantId,
      protectedObjectId,
    };
    const pgBossJobId = await store.enqueueBackup(payload);
    if (pgBossJobId === null) {
      continue;
    }
    queued.push(protectedObjectId);
  }
  if (queued.length > 0) {
    await store.auditQueued(queued);
  }
  logger.info("first backup enqueue after directory sync", {
    candidates: newlyActive.length,
    queued: queued.length,
    aborted: signal.aborted,
  });
  return queued;
}

/**
 * Must match apps/api/src/features/jobs/service.ts's
 * `JOB_AUDIT_ACTIONS.firstBackupQueued`: apps/worker cannot import apps/api,
 * so the two sides of this one shared action name are kept in sync by hand.
 */
const FIRST_BACKUP_AUDIT_ACTION = "backup.first_queued";
/** Audit detail keeps at most this many ids; entries beyond that get one more entry each. */
const MAX_AUDITED_FIRST_BACKUP_IDS = 200;

/**
 * Postgres-backed {@link FirstBackupStore}, scoped to one source's tenant and
 * bound to a single open transaction: every read and write below runs
 * against `tx`, so a caller that wraps one call to
 * {@link enqueueFirstBackupsAfterSync} in one `run(...)` gets one atomic
 * commit for the whole batch (see `runDirectoryJob`).
 */
export function pgFirstBackupStore(
  tx: TenantTx,
  tenantId: string,
  sourceId: string,
  boss: PgBoss,
): FirstBackupStore {
  return {
    async loadCandidates(externalIds) {
      if (externalIds.length === 0) {
        return [];
      }
      const activeRows: { id: string; externalId: string }[] = [];
      for (const batch of chunks(externalIds)) {
        activeRows.push(
          ...(await tx
            .select({ id: protectedObjects.id, externalId: protectedObjects.externalId })
            .from(protectedObjects)
            .where(
              and(
                eq(protectedObjects.tenantId, tenantId),
                eq(protectedObjects.sourceId, sourceId),
                eq(protectedObjects.status, "active"),
                inArray(protectedObjects.externalId, batch),
              ),
            )),
        );
      }
      const ids = activeRows.map((row) => row.id);
      if (ids.length === 0) {
        return [];
      }
      const withSnapshot = new Set<string>();
      const withJob = new Set<string>();
      for (const batch of chunks(ids)) {
        const snapshotRows = await tx
          .selectDistinct({ protectedObjectId: snapshots.protectedObjectId })
          .from(snapshots)
          .where(
            and(
              eq(snapshots.tenantId, tenantId),
              eq(snapshots.status, "active"),
              isNotNull(snapshots.manifestPath),
              inArray(snapshots.protectedObjectId, batch),
            ),
          );
        for (const row of snapshotRows) {
          withSnapshot.add(row.protectedObjectId);
        }
        const jobRows = await tx
          .selectDistinct({ protectedObjectId: jobs.protectedObjectId })
          .from(jobs)
          .where(
            and(
              eq(jobs.tenantId, tenantId),
              eq(jobs.queue, "backup"),
              inArray(jobs.status, ["queued", "active"]),
              inArray(jobs.protectedObjectId, batch),
            ),
          );
        for (const row of jobRows) {
          if (row.protectedObjectId) {
            withJob.add(row.protectedObjectId);
          }
        }
      }
      return activeRows.map((row) => ({
        protectedObjectId: row.id,
        externalId: row.externalId,
        hasSnapshot: withSnapshot.has(row.id),
        hasQueuedOrActiveBackup: withJob.has(row.id),
      }));
    },

    async enqueueBackup(payload) {
      const pgBossJobId = await boss.send("backup", payload, {
        ...sendOptionsFor("backup", payload),
        db: pgBossExecutor(tx),
      });
      if (pgBossJobId === null) {
        return null;
      }
      await tx
        .insert(jobs)
        .values({
          id: payload.jobId,
          tenantId,
          queue: "backup",
          status: "queued",
          protectedObjectId: payload.protectedObjectId,
          payload: payload as unknown as Record<string, unknown>,
          pgBossJobId,
        })
        .onConflictDoNothing({ target: jobs.id });
      return pgBossJobId;
    },

    async auditQueued(protectedObjectIds) {
      // One entry per chunk of MAX_AUDITED_FIRST_BACKUP_IDS, so a large batch
      // (a tenant's whole directory onboarding) still names every object
      // queued somewhere in the audit log, not only the first 200 of them.
      for (const batch of chunks(protectedObjectIds, MAX_AUDITED_FIRST_BACKUP_IDS)) {
        await appendAuditEntry(tx, {
          tenantId,
          actor: "system",
          action: FIRST_BACKUP_AUDIT_ACTION,
          target: tenantId,
          targetType: "tenant",
          details: {
            count: batch.length,
            protectedObjectIds: batch,
            truncated: false,
          },
        });
      }
    },
  };
}

// ---------------------------------------------------------------------------
// The handler
// ---------------------------------------------------------------------------

/** Run one directory job with injectable dependencies (tests pass a fake Graph). */
export async function runDirectoryJob(
  ctx: WorkerJobContext,
  payload: DirectoryJobPayload,
  deps: DirectoryHandlerDeps,
) {
  const run = tenantRunner(ctx.db, ctx.tenantId);
  const [source] = await run((tx) =>
    tx
      .select()
      .from(sources)
      .where(and(eq(sources.tenantId, ctx.tenantId), eq(sources.id, payload.sourceId)))
      .limit(1),
  );
  if (!source) {
    throw new InvalidPayloadError(`source ${payload.sourceId} does not exist`);
  }
  const logger = ctx.logger.child({ sourceId: source.id, sourceKind: source.kind });
  if (source.kind !== "m365") {
    logger.info("directory sync skipped: IMAP accounts are maintained by hand");
    return { summary: { skipped: "imap_source" } };
  }
  if (source.status === "disabled") {
    logger.info("directory sync skipped: the source is disabled");
    return { summary: { skipped: "source_disabled" } };
  }
  if (!source.entraTenantId) {
    logger.info("directory sync skipped: admin consent is outstanding");
    return { summary: { skipped: "consent_outstanding" } };
  }

  const startedAt = ctx.now();
  const reason = fullSyncReason(
    readDirectoryState(source.config),
    startedAt,
    deps.fullSyncIntervalMs ?? FULL_SYNC_INTERVAL_MS,
  );
  // Phases and Graph throttling waits go to `jobs.payload.runtime`, so the
  // directory view says "paused by Microsoft" instead of looking stuck.
  const recorder = new PhaseRecorder(
    ctx.progress,
    (state) => mergeJobPayload(run, ctx.tenantId, ctx.jobId, { [RUNTIME_KEY]: state }),
    logger,
    ctx.now,
  );
  try {
    const client = await deps.graphClientFor(source, ctx, (info) => recorder.throttled(info));
    const result = await syncDirectory({
      client,
      repository: new PgDirectoryRepository(run, ctx.tenantId, source.id, logger, () =>
        installationMailboxRoom(ctx.db),
      ),
      full: reason !== null,
      // SharePoint sites are listed on every run; without Sites.Read.All this
      // is a warning on the source, never a failed sync.
      sites: true,
      // Microsoft 365 groups (group mailboxes) likewise, through their own delta stream;
      // a refusal is a warning and the known groups stay as they are.
      groups: true,
      // Owners and members of the groups and their sites, for the restore explorer's "Teams &
      // sites" of a person (#89); a refusal is a warning and the stored rows stay.
      memberships: true,
      logger,
      progress: recorder,
      signal: ctx.signal,
      now: ctx.now,
    });
    await recordOutcome(run, ctx.tenantId, source.id, successRun(result, ctx.now()), logger);
    // Objects this sync stopped backing up (removed, disabled, unlicensed, locked): one notice
    // each, or one warning when many go at once (inactive-notices.ts). Best effort like the
    // enqueue below: the sync committed, and the next sync or backup raises what is left.
    let inactiveNotices = 0;
    try {
      inactiveNotices = await run((tx) => raiseInactiveNotices(tx, ctx.tenantId, ctx.now()));
    } catch (error) {
      logger.warn("could not raise the notices of objects no longer backed up", {
        errorMessage: safeErrorMessage(error),
      });
    }
    let firstBackupsQueued = 0;
    if (result.newlyActive.length > 0) {
      // Best effort: the sync itself already committed and must not fail (or
      // retry) over this. A miss here is caught up by the tenant's backup
      // schedule or an admin's "Backup now": the object is already `active`
      // in `known` by the time this runs, so a later sync will not see it as
      // newly active again and cannot retry the enqueue itself. The send,
      // the `jobs` row and the audit entry of every object queued below
      // commit together in one transaction (pgFirstBackupStore), so this
      // never leaves an unaudited job even if it fails partway.
      try {
        const queued = await run((tx) =>
          enqueueFirstBackupsAfterSync({
            tenantId: ctx.tenantId,
            newlyActive: result.newlyActive,
            store: pgFirstBackupStore(tx, ctx.tenantId, source.id, bossFor(ctx.db)),
            signal: ctx.signal,
            logger,
          }),
        );
        firstBackupsQueued = queued.length;
      } catch (error) {
        logger.warn("could not enqueue first backups after the directory sync", {
          errorMessage: safeErrorMessage(error),
        });
      }
    }
    const throttle = recorder.throttleTotals();
    return {
      summary: {
        mode: result.mode,
        fullReason: reason ?? undefined,
        pages: result.pages,
        warnings: result.warnings.length,
        membershipsRead: result.membershipsRead ?? undefined,
        ...result.counts,
        firstBackupsQueued,
        inactiveNotices,
        throttleWaits: throttle.waits,
        throttleWaitMs: throttle.totalWaitMs,
      },
    };
  } catch (error) {
    // An interrupted run is not a failed source: the retry continues it.
    if (!(error instanceof JobAbortedError)) {
      await recordOutcome(
        run,
        ctx.tenantId,
        source.id,
        failedRun(startedAt, ctx.now(), error, ctx.progress.snapshot().phase),
        logger,
      );
    }
    throw error;
  } finally {
    // Whatever happened, the phase and any throttle wait must not outlive the run.
    await recorder.finish();
  }
}

const fullSyncIntervalMs = fullSyncIntervalFrom(process.env);

export const directoryHandler: JobHandler<"directory"> = {
  queue: "directory",
  // The singleton key already keeps one run per source; this keeps many
  // tenants from racing the token endpoint at the top of the hour.
  concurrency: 2,
  run: (ctx, payload) =>
    runDirectoryJob(ctx, payload, {
      graphClientFor: (source, jobCtx, throttled) =>
        graphClientForSource(source, jobCtx, throttled),
      fullSyncIntervalMs,
    }),
};

/**
 * The mailbox addresses to store for a user: only when the entry carried them
 * (an incremental entry without `proxyAddresses` keeps what an earlier run stored).
 */
function mailAddressesOf(user: { readonly mailAddresses: readonly string[] | null }): {
  mailAddresses?: string[];
} {
  return user.mailAddresses === null ? {} : { mailAddresses: [...user.mailAddresses] };
}

/**
 * The installation pool (packages/db roles.ts): the licence and the list of every tenant are
 * installation-level and closed to the tenant role a job runs on. Set once at start (index.ts).
 */
let installationDb: Database | null = null;

export function configureDirectoryLicence(deps: { providerDb: Database } | null): void {
  installationDb = deps?.providerDb ?? null;
}

/**
 * How many more mailboxes the licence covers across the installation (docs/LICENSING.md
 * "Limits"); null without a limit. The licence and the tenants are read on the installation
 * pool; each tenant's mailboxes are counted on the tenant pool in its own pinned transaction,
 * with the same rule as the API (@restow/db `countTenantLicensedMailboxes`).
 */
export async function installationMailboxRoom(
  db: Database,
  installation: Database | null = installationDb,
): Promise<number | null> {
  if (installation === null) {
    throw new Error("the directory sync needs the installation pool (configureDirectoryLicence)");
  }
  const { mailboxes: limit } = await readLicenseLimits(installation);
  if (limit === null) {
    return null;
  }
  const rows = await installation
    .select({ id: tenants.id })
    .from(tenants)
    .where(ne(tenants.status, "deleting"));
  let inUse = 0;
  for (const row of rows) {
    inUse += await tenantRunner(db, row.id)((tx) => countTenantLicensedMailboxes(tx, row.id));
  }
  return Math.max(0, limit - inUse);
}
