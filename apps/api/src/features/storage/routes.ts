import {
  COPY_INSTEAD_DRILL,
  DELETE_ATTEMPT_DRILL,
  DISK_FAILURE_DRILL,
  ENDPOINT_QUEUES,
  NEW_INSTANCE_DRILL,
  SERVER_LOST_DRILL,
  SILENCE_DRILL,
  validateStorageLocation,
  WHOLE_OBJECT_DRILL,
} from "@restow/core";
import { type Database, settings, storageTargets } from "@restow/db";
import { and, eq } from "drizzle-orm";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { config } from "../../config.js";
import { db, providerDb } from "../../db.js";
import { assertRecentSignIn } from "../../lib/recent-sign-in.js";
import { clientIp } from "../../lib/request.js";
import { withTenantTx } from "../../lib/tenant-context.js";
import { requireTenant, type TenantEnv } from "../../middleware/session.js";
import { ProblemError } from "../../problem.js";
import { parseJsonBody, parseOrProblem } from "../../schemas.js";
import { isMissingQueueSchema, jobQueue } from "../jobs/queue.js";
import { assertNotInRestoreMode } from "../restore-mode/service.js";
import { backupDestination } from "./destination.js";
import type { AnyDrillKind } from "./drill-dto.js";
import { locationOf } from "./dto.js";
import { setImmutability, verifyImmutabilityNow } from "./immutability.js";
import { getPairing, instanceOrigin, revokePairing, startPairing } from "./node-pairing.js";
import { objectCopyStatus, repositoryCopyStatus } from "./repository-copies.js";
import {
  repositoryRepairs,
  requestRepairSchema,
  requestRepositoryRepair,
  requestRepositoryScan,
} from "./repository-repair.js";
import { movesLocation } from "./rules.js";
import {
  configSchemaFor,
  createStorageTargetSchema,
  migrationIdParamSchema,
  pairingIdParamSchema,
  probeStorageSchema,
  setImmutabilitySchema,
  startNodePairingSchema,
  targetIdParamSchema,
  updateStorageTargetSchema,
} from "./schemas.js";
import {
  type Actor,
  cancelDrill,
  cancelMigration,
  checkCompleteness,
  confirmDrillStep,
  createTarget,
  deleteTarget,
  getTarget,
  listTargets,
  probeSettings,
  promoteTarget,
  promotionReadiness,
  requestDrill,
  retryMigration,
  startCatchUp,
  storageUsage,
  testInstallationDefault,
  testTarget,
  updateTarget,
} from "./service.js";
import { primaryWriteOnce } from "./write-once.js";

/**
 * /api/v1/storage — where the active tenant's chunk store lives.
 *
 * Everything requires the tenant_admin role (or a provider admin). Local
 * targets are paths on the server, so creating, changing, promoting or removing
 * one additionally requires a provider admin (enforced in the service).
 *
 *   GET    /write-once                       whether the primary is write-once (no retention there);
 *                                            every member of the tenant (docs/STORAGE.md)
 *   GET    /usage                            logical vs physical bytes, 30/90-day growth, daily series
 *   GET    /destination                      where backups land now (the effective primary), and
 *                                            whether that is a disk of the server itself
 *   GET    /targets                          targets, installation default, whether the tenant holds data
 *   POST   /targets                          create (local | s3 | node from a pairing), primary or copy
 *   POST   /targets/probe                    test settings from the form (nothing saved)
 *   POST   /node-pairings                    start pairing a storage node: a one-time code
 *   GET    /node-pairings/:id                whether the node paired, and what it said about itself
 *   DELETE /node-pairings/:id                withdraw a pairing that did not become a target
 *   POST   /installation-default/test        test the installation default (not recorded; it has no row)
 *   GET    /targets/:id                      detail
 *   PATCH  /targets/:id                      name, addressing, credentials
 *   DELETE /targets/:id                      remove the target (its data stays where it is)
 *   POST   /targets/:id/test                 write/read/list/delete probe + Object Lock detection, recorded
 *   POST   /targets/:id/completeness         does this copy hold everything the primary holds?
 *   GET    /repositories/repairs             the newest repository scan and repair
 *   POST   /repositories/scan                queue a scan of every restic repository (202)
 *   POST   /repositories/repair              repair the newest scan ({ scanId, confirm: "REPAIR" },
 *                                            a recent sign-in; 202)
 *   GET    /targets/:id/promotion            may this copy become the primary; every reason it
 *                                            cannot yet, and the catch-up's progress (database)
 *   POST   /targets/:id/promotion/check      the same, also comparing the listings of primary
 *                                            and copy (reads both storages)
 *   POST   /targets/:id/catch-up             "Catch up now": a storage check that mirrors the
 *                                            copies, and the copy of every repository behind (202)
 *   POST   /targets/:id/promote              make this copy the primary
 *   POST   /targets/:id/migration/cancel     cancel the storage migration replacing the primary with :id
 *   POST   /targets/:id/migration/retry      re-queue a failed "move" replacing the primary with :id
 *   PUT    /targets/:id/immutability         immutable backups: Object Lock (S3) or the deletion
 *                                            delay (directory); lowering it is for the provider
 *                                            owner with a recent sign-in (docs/STORAGE.md)
 *   POST   /targets/:id/immutability/verify  ask the storage for the retention of a sample
 *
 * Creating a target with role "primary" and a `migrationMode` while the
 * tenant already has one starts a storage migration instead of an instant
 * create (docs/STORAGE.md, "Replace the primary"); its progress then shows on
 * both targets' `migration` field in every response above.
 */

export interface StorageRoutesDeps {
  db: Database;
  /** Authenticates and admits tenant administrators (or a provider admin) only. */
  requireAdmin: MiddlewareHandler<TenantEnv>;
  /** Authenticates and admits every member of the tenant; `requireTenant()` without it. */
  requireMember?: MiddlewareHandler<TenantEnv>;
}

/** The drills by their path segment. */
const DRILL_SLUGS: Record<string, AnyDrillKind> = {
  "delete-attempt": DELETE_ATTEMPT_DRILL,
  "server-lost": SERVER_LOST_DRILL,
  "copy-instead": COPY_INSTEAD_DRILL,
  "whole-object": WHOLE_OBJECT_DRILL,
  "new-instance": NEW_INSTANCE_DRILL,
  "disk-failure": DISK_FAILURE_DRILL,
  silence: SILENCE_DRILL,
};

const drillStepSchema = z
  .object({
    result: z.enum(["ok", "failed"]),
    note: z.string().trim().max(500).default(""),
  })
  .strict();

function drillOf(c: Context<TenantEnv>): AnyDrillKind {
  const kind = DRILL_SLUGS[c.req.param("drill") ?? ""];
  if (!kind) {
    throw new ProblemError(404, "No such drill", {
      type: "urn:restow:problem:storage-no-such-drill",
      detail: `The drills are ${Object.keys(DRILL_SLUGS).join(", ")}.`,
    });
  }
  return kind;
}

/** Queue the reading drills' job at once; the hourly pass runs it anyway if the queue is not up. */
async function sendDrillJob(database: Database): Promise<void> {
  try {
    await jobQueue(database).send(
      ENDPOINT_QUEUES.storageDrill,
      {},
      { singletonKey: `${ENDPOINT_QUEUES.storageDrill}-now`, singletonSeconds: 60 },
    );
  } catch (error) {
    if (!isMissingQueueSchema(error)) {
      throw error;
    }
  }
}

function actorOf(c: Context<TenantEnv>): Actor {
  const user = c.get("user");
  const isProviderAdmin = c.get("role") === "provider_admin";
  return {
    id: user.id,
    email: user.email,
    ip: clientIp(c),
    isProviderAdmin,
    isProviderOwner: isProviderAdmin && c.get("providerAccess")?.role === "owner",
  };
}

/**
 * The address a storage node reaches this instance at when it pairs: the configured public
 * address (environment, then the installation settings), else what the browser sent.
 */
async function configuredInstanceUrl(): Promise<string | null> {
  const fromEnvironment = instanceOrigin(config.publicUrl);
  if (fromEnvironment) {
    return fromEnvironment;
  }
  const [row] = await providerDb.select({ publicUrl: settings.publicUrl }).from(settings).limit(1);
  return instanceOrigin(row?.publicUrl);
}

function targetId(c: Context<TenantEnv>): string {
  return parseOrProblem(targetIdParamSchema, c.req.param()).id;
}

/**
 * Whether a PATCH points the tenant's primary at another location: the same as replacing the
 * primary, which restore mode refuses (a config that cannot be read as a location counts as a
 * move; the service then refuses it for what it is).
 */
async function patchMovesPrimary(
  database: Database,
  tenantId: string,
  id: string,
  config: unknown,
): Promise<boolean> {
  if (config === undefined) {
    return false;
  }
  const [row] = await withTenantTx(database, tenantId, (tx) =>
    tx
      .select({
        role: storageTargets.role,
        kind: storageTargets.kind,
        config: storageTargets.config,
      })
      .from(storageTargets)
      .where(and(eq(storageTargets.id, id), eq(storageTargets.tenantId, tenantId)))
      .limit(1),
  );
  if (row?.role !== "primary" || (row.kind !== "local" && row.kind !== "s3")) {
    return false;
  }
  const current = locationOf(row);
  const parsed = configSchemaFor(row.kind).safeParse(config);
  if (!current || !parsed.success) {
    return true;
  }
  const next = validateStorageLocation(row.kind, parsed.data);
  return !next.ok || movesLocation(current, next.location);
}

/**
 * Build the storage routes against injected dependencies, same style as
 * schedules/dashboard: production wires the real `db` and `requireTenant`
 * once below (`storageRoutes`), a test wires its own scratch database and a
 * stand-in for `requireAdmin` instead, so the role gate itself (not just
 * `service.ts`'s own rules) is what a Postgres-suite test exercises.
 */
export function buildStorageRoutes(deps: StorageRoutesDeps): Hono<TenantEnv> {
  const routes = new Hono<TenantEnv>();

  routes.get("/write-once", deps.requireMember ?? requireTenant(), async (c) => {
    return c.json(await primaryWriteOnce(deps.db, c.get("tenantId")));
  });

  // The copies of the tenant's restic repositories (docs/STORAGE.md, "restic repositories on
  // copies"): per copy target for administrators, per object for every member (the pages of a
  // container, machine or file share).
  routes.get("/repository-copies", deps.requireAdmin, async (c) => {
    return c.json(await repositoryCopyStatus(deps.db, c.get("tenantId")));
  });

  routes.get("/repository-copies/objects/:id", deps.requireMember ?? requireTenant(), async (c) => {
    const { id } = parseOrProblem(targetIdParamSchema, c.req.param());
    return c.json(await objectCopyStatus(deps.db, c.get("tenantId"), id));
  });

  routes.get("/usage", deps.requireAdmin, async (c) => {
    return c.json(await storageUsage(deps.db, c.get("tenantId")));
  });

  routes.get("/destination", deps.requireAdmin, async (c) => {
    return c.json(await backupDestination(deps.db, c.get("tenantId"), actorOf(c)));
  });

  routes.get("/targets", deps.requireAdmin, async (c) => {
    return c.json(await listTargets(deps.db, c.get("tenantId"), actorOf(c)));
  });

  routes.post("/targets", deps.requireAdmin, async (c) => {
    const input = await parseJsonBody(c.req, createStorageTargetSchema);
    // Restore mode: a new primary is filled from what the restored database knows; data written
    // after the dump would stay behind on the old one (docs/STORAGE.md).
    if (input.role === "primary") {
      await assertNotInRestoreMode("primary_replacement", c.get("tenantId"));
    }
    return c.json(await createTarget(deps.db, c.get("tenantId"), input, actorOf(c)), 201);
  });

  routes.post("/node-pairings", deps.requireAdmin, async (c) => {
    const input = await parseJsonBody(c.req, startNodePairingSchema);
    const instanceUrl = (await configuredInstanceUrl()) ?? instanceOrigin(input.instanceUrl);
    if (!instanceUrl) {
      throw new ProblemError(422, "Address of this instance unknown", {
        type: "urn:restow:problem:storage-node-instance-url",
        detail:
          "Set the public address of this instance (RESTOW_PUBLIC_URL or the installation settings), or send instanceUrl.",
        extensions: { code: "instance_url_unknown" },
      });
    }
    const user = c.get("user");
    return c.json(
      await startPairing(deps.db, c.get("tenantId"), instanceUrl, {
        id: user.id,
        email: user.email,
        ip: clientIp(c),
      }),
      201,
    );
  });

  routes.get("/node-pairings/:id", deps.requireAdmin, async (c) => {
    const id = parseOrProblem(pairingIdParamSchema, c.req.param()).id;
    return c.json(await getPairing(deps.db, c.get("tenantId"), id));
  });

  routes.delete("/node-pairings/:id", deps.requireAdmin, async (c) => {
    const id = parseOrProblem(pairingIdParamSchema, c.req.param()).id;
    const user = c.get("user");
    return c.json(
      await revokePairing(deps.db, c.get("tenantId"), id, {
        id: user.id,
        email: user.email,
        ip: clientIp(c),
      }),
    );
  });

  routes.post("/targets/probe", deps.requireAdmin, async (c) => {
    const input = await parseJsonBody(c.req, probeStorageSchema);
    return c.json(await probeSettings(deps.db, c.get("tenantId"), input, actorOf(c)));
  });

  routes.post("/installation-default/test", deps.requireAdmin, async (c) => {
    return c.json(await testInstallationDefault(deps.db, c.get("tenantId"), actorOf(c)));
  });

  routes.get("/targets/:id", deps.requireAdmin, async (c) => {
    return c.json(await getTarget(deps.db, c.get("tenantId"), targetId(c), actorOf(c)));
  });

  routes.patch("/targets/:id", deps.requireAdmin, async (c) => {
    const patch = await parseJsonBody(c.req, updateStorageTargetSchema);
    const id = targetId(c);
    // Restore mode: a primary pointed elsewhere is a primary replacement (as POST /targets and
    // promote): data written after the dump would stay behind at the old location.
    if (await patchMovesPrimary(deps.db, c.get("tenantId"), id, patch.config)) {
      await assertNotInRestoreMode("primary_replacement", c.get("tenantId"));
    }
    return c.json(await updateTarget(deps.db, c.get("tenantId"), id, patch, actorOf(c)));
  });

  routes.delete("/targets/:id", deps.requireAdmin, async (c) => {
    await assertNotInRestoreMode("storage_target_removal", c.get("tenantId"));
    await deleteTarget(deps.db, c.get("tenantId"), targetId(c), actorOf(c));
    return c.body(null, 204);
  });

  routes.post("/targets/:id/test", deps.requireAdmin, async (c) => {
    return c.json(await testTarget(deps.db, c.get("tenantId"), targetId(c), actorOf(c)));
  });

  routes.post("/targets/:id/completeness", deps.requireAdmin, async (c) => {
    return c.json(await checkCompleteness(deps.db, c.get("tenantId"), targetId(c), actorOf(c)));
  });

  routes.get("/repositories/repairs", deps.requireAdmin, async (c) => {
    return c.json(await repositoryRepairs(deps.db, c.get("tenantId")));
  });

  routes.post("/repositories/scan", deps.requireAdmin, async (c) => {
    return c.json(await requestRepositoryScan(deps.db, c.get("tenantId"), actorOf(c)), 202);
  });

  // Changes repositories on the primary and marks lost restore points: a recent sign-in and the
  // typed confirmation (docs/STORAGE.md, "Repository repair").
  routes.post("/repositories/repair", deps.requireAdmin, async (c) => {
    const input = await parseJsonBody(c.req, requestRepairSchema);
    assertRecentSignIn(c.get("auth").session);
    await assertNotInRestoreMode("repository_repair_apply", c.get("tenantId"));
    return c.json(
      await requestRepositoryRepair(deps.db, c.get("tenantId"), input, actorOf(c)),
      202,
    );
  });

  // Whether this copy can become the primary, every reason it cannot yet, and the catch-up's
  // progress (docs/STORAGE.md, "Promoting a copy"), from the database alone (polled by the
  // dialog); `POST .../promotion/check` also compares the listings of primary and copy.
  routes.get("/targets/:id/promotion", deps.requireAdmin, async (c) => {
    return c.json(
      await promotionReadiness(deps.db, c.get("tenantId"), targetId(c), actorOf(c), {
        files: false,
      }),
    );
  });

  routes.post("/targets/:id/promotion/check", deps.requireAdmin, async (c) => {
    return c.json(
      await promotionReadiness(deps.db, c.get("tenantId"), targetId(c), actorOf(c), {
        files: true,
      }),
    );
  });

  routes.post("/targets/:id/catch-up", deps.requireAdmin, async (c) => {
    return c.json(await startCatchUp(deps.db, c.get("tenantId"), targetId(c), actorOf(c)), 202);
  });

  routes.post("/targets/:id/promote", deps.requireAdmin, async (c) => {
    await assertNotInRestoreMode("primary_replacement", c.get("tenantId"));
    return c.json(await promoteTarget(deps.db, c.get("tenantId"), targetId(c), actorOf(c)));
  });

  routes.post("/targets/:id/migration/cancel", deps.requireAdmin, async (c) => {
    const id = parseOrProblem(migrationIdParamSchema, c.req.param()).id;
    return c.json(await cancelMigration(deps.db, c.get("tenantId"), id, actorOf(c)));
  });

  routes.post("/targets/:id/migration/retry", deps.requireAdmin, async (c) => {
    await assertNotInRestoreMode("primary_replacement", c.get("tenantId"));
    const id = parseOrProblem(migrationIdParamSchema, c.req.param()).id;
    return c.json(await retryMigration(deps.db, c.get("tenantId"), id, actorOf(c)));
  });

  routes.put("/targets/:id/immutability", deps.requireAdmin, async (c) => {
    const input = await parseJsonBody(c.req, setImmutabilitySchema);
    const actor = actorOf(c);
    return c.json(
      await setImmutability(
        deps.db,
        c.get("tenantId"),
        targetId(c),
        { mode: input.mode, days: input.days ?? 0 },
        {
          ...actor,
          isProviderOwner: actor.isProviderOwner === true,
          session: c.get("auth").session,
        },
      ),
    );
  });

  routes.post("/targets/:id/drills/:drill", deps.requireAdmin, async (c) => {
    const kind = drillOf(c);
    return c.json(
      await requestDrill(deps.db, c.get("tenantId"), targetId(c), kind, actorOf(c), () =>
        sendDrillJob(deps.db),
      ),
      202,
    );
  });

  // A step of a running guided drill, done or not (docs/STORAGE-NODE.md 13).
  routes.post("/targets/:id/drills/:drill/steps/:step", deps.requireAdmin, async (c) => {
    const kind = drillOf(c);
    const body = await parseJsonBody(c.req, drillStepSchema);
    return c.json(
      await confirmDrillStep(
        deps.db,
        c.get("tenantId"),
        targetId(c),
        kind,
        { step: c.req.param("step"), result: body.result, note: body.note },
        actorOf(c),
        () => sendDrillJob(deps.db),
      ),
    );
  });

  routes.post("/targets/:id/drills/:drill/cancel", deps.requireAdmin, async (c) => {
    return c.json(
      await cancelDrill(deps.db, c.get("tenantId"), targetId(c), drillOf(c), actorOf(c)),
    );
  });

  routes.post("/targets/:id/immutability/verify", deps.requireAdmin, async (c) => {
    const actor = actorOf(c);
    return c.json(
      await verifyImmutabilityNow(deps.db, c.get("tenantId"), targetId(c), {
        ...actor,
        isProviderOwner: actor.isProviderOwner === true,
      }),
    );
  });

  return routes;
}

export const storageRoutes = buildStorageRoutes({
  db,
  requireAdmin: requireTenant("tenant_admin"),
});
