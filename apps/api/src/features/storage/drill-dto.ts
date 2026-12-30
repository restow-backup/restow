import {
  COPY_INSTEAD_DRILL,
  DELETE_ATTEMPT_DRILL,
  type DrillKind,
  SERVER_LOST_DRILL,
  WHOLE_OBJECT_DRILL,
} from "@restow/core";
import { storageDrills } from "@restow/db";
import { and, desc, eq } from "drizzle-orm";
import type { DbExecutor } from "../../lib/tenant-context.js";

/**
 * The emergency drills of a storage target as the repository card shows them (docs/STORAGE-NODE.md
 * 13, apps/worker storage-drills.ts): for each drill that applies to the target, its last run with
 * what the target answered, the last run that passed, and whether an admin's request waits.
 */
export interface DrillStateDto {
  last: {
    status: "passed" | "failed" | "error" | "skipped";
    trigger: string;
    startedAt: string | null;
    durationMs: number | null;
    bytes: number | null;
    steps: { step: string; result: string; answer: string }[];
    errorMessage: string | null;
  } | null;
  lastPassedAt: string | null;
  queued: boolean;
}

export type StorageDrillsDto = Partial<Record<DrillKind, DrillStateDto>>;

type DrillRow = typeof storageDrills.$inferSelect;
type TargetShape = { kind: string; role: string };

/** The drills that apply to a target: the delete attempt on a node, a reading drill on any. */
export function drillsOf(target: TargetShape): DrillKind[] {
  if (target.kind === "installation_default") {
    return [];
  }
  const kinds: DrillKind[] = [];
  if (target.kind === "node" && (target.role === "primary" || target.role === "copy")) {
    kinds.push(DELETE_ATTEMPT_DRILL);
  }
  if (target.role === "primary") {
    kinds.push(SERVER_LOST_DRILL, WHOLE_OBJECT_DRILL);
  } else if (target.role === "copy") {
    kinds.push(COPY_INSTEAD_DRILL);
  }
  return kinds;
}

/** The state of one drill from its rows, newest first. */
export function toDrillStateDto(rows: readonly DrillRow[]): DrillStateDto {
  const finished = rows.filter((row) => row.status !== "queued");
  const last = finished[0] ?? null;
  const passed = finished.find((row) => row.status === "passed") ?? null;
  return {
    last: last
      ? {
          status: last.status as NonNullable<DrillStateDto["last"]>["status"],
          trigger: last.trigger,
          startedAt: last.startedAt?.toISOString() ?? null,
          durationMs: last.durationMs,
          bytes: last.bytes,
          steps: last.steps ?? [],
          errorMessage: last.errorMessage,
        }
      : null,
    lastPassedAt: passed?.startedAt?.toISOString() ?? null,
    queued: rows.some((row) => row.status === "queued"),
  };
}

/** The drills of a target from its rows (newest first), for the kinds that apply to it. */
export function toStorageDrillsDto(
  target: TargetShape,
  rows: readonly DrillRow[],
): StorageDrillsDto {
  const dto: StorageDrillsDto = {};
  for (const kind of drillsOf(target)) {
    dto[kind] = toDrillStateDto(rows.filter((row) => row.kind === kind));
  }
  return dto;
}

/** The drill rows of every target of the tenant, by target (from its newest 5000 runs). */
export async function drillRowsByTarget(
  tx: DbExecutor,
  tenantId: string,
): Promise<Map<string, DrillRow[]>> {
  const rows = await tx
    .select()
    .from(storageDrills)
    .where(eq(storageDrills.tenantId, tenantId))
    .orderBy(desc(storageDrills.createdAt))
    .limit(5000);
  const byTarget = new Map<string, DrillRow[]>();
  for (const row of rows) {
    byTarget.set(row.targetId, [...(byTarget.get(row.targetId) ?? []), row]);
  }
  return byTarget;
}

/** The drill rows of one target, newest first. */
export async function drillRowsOf(tx: DbExecutor, targetId: string): Promise<DrillRow[]> {
  return tx
    .select()
    .from(storageDrills)
    .where(eq(storageDrills.targetId, targetId))
    .orderBy(desc(storageDrills.createdAt))
    .limit(600);
}

/**
 * Ask for a drill now ("Drill now"): one queued row per target and drill, run by the worker at its
 * next pass. Returns false when one waits already.
 */
export async function queueDrill(
  tx: DbExecutor,
  tenantId: string,
  targetId: string,
  kind: DrillKind,
  requestedBy: string,
): Promise<boolean> {
  const [waiting] = await tx
    .select({ id: storageDrills.id })
    .from(storageDrills)
    .where(
      and(
        eq(storageDrills.targetId, targetId),
        eq(storageDrills.kind, kind),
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
    kind,
    trigger: "manual",
    status: "queued",
    requestedBy,
  });
  return true;
}
