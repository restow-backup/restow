/**
 * The emergency drills of storage nodes (docs/STORAGE-NODE.md, section 13), run with the endpoint
 * monitor every five minutes. For now one drill: the delete attempt (packages/core node-drill.ts),
 * weekly on every storage node that is a primary or a copy, and at once when an admin asked for it
 * ("Drill now" queues a row). Each run is a row of `storage_drills` with what the node answered.
 *
 * A failed run (the node gave in) is announced every time as `storage.node_alert` with the code
 * `drill_failed`; a run that could not be made (`drill_error`) is announced once per episode, like
 * the node's other findings. At most {@link MAX_DRILLS_PER_PASS} drills per pass.
 */
import {
  DELETE_ATTEMPT_DRILL,
  type DrillResult,
  NodeStorageBackend,
  openStorageTarget,
  runDeleteAttemptDrill,
  type SecretReader,
} from "@restow/core";
import { STORAGE_DRILL_RETENTION_DAYS, storageDrills, storageTargets } from "@restow/db";
import { and, desc, eq, inArray, lt, ne, sql } from "drizzle-orm";
import type { EndpointJobDeps } from "./endpoints/common.js";
import { PgSecretReader, tenantRunner, withTenantTx } from "./handlers/framework.js";
import { raiseEvents } from "./reporting.js";
import { NODE_ALERT_EVENT } from "./storage-nodes.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** How often the delete attempt runs on a node. */
export const DELETE_ATTEMPT_EVERY_MS = 7 * DAY_MS;
export const MAX_DRILLS_PER_PASS = 10;
/** How long one drill may take before it counts as not made. */
const DRILL_TIMEOUT_MS = 60_000;

export interface DrillSummary {
  run: number;
  alerts: number;
  removed: number;
}

/** Runs the delete attempt on one node; replaced in tests. */
export type DrillRunner = (
  target: { id: string; kind: string; config: unknown; secretRef: string | null },
  secrets: SecretReader,
  tenantId: string,
) => Promise<DrillResult>;

export const runNodeDrill: DrillRunner = async (target, secrets, tenantId) => {
  const opened = await openStorageTarget(target, secrets);
  const backend = opened.backend as NodeStorageBackend;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      runDeleteAttemptDrill(backend, tenantId),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("the drill did not finish in time")),
          DRILL_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (backend instanceof NodeStorageBackend) {
      backend.close();
    }
  }
};

/** The English line of a drill alert (the UI shows its own from `details.code`). */
export function drillAlertMessage(target: string, result: DrillResult): string {
  if (result.outcome === "failed") {
    const gave = result.steps
      .filter((step) => step.result === "failed")
      .map((step) => `${step.step} (${step.answer})`)
      .join(", ");
    return `The emergency drill on the storage node ${target} failed: the node did not refuse ${gave}. Locked backups on it may not be safe from deletion.`;
  }
  return `The emergency drill on the storage node ${target} could not be made: ${result.error ?? "no answer"}`;
}

interface DueDrill {
  id: string;
  tenantId: string;
  name: string | null;
  config: unknown;
  secretRef: string | null;
  queuedId: string | null;
}

/** The node targets with a drill due: asked for, or the last run a week ago or never. */
async function dueDrills(deps: EndpointJobDeps, now: Date, limit: number): Promise<DueDrill[]> {
  const rows = await deps.providerDb
    .select({
      id: storageTargets.id,
      tenantId: storageTargets.tenantId,
      name: storageTargets.name,
      config: storageTargets.config,
      secretRef: storageTargets.secretRef,
      // Qualified by hand: inside the subqueries a bare "id" would be the drill's own.
      queuedId: sql<
        string | null
      >`(select d.id from storage_drills d where d.target_id = "storage_targets"."id" and d.kind = ${DELETE_ATTEMPT_DRILL} and d.status = 'queued' order by d.created_at limit 1)`,
      last: sql<Date | null>`(select max(d.started_at) from storage_drills d where d.target_id = "storage_targets"."id" and d.kind = ${DELETE_ATTEMPT_DRILL} and d.status <> 'queued')`,
    })
    .from(storageTargets)
    .where(and(eq(storageTargets.kind, "node"), inArray(storageTargets.role, ["primary", "copy"])));
  const cutoff = now.getTime() - DELETE_ATTEMPT_EVERY_MS;
  return rows
    .filter(
      (row) =>
        row.tenantId !== null &&
        (row.queuedId !== null || !row.last || new Date(row.last).getTime() <= cutoff),
    )
    .sort((a, b) => {
      // Asked for first, then the longest without a drill.
      if ((a.queuedId === null) !== (b.queuedId === null)) {
        return a.queuedId ? -1 : 1;
      }
      return (a.last ? new Date(a.last).getTime() : 0) - (b.last ? new Date(b.last).getTime() : 0);
    })
    .slice(0, limit)
    .map((row) => ({
      id: row.id,
      tenantId: row.tenantId as string,
      name: row.name,
      config: row.config,
      secretRef: row.secretRef,
      queuedId: row.queuedId,
    }));
}

/** Run every drill that is due, record and announce it, remove records past their retention. */
export async function runStorageDrills(
  deps: EndpointJobDeps,
  now: Date,
  options: { run?: DrillRunner; limit?: number } = {},
): Promise<DrillSummary> {
  const run = options.run ?? runNodeDrill;
  const summary: DrillSummary = { run: 0, alerts: 0, removed: 0 };
  for (const target of await dueDrills(deps, now, options.limit ?? MAX_DRILLS_PER_PASS)) {
    if (deps.runtime.shutdownSignal.aborted) {
      break;
    }
    try {
      const keys = await deps.runtime.keyrings.get(target.tenantId);
      const secrets = new PgSecretReader(
        tenantRunner(deps.db, target.tenantId),
        target.tenantId,
        keys,
      );
      const startedAt = new Date();
      let result: DrillResult;
      try {
        result = await run({ ...target, kind: "node" }, secrets, target.tenantId);
      } catch (caught) {
        result = {
          outcome: "error",
          key: "",
          steps: [],
          durationMs: Date.now() - startedAt.getTime(),
          removed: 0,
          error: (caught instanceof Error ? caught.message : String(caught)).slice(0, 300),
        };
      }
      summary.alerts += await withTenantTx(deps.db, target.tenantId, async (tx) => {
        const [previous] = await tx
          .select({ status: storageDrills.status })
          .from(storageDrills)
          .where(
            and(
              eq(storageDrills.targetId, target.id),
              eq(storageDrills.kind, DELETE_ATTEMPT_DRILL),
              ne(storageDrills.status, "queued"),
            ),
          )
          .orderBy(desc(storageDrills.startedAt))
          .limit(1);
        const record = {
          status: result.outcome,
          startedAt,
          finishedAt: new Date(startedAt.getTime() + result.durationMs),
          durationMs: result.durationMs,
          steps: [...result.steps],
          objectKey: result.key || null,
          errorMessage: result.error ?? null,
        };
        if (target.queuedId) {
          await tx.update(storageDrills).set(record).where(eq(storageDrills.id, target.queuedId));
        } else {
          await tx.insert(storageDrills).values({
            tenantId: target.tenantId,
            targetId: target.id,
            kind: DELETE_ATTEMPT_DRILL,
            trigger: "schedule",
            ...record,
          });
        }
        const announce =
          result.outcome === "failed" ||
          (result.outcome === "error" && previous?.status !== "error");
        if (!announce) {
          return 0;
        }
        const targetName = target.name ?? "storage node";
        const code = result.outcome === "failed" ? "drill_failed" : "drill_error";
        await raiseEvents(
          tx,
          [
            {
              tenantId: target.tenantId,
              level: result.outcome === "failed" ? "error" : "warning",
              event: NODE_ALERT_EVENT,
              message: drillAlertMessage(targetName, result),
              details: {
                code,
                targetId: target.id,
                objectName: targetName,
                drill: DELETE_ATTEMPT_DRILL,
                steps: result.steps
                  .filter((step) => step.result !== "ok")
                  .map((step) => `${step.step}: ${step.answer}`)
                  .join("; "),
                error: result.error ?? null,
              },
            },
          ],
          now,
        );
        return 1;
      });
      summary.run++;
    } catch (caught) {
      deps.runtime.logger.warn("a storage drill could not be recorded", {
        targetId: target.id,
        tenantId: target.tenantId,
        errorMessage: caught instanceof Error ? caught.message : String(caught),
      });
    }
  }
  const cutoff = new Date(now.getTime() - STORAGE_DRILL_RETENTION_DAYS * DAY_MS);
  const removed = await deps.providerDb
    .delete(storageDrills)
    .where(and(lt(storageDrills.createdAt, cutoff), ne(storageDrills.status, "queued")))
    .returning({ id: storageDrills.id });
  summary.removed = removed.length;
  return summary;
}
