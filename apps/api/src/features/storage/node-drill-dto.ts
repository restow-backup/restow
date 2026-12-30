import { DELETE_ATTEMPT_DRILL } from "@restow/core";
import { storageDrills } from "@restow/db";
import { and, desc, eq } from "drizzle-orm";
import type { DbExecutor } from "../../lib/tenant-context.js";

/**
 * The emergency drill of a storage node as the repository card shows it (docs/STORAGE-NODE.md
 * 13, apps/worker storage-drills.ts): the last run of the delete attempt with what the node
 * answered, the last run that passed, and whether an admin's request waits for the worker.
 */
export interface NodeDrillDto {
  last: {
    status: "passed" | "failed" | "error";
    trigger: string;
    startedAt: string | null;
    durationMs: number | null;
    steps: { step: string; result: string; answer: string }[];
    errorMessage: string | null;
  } | null;
  lastPassedAt: string | null;
  queued: boolean;
}

type DrillRow = typeof storageDrills.$inferSelect;

/** The drill state of one target from its rows, newest first. */
export function toNodeDrillDto(rows: readonly DrillRow[]): NodeDrillDto {
  const finished = rows.filter((row) => row.status !== "queued");
  const last = finished[0] ?? null;
  const passed = finished.find((row) => row.status === "passed") ?? null;
  return {
    last: last
      ? {
          status: last.status as "passed" | "failed" | "error",
          trigger: last.trigger,
          startedAt: last.startedAt?.toISOString() ?? null,
          durationMs: last.durationMs,
          steps: last.steps ?? [],
          errorMessage: last.errorMessage,
        }
      : null,
    lastPassedAt: passed?.startedAt?.toISOString() ?? null,
    queued: rows.some((row) => row.status === "queued"),
  };
}

/** The drill state of every storage node of the tenant, by target (from its newest 2000 runs). */
export async function latestNodeDrills(
  tx: DbExecutor,
  tenantId: string,
): Promise<Map<string, NodeDrillDto>> {
  const rows = await tx
    .select()
    .from(storageDrills)
    .where(and(eq(storageDrills.tenantId, tenantId), eq(storageDrills.kind, DELETE_ATTEMPT_DRILL)))
    .orderBy(desc(storageDrills.createdAt))
    .limit(2000);
  const byTarget = new Map<string, DrillRow[]>();
  for (const row of rows) {
    byTarget.set(row.targetId, [...(byTarget.get(row.targetId) ?? []), row]);
  }
  return new Map([...byTarget].map(([id, list]) => [id, toNodeDrillDto(list)]));
}

/** The drill state of one storage node. */
export async function latestNodeDrill(tx: DbExecutor, targetId: string): Promise<NodeDrillDto> {
  const rows = await tx
    .select()
    .from(storageDrills)
    .where(and(eq(storageDrills.targetId, targetId), eq(storageDrills.kind, DELETE_ATTEMPT_DRILL)))
    .orderBy(desc(storageDrills.createdAt))
    .limit(200);
  return toNodeDrillDto(rows);
}

/**
 * Ask for a delete attempt now ("Drill now"): one queued row per target, run by the worker at its
 * next pass (within five minutes). Returns false when one waits already.
 */
export async function queueNodeDrill(
  tx: DbExecutor,
  tenantId: string,
  targetId: string,
  requestedBy: string,
): Promise<boolean> {
  const [waiting] = await tx
    .select({ id: storageDrills.id })
    .from(storageDrills)
    .where(
      and(
        eq(storageDrills.targetId, targetId),
        eq(storageDrills.kind, DELETE_ATTEMPT_DRILL),
        eq(storageDrills.status, "queued"),
      ),
    )
    .limit(1);
  if (waiting) {
    return false;
  }
  await tx.insert(storageDrills).values({
    tenantId,
    targetId,
    kind: DELETE_ATTEMPT_DRILL,
    trigger: "manual",
    status: "queued",
    requestedBy,
  });
  return true;
}
