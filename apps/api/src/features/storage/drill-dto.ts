import {
  COPY_INSTEAD_DRILL,
  DELETE_ATTEMPT_DRILL,
  DISK_FAILURE_DRILL,
  type DrillKind,
  type GuidedDrillKind,
  type GuidedStep,
  isConfirmStep,
  isGuidedDrill,
  NEW_INSTANCE_DRILL,
  SERVER_LOST_DRILL,
  SILENCE_DRILL,
  startGuidedSteps,
  WHOLE_OBJECT_DRILL,
} from "@restow/core";
import { storageDrills, storageTargets } from "@restow/db";
import { and, desc, eq } from "drizzle-orm";
import type { DbExecutor } from "../../lib/tenant-context.js";

/**
 * The emergency drills of a storage target as the repository card shows them (docs/STORAGE-NODE.md
 * 13, apps/worker storage-drills.ts): for each drill that applies to the target, its last run with
 * what the target answered, the last run that passed, and whether an admin's request waits.
 */
export interface DrillStateDto {
  last: {
    /** `cancelled`: a guided drill an admin stopped. */
    status: "passed" | "failed" | "error" | "skipped" | "cancelled";
    trigger: string;
    startedAt: string | null;
    durationMs: number | null;
    bytes: number | null;
    steps: { step: string; result: string; answer: string; at?: string; by?: string }[];
    errorMessage: string | null;
  } | null;
  lastPassedAt: string | null;
  queued: boolean;
  /** A guided drill (packages/core guided-drill.ts): run by a person, step by step. */
  guided?: boolean;
  /** The guided run going on now, with its steps; for a silence, when the pause ends. */
  running?: {
    startedAt: string;
    requestedBy: string | null;
    steps: GuidedStep[];
    pauseEnds: string | null;
  } | null;
}

export type AnyDrillKind = DrillKind | GuidedDrillKind;
export type StorageDrillsDto = Partial<Record<AnyDrillKind, DrillStateDto>>;

type DrillRow = typeof storageDrills.$inferSelect;
type TargetShape = { kind: string; role: string };

/**
 * The drills that apply to a target: the delete attempt on a node, a reading drill on any; the
 * guided ones on a node, "disk failure" only on the appliance (when its delivery is known) and
 * "silence" only on a copy.
 */
export function drillsOf(target: TargetShape, delivery?: string | null): AnyDrillKind[] {
  if (target.kind === "installation_default") {
    return [];
  }
  const kinds: AnyDrillKind[] = [];
  const node = target.kind === "node" && (target.role === "primary" || target.role === "copy");
  if (node) {
    kinds.push(DELETE_ATTEMPT_DRILL);
  }
  if (target.role === "primary") {
    kinds.push(SERVER_LOST_DRILL, WHOLE_OBJECT_DRILL);
  } else if (target.role === "copy") {
    kinds.push(COPY_INSTEAD_DRILL);
  }
  if (node) {
    kinds.push(NEW_INSTANCE_DRILL);
    if (!delivery || delivery === "iso") {
      kinds.push(DISK_FAILURE_DRILL);
    }
    if (target.role === "copy") {
      kinds.push(SILENCE_DRILL);
    }
  }
  return kinds;
}

/** The state of one drill from its rows, newest first. */
export function toDrillStateDto(rows: readonly DrillRow[], guided = false): DrillStateDto {
  const finished = rows.filter((row) => row.status !== "queued" && row.status !== "running");
  const run = rows.find((row) => row.status === "running") ?? null;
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
    ...(guided
      ? {
          guided: true,
          running: run?.startedAt
            ? {
                startedAt: run.startedAt.toISOString(),
                requestedBy: run.requestedBy,
                steps: (run.steps ?? []) as GuidedStep[],
                pauseEnds:
                  ((run.steps ?? []) as GuidedStep[]).find((step) => step.step === "paused")?.at ??
                  null,
              }
            : null,
        }
      : {}),
  };
}

/** The drills of a target from its rows (newest first), for the kinds that apply to it. */
export function toStorageDrillsDto(
  target: TargetShape,
  rows: readonly DrillRow[],
  delivery?: string | null,
): StorageDrillsDto {
  const dto: StorageDrillsDto = {};
  for (const kind of drillsOf(target, delivery)) {
    dto[kind] = toDrillStateDto(
      rows.filter((row) => row.kind === kind),
      isGuidedDrill(kind),
    );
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

/** The running guided run of a target, if any. */
async function runningGuided(tx: DbExecutor, targetId: string, kind: GuidedDrillKind) {
  const [row] = await tx
    .select()
    .from(storageDrills)
    .where(
      and(
        eq(storageDrills.targetId, targetId),
        eq(storageDrills.kind, kind),
        eq(storageDrills.status, "running"),
      ),
    )
    .limit(1);
  return row ?? null;
}

/**
 * Start a guided drill: a running row with every step open. For a silence the copy is paused
 * (`storage_targets.paused_until`) until `pauseEnds`. Returns false when one is running already.
 */
export async function startGuidedDrill(
  tx: DbExecutor,
  input: {
    tenantId: string;
    targetId: string;
    kind: GuidedDrillKind;
    requestedBy: string;
    now: Date;
    pauseEnds?: Date;
  },
): Promise<boolean> {
  if (await runningGuided(tx, input.targetId, input.kind)) {
    return false;
  }
  await tx.insert(storageDrills).values({
    tenantId: input.tenantId,
    targetId: input.targetId,
    kind: input.kind,
    trigger: "manual",
    status: "running",
    requestedBy: input.requestedBy,
    startedAt: input.now,
    steps: startGuidedSteps(input.kind, input.pauseEnds).map((step) => ({ ...step })),
  });
  if (input.pauseEnds) {
    await tx
      .update(storageTargets)
      .set({ pausedUntil: input.pauseEnds })
      .where(eq(storageTargets.id, input.targetId));
  }
  return true;
}

/**
 * The person's answer to a step of a running guided drill: done, or did not work (with a note).
 * Null when no run is going on or the step is not one the person confirms.
 */
export async function confirmGuidedStep(
  tx: DbExecutor,
  input: {
    targetId: string;
    kind: GuidedDrillKind;
    step: string;
    result: "ok" | "failed";
    note: string;
    by: string;
    now: Date;
  },
): Promise<GuidedStep | null> {
  const run = await runningGuided(tx, input.targetId, input.kind);
  if (!run || !isConfirmStep(input.kind, input.step)) {
    return null;
  }
  const answered: GuidedStep = {
    step: input.step,
    result: input.result,
    answer: input.note,
    at: input.now.toISOString(),
    by: input.by,
  };
  const steps = ((run.steps ?? []) as GuidedStep[]).map((step) =>
    step.step === input.step ? answered : step,
  );
  await tx
    .update(storageDrills)
    .set({ steps: steps.map((step) => ({ ...step })) })
    .where(eq(storageDrills.id, run.id));
  return answered;
}

/** Stop a running guided drill; a silence ends at once. False when none is running. */
export async function cancelGuidedDrill(
  tx: DbExecutor,
  input: { targetId: string; kind: GuidedDrillKind; by: string; now: Date },
): Promise<boolean> {
  const run = await runningGuided(tx, input.targetId, input.kind);
  if (!run) {
    return false;
  }
  await tx
    .update(storageDrills)
    .set({
      status: "cancelled",
      finishedAt: input.now,
      durationMs: run.startedAt ? input.now.getTime() - run.startedAt.getTime() : null,
      errorMessage: `cancelled by ${input.by}`,
    })
    .where(eq(storageDrills.id, run.id));
  if (input.kind === SILENCE_DRILL) {
    await tx
      .update(storageTargets)
      .set({ pausedUntil: null })
      .where(eq(storageTargets.id, input.targetId));
  }
  return true;
}
