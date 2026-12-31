/**
 * The emergency drills of storage targets (docs/STORAGE-NODE.md, section 13). Each run is a row of
 * `storage_drills` with what the target answered at each step and how long it took.
 *
 *   - `delete_attempt` (packages/core node-drill.ts): weekly on every storage node that is a
 *     primary or a copy, run with the endpoint monitor every five minutes;
 *   - `server_lost` (./restore-drill.ts): monthly on every primary of a tenant, a restore point
 *     read from that target alone with the master key, without the database;
 *   - `copy_instead`: the same monthly on every copy, as if the primary could not be reached;
 *   - `whole_object` (./restore-drill.ts): quarterly on every primary, the largest protected
 *     object of the tenant up to RESTOW_DRILL_MAX_BYTES (20 GB) restored in full into
 *     RESTOW_DRILL_DIR, every file hash-checked, the copy deleted: the measured restore time.
 *
 * The reading drills run in their own queue (`endpoint-storage-drill`, hourly), since one may read
 * for minutes. Every drill also runs at once when an admin asked for it ("Drill now" queues a
 * row). They cover the tenants' own storage targets; the installation's default storage has no
 * target row and is not drilled yet.
 *
 * A failed run (the target gave in, or a restore point did not read) is announced every time as
 * `storage.drill_alert` with the code `drill_failed`; a run that could not be made (`drill_error`)
 * once per episode.
 *
 * The guided drills (packages/core guided-drill.ts: new instance, disk failure, silence) are
 * started by an admin and run while a person works through them: {@link advanceGuidedDrills}
 * checks with every monitor pass what the node's samples show, and ends a run when every step is
 * done, one failed, or it took longer than 14 days.
 */

import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  advanceGuidedDrill,
  COPY_INSTEAD_DRILL,
  DELETE_ATTEMPT_DRILL,
  type DrillKind,
  type DrillResult,
  type GuidedDrillKind,
  type GuidedSample,
  type GuidedStep,
  isGuidedDrill,
  type NodeStatus,
  NodeStorageBackend,
  openStorageTarget,
  runDeleteAttemptDrill,
  SERVER_LOST_DRILL,
  type SecretReader,
  type StorageBackend,
  WHOLE_OBJECT_DRILL,
} from "@restow/core";
import {
  protectedObjects,
  STORAGE_DRILL_RETENTION_DAYS,
  snapshots,
  storageDrills,
  storageNodeSamples,
  storageTargets,
} from "@restow/db";
import { and, asc, desc, eq, gte, inArray, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import type { EndpointJobDeps } from "./endpoints/common.js";
import { PgSecretReader, tenantRunner, withTenantTx } from "./handlers/framework.js";
import { raiseEvents } from "./reporting.js";
import { runRestoreDrill, runWholeObjectDrill, type WholeObjectPick } from "./restore-drill.js";

const DAY_MS = 24 * 60 * 60 * 1000;
export const DRILL_ALERT_EVENT = "storage.drill_alert";
/** How often each drill runs on a target. */
export const DRILL_EVERY_MS: Record<DrillKind, number> = {
  [DELETE_ATTEMPT_DRILL]: 7 * DAY_MS,
  [SERVER_LOST_DRILL]: 30 * DAY_MS,
  [COPY_INSTEAD_DRILL]: 30 * DAY_MS,
  [WHOLE_OBJECT_DRILL]: 91 * DAY_MS,
};
/** The largest object the whole-object drill restores (RESTOW_DRILL_MAX_BYTES, 20 GB by default). */
export const DEFAULT_DRILL_MAX_BYTES = 20 * 1000 * 1000 * 1000;
/** Where the whole-object drill writes its restore (RESTOW_DRILL_DIR). */
function drillScratchDir(): string {
  return process.env.RESTOW_DRILL_DIR || join(tmpdir(), "restow-drills");
}
export function drillMaxBytes(): number {
  const raw = Number(process.env.RESTOW_DRILL_MAX_BYTES);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_DRILL_MAX_BYTES;
}
/** Kept for the tests' sake: the delete attempt's cadence. */
export const DELETE_ATTEMPT_EVERY_MS = DRILL_EVERY_MS[DELETE_ATTEMPT_DRILL];
export const MAX_DRILLS_PER_PASS = 10;
/** Reading drills per job: each may read for minutes. */
export const MAX_READING_DRILLS_PER_JOB = 5;
/** How long a delete attempt may take before it counts as not made. */
const DELETE_ATTEMPT_TIMEOUT_MS = 60_000;
/** How long a reading drill may take (building the index of a large repository included). */
const READING_DRILL_TIMEOUT_MS = 2 * 60 * 60 * 1000;
/** How long a whole-object drill may take: 20 GB at a slow 5 MB/s is about an hour. */
const WHOLE_OBJECT_TIMEOUT_MS = 6 * 60 * 60 * 1000;
/** The master key as restow-restore takes it: the worker's own environment variable. */
const MASTER_KEY_REF = "RESTOW_MASTER_KEY";

export interface DrillSummary {
  run: number;
  alerts: number;
  removed: number;
}

interface DrillTarget {
  id: string;
  kind: string;
  config: unknown;
  secretRef: string | null;
}

/** Runs one drill on one target; replaced in tests. */
export type DrillRunner = (
  target: DrillTarget,
  secrets: SecretReader,
  tenantId: string,
  drill: DrillKind,
  /** For the whole-object drill: the restore point chosen for it. */
  pick?: WholeObjectPick,
) => Promise<DrillResult>;

function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} did not finish in time`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export const runDrill: DrillRunner = async (target, secrets, tenantId, drill, pick) => {
  const opened = await openStorageTarget(target, secrets);
  const backend: StorageBackend = opened.backend;
  try {
    if (drill === DELETE_ATTEMPT_DRILL) {
      return await withTimeout(
        runDeleteAttemptDrill(backend as NodeStorageBackend, tenantId),
        DELETE_ATTEMPT_TIMEOUT_MS,
        "the drill",
      );
    }
    if (drill === WHOLE_OBJECT_DRILL && pick) {
      return await withTimeout(
        runWholeObjectDrill(backend, tenantId, pick, {
          keyRef: MASTER_KEY_REF,
          scratchDir: drillScratchDir(),
        }),
        WHOLE_OBJECT_TIMEOUT_MS,
        "the drill",
      );
    }
    return await withTimeout(
      runRestoreDrill(backend, tenantId, { keyRef: MASTER_KEY_REF }),
      READING_DRILL_TIMEOUT_MS,
      "the drill",
    );
  } finally {
    if (backend instanceof NodeStorageBackend) {
      backend.close();
    }
  }
};

/** The English line of a drill alert (the UI shows its own from `details.code` and `details.drill`). */
export function drillAlertMessage(target: string, drill: DrillKind, result: DrillResult): string {
  const name =
    drill === DELETE_ATTEMPT_DRILL
      ? "delete attempt"
      : drill === SERVER_LOST_DRILL
        ? 'drill "server lost"'
        : drill === WHOLE_OBJECT_DRILL
          ? 'drill "whole object"'
          : 'drill "copy instead of the primary"';
  if (result.outcome === "failed") {
    const failed = result.steps
      .filter((step) => step.result === "failed")
      .map((step) => `${step.step} (${step.answer})`)
      .join(", ");
    return drill === DELETE_ATTEMPT_DRILL
      ? `The ${name} on the storage target ${target} failed: it did not refuse ${failed}. Locked backups on it may not be safe from deletion.`
      : drill === WHOLE_OBJECT_DRILL
        ? `The ${name} on the storage target ${target} failed at ${failed}: a whole restore point did not restore.`
        : `The ${name} on the storage target ${target} failed at ${failed}. Without the server, backups on it may not restore.`;
  }
  return `The ${name} on the storage target ${target} could not be made: ${result.error ?? "no answer"}`;
}

interface DueDrill extends DrillTarget {
  tenantId: string;
  name: string | null;
  drill: DrillKind;
  queuedId: string | null;
}

/** Which targets a drill applies to; none while the drill "silence" pauses it. */
function appliesTo(drill: DrillKind, now: Date) {
  const notPaused = or(isNull(storageTargets.pausedUntil), lte(storageTargets.pausedUntil, now));
  if (drill === DELETE_ATTEMPT_DRILL) {
    return and(
      eq(storageTargets.kind, "node"),
      inArray(storageTargets.role, ["primary", "copy"]),
      notPaused,
    );
  }
  return and(
    ne(storageTargets.kind, "installation_default"),
    eq(storageTargets.role, drill === COPY_INSTEAD_DRILL ? "copy" : "primary"),
    notPaused,
  );
}

/**
 * The restore point the whole-object drill restores: of each protected object's latest restore
 * point, the largest up to `maxBytes`. Null with the reason when none fits.
 */
export async function pickWholeObject(
  deps: Pick<EndpointJobDeps, "db">,
  tenantId: string,
  maxBytes: number,
): Promise<{ pick: WholeObjectPick | null; reason: string }> {
  const latest = await withTenantTx(deps.db, tenantId, (tx) =>
    tx
      .selectDistinctOn([snapshots.protectedObjectId], {
        manifestKey: snapshots.manifestPath,
        byteSize: snapshots.byteSize,
        displayName: protectedObjects.displayName,
        externalId: protectedObjects.externalId,
      })
      .from(snapshots)
      .innerJoin(protectedObjects, eq(protectedObjects.id, snapshots.protectedObjectId))
      .where(and(eq(snapshots.tenantId, tenantId), eq(snapshots.status, "active")))
      .orderBy(snapshots.protectedObjectId, desc(snapshots.sequence)),
  );
  const usable = latest.filter(
    (row): row is typeof row & { manifestKey: string } => row.manifestKey !== null,
  );
  if (usable.length === 0) {
    return { pick: null, reason: "no restore point of this tenant yet" };
  }
  const fitting = usable
    .filter((row) => row.byteSize <= maxBytes)
    .sort((a, b) => b.byteSize - a.byteSize)[0];
  if (!fitting) {
    const smallest = [...usable].sort((a, b) => a.byteSize - b.byteSize)[0];
    return {
      pick: null,
      reason: `every object is above the limit of ${maxBytes} bytes (the smallest, ${smallest?.displayName ?? smallest?.externalId}, has ${smallest?.byteSize} bytes)`,
    };
  }
  return {
    pick: {
      manifestKey: fitting.manifestKey,
      name: fitting.displayName ?? fitting.externalId,
      byteSize: fitting.byteSize,
    },
    reason: "",
  };
}

/** The targets with a drill of these kinds due: asked for, or the last run too long ago or never. */
export async function dueDrills(
  deps: Pick<EndpointJobDeps, "providerDb">,
  now: Date,
  drills: readonly DrillKind[],
  limit: number,
): Promise<DueDrill[]> {
  const due: (DueDrill & { last: number })[] = [];
  for (const drill of drills) {
    const rows = await deps.providerDb
      .select({
        id: storageTargets.id,
        tenantId: storageTargets.tenantId,
        name: storageTargets.name,
        kind: storageTargets.kind,
        config: storageTargets.config,
        secretRef: storageTargets.secretRef,
        // Qualified by hand: inside the subqueries a bare "id" would be the drill's own.
        queuedId: sql<
          string | null
        >`(select d.id from storage_drills d where d.target_id = "storage_targets"."id" and d.kind = ${drill} and d.status = 'queued' order by d.created_at limit 1)`,
        last: sql<Date | null>`(select max(d.started_at) from storage_drills d where d.target_id = "storage_targets"."id" and d.kind = ${drill} and d.status <> 'queued')`,
      })
      .from(storageTargets)
      .where(appliesTo(drill, now));
    const cutoff = now.getTime() - DRILL_EVERY_MS[drill];
    for (const row of rows) {
      const last = row.last ? new Date(row.last).getTime() : 0;
      if (row.tenantId === null || (row.queuedId === null && last > cutoff)) {
        continue;
      }
      due.push({
        id: row.id,
        tenantId: row.tenantId,
        name: row.name,
        kind: row.kind,
        config: row.config,
        secretRef: row.secretRef,
        drill,
        queuedId: row.queuedId,
        last,
      });
    }
  }
  // Asked for first, then the longest without a drill.
  return due
    .sort((a, b) =>
      (a.queuedId === null) !== (b.queuedId === null) ? (a.queuedId ? -1 : 1) : a.last - b.last,
    )
    .slice(0, limit);
}

/** Run each due drill, record it and announce what failed. */
async function runDue(
  deps: EndpointJobDeps,
  now: Date,
  due: readonly DueDrill[],
  run: DrillRunner,
): Promise<DrillSummary> {
  const summary: DrillSummary = { run: 0, alerts: 0, removed: 0 };
  // Start times on the pass's clock, which decides what is due (the tests move it).
  const passStarted = Date.now();
  for (const target of due) {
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
      const startedAt = new Date(now.getTime() + (Date.now() - passStarted));
      const clockStarted = Date.now();
      let result: DrillResult;
      try {
        if (target.drill === WHOLE_OBJECT_DRILL) {
          const chosen = await pickWholeObject(deps, target.tenantId, drillMaxBytes());
          result = chosen.pick
            ? await run(target, secrets, target.tenantId, target.drill, chosen.pick)
            : {
                outcome: "skipped",
                key: "",
                steps: [{ step: "restore_point", result: "ok", answer: chosen.reason }],
                durationMs: 0,
                removed: 0,
              };
        } else {
          result = await run(target, secrets, target.tenantId, target.drill);
        }
      } catch (caught) {
        result = {
          outcome: "error",
          key: "",
          steps: [],
          durationMs: Date.now() - clockStarted,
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
              eq(storageDrills.kind, target.drill),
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
          bytes: result.bytes ?? null,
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
            kind: target.drill,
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
        const targetName = target.name ?? "storage target";
        await raiseEvents(
          tx,
          [
            {
              tenantId: target.tenantId,
              level: result.outcome === "failed" ? "error" : "warning",
              event: DRILL_ALERT_EVENT,
              message: drillAlertMessage(targetName, target.drill, result),
              details: {
                code: result.outcome === "failed" ? "drill_failed" : "drill_error",
                drill: target.drill,
                targetId: target.id,
                objectName: targetName,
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
        drill: target.drill,
        errorMessage: caught instanceof Error ? caught.message : String(caught),
      });
    }
  }
  return summary;
}

const GUIDED_NAMES: Record<GuidedDrillKind, string> = {
  new_instance: 'guided drill "new instance"',
  disk_failure: 'guided drill "disk failure"',
  silence: 'guided drill "silence"',
};

/** The English line of a guided drill's alert. */
export function guidedAlertMessage(
  target: string,
  drill: GuidedDrillKind,
  outcome: "failed" | "error",
  steps: readonly GuidedStep[],
  error: string | undefined,
): string {
  if (outcome === "failed") {
    const failed = steps
      .filter((step) => step.result === "failed")
      .map((step) => `${step.step} (${step.answer})`)
      .join(", ");
    return `The ${GUIDED_NAMES[drill]} on the storage target ${target} failed at ${failed}.`;
  }
  return `The ${GUIDED_NAMES[drill]} on the storage target ${target} could not be finished: ${error ?? "no answer"}`;
}

/**
 * Every running guided drill, checked against the node's samples since its start: the steps
 * Restow can see are marked, and a run that is done, failed or too old is ended and announced.
 */
export async function advanceGuidedDrills(
  deps: Pick<EndpointJobDeps, "db" | "providerDb">,
  now: Date,
): Promise<{ finished: number; alerts: number }> {
  const running = await deps.providerDb
    .select({
      id: storageDrills.id,
      tenantId: storageDrills.tenantId,
      targetId: storageDrills.targetId,
      kind: storageDrills.kind,
      startedAt: storageDrills.startedAt,
      steps: storageDrills.steps,
      name: storageTargets.name,
    })
    .from(storageDrills)
    .innerJoin(storageTargets, eq(storageTargets.id, storageDrills.targetId))
    .where(eq(storageDrills.status, "running"));
  const result = { finished: 0, alerts: 0 };
  for (const run of running) {
    if (!isGuidedDrill(run.kind) || !run.startedAt) {
      continue;
    }
    const kind = run.kind;
    const startedAt = run.startedAt;
    result.alerts += await withTenantTx(deps.db, run.tenantId, async (tx) => {
      const rows = await tx
        .select({
          sampledAt: storageNodeSamples.sampledAt,
          ok: storageNodeSamples.ok,
          status: storageNodeSamples.status,
          findings: storageNodeSamples.findings,
        })
        .from(storageNodeSamples)
        .where(
          and(
            eq(storageNodeSamples.targetId, run.targetId),
            gte(storageNodeSamples.sampledAt, startedAt),
          ),
        )
        .orderBy(asc(storageNodeSamples.sampledAt));
      const samples: GuidedSample[] = rows.map((row) => ({
        sampledAt: row.sampledAt,
        ok: row.ok,
        status: (row.status as unknown as NodeStatus | null) ?? null,
        findings: row.findings,
      }));
      const advanced = advanceGuidedDrill({
        kind,
        startedAt,
        now,
        steps: (run.steps ?? []) as GuidedStep[],
        samples,
      });
      const done = advanced.outcome !== "running";
      await tx
        .update(storageDrills)
        .set({
          steps: advanced.steps.map((step) => ({ ...step })),
          ...(done
            ? {
                status: advanced.outcome,
                finishedAt: now,
                durationMs: now.getTime() - startedAt.getTime(),
                errorMessage: advanced.error ?? null,
              }
            : {}),
        })
        .where(and(eq(storageDrills.id, run.id), eq(storageDrills.status, "running")));
      if (!done) {
        return 0;
      }
      result.finished++;
      // The silence is over with the run, whatever it came to.
      await tx
        .update(storageTargets)
        .set({ pausedUntil: null })
        .where(and(eq(storageTargets.id, run.targetId), lte(storageTargets.pausedUntil, now)));
      if (advanced.outcome === "passed") {
        return 0;
      }
      const outcome = advanced.outcome === "failed" ? "failed" : "error";
      const [previous] = await tx
        .select({ status: storageDrills.status })
        .from(storageDrills)
        .where(
          and(
            eq(storageDrills.targetId, run.targetId),
            eq(storageDrills.kind, kind),
            ne(storageDrills.id, run.id),
            inArray(storageDrills.status, ["passed", "failed", "error"]),
          ),
        )
        .orderBy(desc(storageDrills.finishedAt))
        .limit(1);
      if (outcome === "error" && previous?.status === "error") {
        return 0;
      }
      const targetName = run.name ?? "storage target";
      await raiseEvents(
        tx,
        [
          {
            tenantId: run.tenantId,
            level: outcome === "failed" ? "error" : "warning",
            event: DRILL_ALERT_EVENT,
            message: guidedAlertMessage(targetName, kind, outcome, advanced.steps, advanced.error),
            details: {
              code: outcome === "failed" ? "drill_failed" : "drill_error",
              drill: kind,
              targetId: run.targetId,
              objectName: targetName,
              steps: advanced.steps
                .filter((step) => step.result === "failed" || step.result === "error")
                .map((step) => `${step.step}: ${step.answer}`)
                .join("; "),
              error: advanced.error ?? null,
            },
          },
        ],
        now,
      );
      return 1;
    });
  }
  return result;
}

/** The delete attempts that are due, with the endpoint monitor; removes records past retention. */
export async function runStorageDrills(
  deps: EndpointJobDeps,
  now: Date,
  options: { run?: DrillRunner; limit?: number } = {},
): Promise<DrillSummary> {
  const due = await dueDrills(
    deps,
    now,
    [DELETE_ATTEMPT_DRILL],
    options.limit ?? MAX_DRILLS_PER_PASS,
  );
  const summary = await runDue(deps, now, due, options.run ?? runDrill);
  const guided = await advanceGuidedDrills(deps, now);
  summary.alerts += guided.alerts;
  const cutoff = new Date(now.getTime() - STORAGE_DRILL_RETENTION_DAYS * DAY_MS);
  const removed = await deps.providerDb
    .delete(storageDrills)
    .where(
      and(
        lt(storageDrills.createdAt, cutoff),
        ne(storageDrills.status, "queued"),
        ne(storageDrills.status, "running"),
      ),
    )
    .returning({ id: storageDrills.id });
  summary.removed = removed.length;
  return summary;
}

/** The reading drills that are due: the job of `endpoint-storage-drill`. */
export async function runReadingDrills(
  deps: EndpointJobDeps,
  now: Date,
  options: { run?: DrillRunner; limit?: number } = {},
): Promise<DrillSummary> {
  const due = await dueDrills(
    deps,
    now,
    [SERVER_LOST_DRILL, COPY_INSTEAD_DRILL, WHOLE_OBJECT_DRILL],
    options.limit ?? MAX_READING_DRILLS_PER_JOB,
  );
  return runDue(deps, now, due, options.run ?? runDrill);
}

/** The queue's job: no payload. */
export async function endpointStorageDrill(deps: EndpointJobDeps): Promise<DrillSummary> {
  const now = deps.runtime.now?.() ?? new Date();
  // A step confirmed in the UI sends this job: the run ends without waiting for the monitor.
  const guided = await advanceGuidedDrills(deps, now);
  const summary = await runReadingDrills(deps, now);
  return { ...summary, alerts: summary.alerts + guided.alerts };
}
