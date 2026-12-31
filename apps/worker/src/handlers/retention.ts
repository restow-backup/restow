/**
 * The `retention` queue handler: expire backup snapshots by policy.
 *
 * A retention run is tenant-wide (the scheduler enqueues one per tenant). It
 * evaluates every protected object's restore point history against the
 * tenant's snapshot retention policy (the tiered keep rule and its guards
 * live in @restow/core, packages/core/src/retention) and prunes what the
 * policy no longer requires:
 *
 *   1. the snapshot row flips to `pruned` (invisible to restore and verify),
 *   2. the chunk references its manifest held are released,
 *   3. the manifest index lets go of the snapshot (version rows that covered
 *      only pruned snapshots are deleted, @restow/db manifest-versions.ts) and
 *      the manifest file is removed.
 *
 * An object held on suspicion (a suspicious restore point nobody resolved, or
 * a backup not judged yet; ../suspicion/holds.ts, docs/RANSOMWARE.md
 * "Retention hold") keeps every snapshot, so every chunk they reference keeps
 * its reference; the other objects' snapshots expire as usual.
 *
 * Chunks themselves are never deleted here; unreferenced chunks are garbage
 * collected by the scrub job (docs/ARCHITECTURE.md, Chunk-Store). The order
 * above is crash-safe in the conservative direction: an interrupted run can
 * leave references counted too high (storage kept), never too low.
 *
 * Policies live in `retention_policies` (docs/ARCHIVE.md); a row whose
 * `applies_to.target` is "snapshots" governs backups. Without one, every
 * snapshot is kept. `planRetentionRun` (the same function the retention API's
 * preview uses) is what decides what is due; this handler only supplies it
 * with the tenant's data and carries out what it returns.
 *
 * Other retention work (the archive deletion run of docs/ARCHIVE.md) plugs in
 * through {@link retentionTasks}, so the archive module can register its task
 * without touching this handler.
 */
import {
  classifyFailure,
  type DeletionsHeldError,
  deletionDecision,
  deletionsHeldErrorOf,
  type JobRetentionAssignment,
  jobRetentionAssignments,
  type LegalHoldScope,
  type Logger,
  loadManifest,
  lockedErrorOf,
  parseSnapshotPolicy,
  planRetentionRun,
  protectionOnTargets,
  type RetentionJobPayload,
  type RetentionPolicyRow,
  type SnapshotCandidate,
  withDeletionPermit,
  withJobRetention,
} from "@restow/core";
import {
  backupJobMembers,
  backupJobs,
  chunkIdsFromDriver,
  legalHolds,
  manifestEntries,
  protectedObjects,
  releaseManifestSnapshot,
  reportableError,
  retentionPolicies,
  safeErrorMessage,
  snapshots,
  sources,
  verifyReports,
} from "@restow/db";
import { and, asc, eq, isNotNull, sql } from "drizzle-orm";
import type { TenantTxRunner } from "../progress.js";
import {
  configuredRetentionHoldMode,
  loadRetentionHolds,
  NO_RETENTION_HOLDS,
  type RetentionHolds,
  retentionHeld,
} from "../suspicion/holds.js";
import {
  type JobHandler,
  type JobOutcome,
  pausedCopies,
  primaryWriteOnce,
  type ResolvedTenantStorage,
  tenantRunner,
  type WorkerJobContext,
  withTenantTx,
} from "./framework.js";
import { recordDeferredDeletion } from "./immutability.js";

const RELEASE_BATCH = 1000;

// ---------------------------------------------------------------------------
// Persistence seam
// ---------------------------------------------------------------------------

/** Everything the snapshot task reads or writes outside the engine seams; Postgres by default. */
export interface RetentionStore {
  loadPolicies(): Promise<RetentionPolicyRow[]>;
  /**
   * The retention policies mail jobs name, with the objects of each job: those objects follow
   * the named policy unless a policy is scoped to the object itself. Omitted by stores that
   * know no jobs.
   */
  loadJobRetention?(): Promise<JobRetentionAssignment[]>;
  loadLegalHolds(): Promise<LegalHoldScope>;
  /**
   * The objects among `protectedObjectIds` held on suspicion (../suspicion/holds.ts). Omitted by
   * stores that know no judgements: nothing is held then.
   */
  loadSuspicionHolds?(protectedObjectIds: readonly string[], now: Date): Promise<RetentionHolds>;
  /** Completed, active restore points of the tenant. */
  loadCompletedSnapshots(): Promise<SnapshotCandidate[]>;
  /**
   * The manifest path loaded for a snapshot by {@link loadCompletedSnapshots};
   * throws for an id it never returned (retention only ever prunes a
   * candidate that store handed it).
   */
  manifestPathOf(snapshotId: string): string;
  /** Flip the row to pruned; false when another run got there first. */
  markPruned(snapshotId: string): Promise<boolean>;
  /** Chunk ids from the mirrored index, for when the manifest is unreadable. */
  loadMirroredChunkIds(snapshotId: string): Promise<string[] | null>;
  /**
   * Let the manifest index go of the (already pruned) snapshot: deletes the
   * version rows no active snapshot needs any more; returns how many.
   */
  deleteManifestObjects(snapshotId: string): Promise<number>;
}

/**
 * Every query names the tenant explicitly, on top of Row Level Security, so a
 * connection that bypasses RLS (a superuser in a development setup) can never
 * apply one tenant's policy to another tenant's snapshots.
 */
export function pgRetentionStore(run: TenantTxRunner, tenantId: string): RetentionStore {
  const manifestPaths = new Map<string, string>();
  return {
    async loadPolicies() {
      return run((tx) =>
        tx
          .select({
            id: retentionPolicies.id,
            name: retentionPolicies.name,
            isDefault: retentionPolicies.isDefault,
            appliesTo: retentionPolicies.appliesTo,
            // A row saved before presets existed falls back to this plain
            // column (@restow/core parseSnapshotPolicy); the retention API's
            // preview reads the whole row the same way, so this must never
            // drop out of the projection (see the parity test).
            years: retentionPolicies.years,
          })
          .from(retentionPolicies)
          .where(eq(retentionPolicies.tenantId, tenantId))
          .orderBy(asc(retentionPolicies.createdAt)),
      );
    },

    async loadJobRetention() {
      return run(async (tx) => {
        const named = await tx
          .select({
            id: backupJobs.id,
            scopeMode: backupJobs.scopeMode,
            retentionPolicyId: backupJobs.retentionPolicyId,
          })
          .from(backupJobs)
          .where(and(eq(backupJobs.tenantId, tenantId), eq(backupJobs.kind, "mail")));
        if (!named.some((job) => job.retentionPolicyId !== null)) {
          return [];
        }
        const members = await tx
          .select({
            jobId: backupJobMembers.jobId,
            protectedObjectId: backupJobMembers.protectedObjectId,
          })
          .from(backupJobMembers)
          .where(eq(backupJobMembers.tenantId, tenantId));
        const objects = await tx
          .select({ id: protectedObjects.id, sourceKind: sources.kind })
          .from(protectedObjects)
          .innerJoin(sources, eq(sources.id, protectedObjects.sourceId))
          .where(eq(protectedObjects.tenantId, tenantId));
        return jobRetentionAssignments(
          named,
          members.flatMap((member) =>
            member.protectedObjectId
              ? [{ jobId: member.jobId, protectedObjectId: member.protectedObjectId }]
              : [],
          ),
          objects.map((object) => ({ id: object.id, imported: object.sourceKind === "import" })),
        );
      });
    },

    async loadLegalHolds() {
      const rows = await run((tx) =>
        tx
          .select({ protectedObjectId: legalHolds.protectedObjectId })
          .from(legalHolds)
          .where(and(eq(legalHolds.tenantId, tenantId), eq(legalHolds.active, true))),
      );
      const ids = new Set<string>();
      let tenantWide = false;
      for (const row of rows) {
        if (row.protectedObjectId === null) {
          tenantWide = true;
        } else {
          ids.add(row.protectedObjectId);
        }
      }
      return { tenantWide, protectedObjectIds: ids };
    },

    async loadSuspicionHolds(protectedObjectIds, now) {
      const mode = await configuredRetentionHoldMode();
      return run((tx) =>
        loadRetentionHolds(tx, {
          tenantId,
          kind: "m365",
          objectIds: protectedObjectIds,
          now,
          mode,
        }),
      );
    },

    async loadCompletedSnapshots() {
      const rows = await run((tx) =>
        tx
          .select({
            id: snapshots.id,
            protectedObjectId: snapshots.protectedObjectId,
            sequence: snapshots.sequence,
            manifestPath: snapshots.manifestPath,
            byteSize: snapshots.byteSize,
            completedAt: snapshots.completedAt,
          })
          .from(snapshots)
          .where(
            and(
              eq(snapshots.tenantId, tenantId),
              eq(snapshots.status, "active"),
              isNotNull(snapshots.manifestPath),
            ),
          )
          .orderBy(asc(snapshots.protectedObjectId), asc(snapshots.sequence)),
      );
      if (rows.length === 0) {
        return [];
      }
      // Joined against the same snapshot filter, never as an id list: a tenant
      // past 65,535 restore points would exceed the bind parameter limit and
      // fail every run (nothing pruned, so it never recovers).
      const verifiedRows = await run((tx) =>
        tx
          .selectDistinct({ snapshotId: verifyReports.snapshotId })
          .from(verifyReports)
          .innerJoin(snapshots, eq(snapshots.id, verifyReports.snapshotId))
          .where(
            and(
              eq(verifyReports.tenantId, tenantId),
              eq(verifyReports.recoveryReadiness, "green"),
              eq(snapshots.tenantId, tenantId),
              eq(snapshots.status, "active"),
              isNotNull(snapshots.manifestPath),
            ),
          ),
      );
      const verified = new Set(
        verifiedRows.flatMap((row) => (row.snapshotId ? [row.snapshotId] : [])),
      );
      return rows.flatMap((row) => {
        if (row.manifestPath === null) {
          return [];
        }
        manifestPaths.set(row.id, row.manifestPath);
        return [
          {
            id: row.id,
            protectedObjectId: row.protectedObjectId,
            sequence: row.sequence,
            byteSize: row.byteSize,
            completedAt: row.completedAt,
            verified: verified.has(row.id),
          },
        ];
      });
    },

    manifestPathOf(snapshotId) {
      const path = manifestPaths.get(snapshotId);
      if (!path) {
        throw new Error(`no manifest path loaded for snapshot ${snapshotId}`);
      }
      return path;
    },

    async markPruned(snapshotId) {
      const rows = await run((tx) =>
        tx
          .update(snapshots)
          .set({ status: "pruned" })
          .where(
            and(
              eq(snapshots.tenantId, tenantId),
              eq(snapshots.id, snapshotId),
              eq(snapshots.status, "active"),
            ),
          )
          .returning({ id: snapshots.id }),
      );
      return rows.length === 1;
    },

    async loadMirroredChunkIds(snapshotId) {
      const result = await run((tx) =>
        tx.execute<{ chunk_refs: unknown }>(sql`
          SELECT m.chunk_refs
          FROM ${manifestEntries({ tenantId, snapshots: sql`s.id = ${snapshotId}::uuid`, chunks: true })} AS m
        `),
      );
      return result.rows.length === 0
        ? null
        : result.rows.flatMap((row) =>
            row.chunk_refs === null ? [] : chunkIdsFromDriver(row.chunk_refs),
          );
    },

    async deleteManifestObjects(snapshotId) {
      return run(async (tx) => {
        const [snapshot] = await tx
          .select({ protectedObjectId: snapshots.protectedObjectId, sequence: snapshots.sequence })
          .from(snapshots)
          .where(and(eq(snapshots.tenantId, tenantId), eq(snapshots.id, snapshotId)))
          .limit(1);
        if (!snapshot) {
          return 0;
        }
        return releaseManifestSnapshot(tx, {
          tenantId,
          protectedObjectId: snapshot.protectedObjectId,
          snapshotId,
          sequence: snapshot.sequence,
        });
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Pruning
// ---------------------------------------------------------------------------

/** Chunk ids a snapshot references: from its manifest, else from the mirrored index. */
async function referencedChunkIds(
  ctx: WorkerJobContext,
  store: RetentionStore,
  snapshot: SnapshotCandidate,
  manifestPath: string,
  logger: Logger,
): Promise<string[] | null> {
  try {
    const manifest = await loadManifest(ctx.storage, manifestPath, ctx.keys);
    return manifest.objects.flatMap((object) => object.chunks);
  } catch (error) {
    logger.warn("manifest unreadable, releasing references from the mirrored index", {
      snapshotId: snapshot.id,
      errorMessage: error instanceof Error ? error.message : String(error),
    });
  }
  return store.loadMirroredChunkIds(snapshot.id);
}

export interface PruneOutcome {
  readonly chunkReferencesReleased: number;
  readonly manifestObjectsDeleted: number;
}

/** Prune one snapshot (see the module comment for the order and why). */
export async function pruneSnapshot(
  ctx: WorkerJobContext,
  store: RetentionStore,
  snapshot: SnapshotCandidate,
  logger: Logger,
): Promise<PruneOutcome | null> {
  // The permit covers the whole prune, the database changes too: a restore point refused here
  // (restore mode, a storage not compared) stays active and keeps its chunk references, so
  // garbage collection after restore mode cannot take chunks a restored backup still needs.
  // Throws DeletionsHeldError before anything changed when deleting is paused.
  return withDeletionPermit({ pass: "snapshot_retention", tenantId: ctx.tenantId }, async () => {
    if (!(await store.markPruned(snapshot.id))) {
      return null;
    }
    const manifestPath = store.manifestPathOf(snapshot.id);
    const ids = await referencedChunkIds(ctx, store, snapshot, manifestPath, logger);
    if (ids === null) {
      logger.warn("no chunk references found for pruned snapshot; scrub will reconcile", {
        snapshotId: snapshot.id,
      });
    } else {
      for (let i = 0; i < ids.length; i += RELEASE_BATCH) {
        await ctx.chunkIndex.releaseReferences(ids.slice(i, i + RELEASE_BATCH));
      }
    }
    const manifestObjectsDeleted = await store.deleteManifestObjects(snapshot.id);
    for (const target of [ctx.storage.primary, ...ctx.storage.copies]) {
      try {
        await target.delete(manifestPath);
      } catch (error) {
        const locked = lockedErrorOf(error);
        if (!locked) {
          throw error;
        }
        // Checked before pruning; a target that locks it longer (or a lock set meanwhile)
        // keeps the file. It is recorded and removed by hand or left to the storage.
        logger.warn("manifest still locked on a target; left in place", {
          snapshotId: snapshot.id,
          retainUntil: locked.retainUntil?.toISOString() ?? null,
        });
        await recordDeferredDeletion(
          ctx.db,
          ctx.tenantId,
          target,
          manifestPath,
          locked.retainUntil,
        );
      }
    }
    logger.info("snapshot pruned", {
      snapshotId: snapshot.id,
      sequence: snapshot.sequence,
      chunkReferences: ids?.length ?? 0,
      bytes: snapshot.byteSize,
    });
    return { chunkReferencesReleased: ids?.length ?? 0, manifestObjectsDeleted };
  });
}

// ---------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------

export interface RetentionTaskOptions {
  readonly dryRun: boolean;
}

/** A unit of retention work; the archive module registers its deletion run here. */
export interface RetentionTask {
  readonly name: string;
  run(ctx: WorkerJobContext, options: RetentionTaskOptions): Promise<Record<string, unknown>>;
}

export class RetentionTaskRegistry {
  private readonly tasks = new Map<string, RetentionTask>();

  constructor(tasks: Iterable<RetentionTask> = []) {
    for (const task of tasks) {
      this.register(task);
    }
  }

  register(task: RetentionTask): this {
    if (this.tasks.has(task.name)) {
      throw new Error(`retention task ${task.name} is already registered`);
    }
    this.tasks.set(task.name, task);
    return this;
  }

  list(): RetentionTask[] {
    return [...this.tasks.values()];
  }
}

export interface SnapshotRetentionSummary {
  /** Expired restore points left alone because a target still locks their manifest. */
  readonly deferredByLock: number;
  readonly policies: number;
  readonly objects: number;
  readonly candidates: number;
  readonly pruned: number;
  readonly held: number;
  /** Restore points retention would have removed but kept: their object is held on suspicion. */
  readonly heldOnSuspicion: number;
  readonly bytesLogical: number;
  readonly chunkReferencesReleased: number;
  readonly dryRun: boolean;
  /** Not applied: a copy is paused by the drill "silence" and would keep what is pruned now. */
  readonly pausedCopy?: boolean;
}

/** Snapshot expiry, the task this handler ships with. */
export function createSnapshotRetentionTask(
  storeFor: (ctx: WorkerJobContext) => RetentionStore = (ctx) =>
    pgRetentionStore(tenantRunner(ctx.db, ctx.tenantId), ctx.tenantId),
): RetentionTask {
  return {
    name: "snapshots",

    async run(ctx, options): Promise<Record<string, unknown>> {
      const store = storeFor(ctx);
      const logger = ctx.logger.child({ task: "snapshots" });
      const rows = await store.loadPolicies();
      const tenantPolicies = rows
        .map((row) => parseSnapshotPolicy(row))
        .filter((policy) => policy !== null);
      // The objects of a job that names a policy follow it (an object's own policy still wins).
      const policies = withJobRetention(tenantPolicies, (await store.loadJobRetention?.()) ?? []);
      const summary = {
        policies: tenantPolicies.length,
        objects: 0,
        candidates: 0,
        pruned: 0,
        held: 0,
        heldOnSuspicion: 0,
        bytesLogical: 0,
        chunkReferencesReleased: 0,
        deferredByLock: 0,
        dryRun: options.dryRun,
      } satisfies SnapshotRetentionSummary;
      if (tenantPolicies.length === 0) {
        logger.info("no snapshot retention policy; keeping every snapshot");
        return { ...summary };
      }
      // Write-once storage (docs/STORAGE.md, "Write-once storage"): nothing there can be deleted,
      // so no restore point is pruned; each stays restorable, and the pages say so.
      if (primaryWriteOnce(ctx.storage as Partial<ResolvedTenantStorage>)) {
        logger.info("snapshot retention not applied: the primary storage target is write-once");
        return { ...summary, writeOnce: true };
      }
      // A copy paused by the drill "silence" (docs/STORAGE-NODE.md 13) cannot be told; it would
      // keep the restore points pruned now. The next pass after the pause prunes them.
      if (
        !options.dryRun &&
        pausedCopies(ctx.storage as Partial<ResolvedTenantStorage>).length > 0
      ) {
        logger.info("snapshot retention waits: a copy target is paused by a drill");
        return { ...summary, pausedCopy: true };
      }
      // Restore mode after restoring a database dump (docs/STORAGE.md): the restored database
      // lacks every legal hold, suspicion hold and policy change made after the dump.
      if (!options.dryRun) {
        const decision = await deletionDecision({
          pass: "snapshot_retention",
          tenantId: ctx.tenantId,
        });
        if (!decision.allowed) {
          logger.warn("snapshot retention held: deleting is paused", { reason: decision.reason });
          return { ...summary, restoreMode: true };
        }
      }

      const holds = await store.loadLegalHolds();
      const history = await store.loadCompletedSnapshots();
      const plan = planRetentionRun(history, policies, holds, ctx.now());
      const suspicion = store.loadSuspicionHolds
        ? await store.loadSuspicionHolds(
            [...new Set(plan.expired.map((snapshot) => snapshot.protectedObjectId))],
            ctx.now(),
          )
        : NO_RETENTION_HOLDS;
      const expired = plan.expired.filter(
        (snapshot) => !retentionHeld(suspicion, snapshot.protectedObjectId),
      );
      summary.heldOnSuspicion = plan.expired.length - expired.length;
      if (summary.heldOnSuspicion > 0) {
        logger.info(
          "suspicion holds snapshot retention for objects with suspicious restore points",
          {
            restorePoints: summary.heldOnSuspicion,
            objects: suspicion.held.size + suspicion.pending.size,
          },
        );
      }
      summary.objects = plan.objectsEvaluated;
      summary.candidates = expired.length;
      summary.held = plan.held.length;
      if (plan.held.length > 0) {
        logger.info("legal hold suspends snapshot retention for held restore points", {
          restorePoints: plan.held.length,
        });
      }

      ctx.progress.total(expired.length);
      ctx.progress.phase(options.dryRun ? "evaluate" : "prune");

      // Deleting paused while the run goes (restore mode came on, a storage could not be
      // compared): every remaining restore point stays, the run ends as held.
      let heldMidRun: DeletionsHeldError | null = null;
      for (const snapshot of expired) {
        if (ctx.signal.aborted) {
          break;
        }
        if (options.dryRun) {
          summary.bytesLogical += snapshot.byteSize;
          ctx.progress.advance(1, snapshot.byteSize);
          continue;
        }
        try {
          // Immutable backups (docs/STORAGE.md): a restore point whose manifest a target still
          // locks stays, visible and restorable, until a later run after the lock ran out.
          const locked = await protectionOnTargets(
            [ctx.storage.primary, ...ctx.storage.copies],
            store.manifestPathOf(snapshot.id),
          );
          if (locked) {
            summary.deferredByLock++;
            ctx.progress.advance(1, 0);
            continue;
          }
          const outcome = await pruneSnapshot(ctx, store, snapshot, logger);
          if (outcome) {
            summary.pruned++;
            summary.bytesLogical += snapshot.byteSize;
            summary.chunkReferencesReleased += outcome.chunkReferencesReleased;
          }
          ctx.progress.advance(1, snapshot.byteSize);
        } catch (error) {
          const held = deletionsHeldErrorOf(error);
          if (held) {
            heldMidRun = held;
            break;
          }
          ctx.progress.fail(
            snapshot.id,
            `prune failed: ${safeErrorMessage(error)}`,
            classifyFailure(reportableError(error)),
          );
        }
      }
      if (summary.deferredByLock > 0) {
        logger.info("expired restore points kept while their storage still locks them", {
          restorePoints: summary.deferredByLock,
        });
      }
      if (heldMidRun) {
        logger.warn("snapshot retention held: deleting is paused", {
          reason: heldMidRun.reason,
          pruned: summary.pruned,
        });
        return { ...summary, restoreMode: true };
      }
      return { ...summary };
    },
  };
}

// ---------------------------------------------------------------------------
// The handler
// ---------------------------------------------------------------------------

/** One or more retention tasks failed; the others ran. Carries the run's summary. */
export class RetentionTasksFailedError extends Error {
  constructor(
    readonly tasks: readonly string[],
    readonly summary: Readonly<Record<string, unknown>>,
  ) {
    super(`retention tasks failed: ${tasks.join(", ")}`);
    this.name = "RetentionTasksFailedError";
  }
}

/** Registered retention tasks; the archive module adds its deletion run at startup. */
export const retentionTasks = new RetentionTaskRegistry([createSnapshotRetentionTask()]);

/**
 * Keep a run's summary in `jobs.payload.result` (the API's job detail reads it): what every
 * task did, also when one failed and the job ends failed (the framework keeps only the
 * error then).
 */
export async function recordRetentionResult(
  ctx: WorkerJobContext,
  summary: Readonly<Record<string, unknown>>,
): Promise<void> {
  await withTenantTx(ctx.db, ctx.tenantId, (tx) =>
    tx.execute(sql`
      update jobs
         set payload = coalesce(payload, '{}'::jsonb) || ${JSON.stringify({ result: summary })}::jsonb
       where id = ${ctx.jobId}::uuid
    `),
  );
}

export function createRetentionHandler(
  registry: RetentionTaskRegistry,
  options: {
    readonly recordResult?: (
      ctx: WorkerJobContext,
      summary: Readonly<Record<string, unknown>>,
    ) => Promise<void>;
  } = {},
): JobHandler<"retention"> {
  const recordResult = options.recordResult ?? recordRetentionResult;
  return {
    queue: "retention",
    // Housekeeping runs one at a time per process; it competes with nobody for Graph quota.
    concurrency: 1,

    async run(ctx: WorkerJobContext, payload: RetentionJobPayload): Promise<JobOutcome> {
      const dryRun = payload.dryRun === true;
      const summary: Record<string, unknown> = { dryRun };
      const failed: string[] = [];
      // Each task on its own: a failing snapshot run must not starve the
      // mail-file sweep, the Object Lock renewal or the archive deletion
      // registered after it. A failed task still fails the job at the end,
      // so the run is never reported as a success.
      for (const task of registry.list()) {
        if (ctx.signal.aborted) {
          break;
        }
        try {
          summary[task.name] = await task.run(ctx, { dryRun });
        } catch (error) {
          if (ctx.signal.aborted) {
            throw error;
          }
          const failure = classifyFailure(reportableError(error));
          summary[task.name] = {
            status: "failed",
            error: safeErrorMessage(error),
            code: failure.code,
          };
          failed.push(task.name);
          ctx.progress.fail(
            `task:${task.name}`,
            `retention task ${task.name} failed: ${safeErrorMessage(error)}`,
            failure,
          );
          ctx.logger.error("retention task failed", {
            task: task.name,
            error: safeErrorMessage(error),
          });
        }
      }
      // Kept before the job ends either way: a failed job would otherwise carry only
      // "retention tasks failed: …", not what the tasks that ran did (items deleted, records
      // deferred, Object Lock renewals).
      try {
        await recordResult(ctx, { ...summary, ...(failed.length > 0 ? { failed } : {}) });
      } catch (error) {
        ctx.logger.warn("retention: the run's summary could not be stored", {
          error: safeErrorMessage(error),
        });
      }
      if (failed.length > 0) {
        throw new RetentionTasksFailedError(failed, summary);
      }
      return { summary };
    },
  };
}

export const retentionHandler = createRetentionHandler(retentionTasks);
