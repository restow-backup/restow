import { randomBytes } from "node:crypto";
import type { ObjectRetention } from "./backend.js";
import { NODE_DRILL_PREFIX } from "./node.js";

/**
 * The emergency drill "delete attempt" of a storage node (docs/STORAGE-NODE.md, section 13):
 * Restow writes a small drill object with a lock of two days, then tries with its own access what
 * a taken-over server would try: delete it, overwrite it, shorten its lock. The node must refuse
 * all three, and the object must be as it was. The drill writes only under
 * `restow-drills/<tenant>/delete-attempt/`, never touches backup data, and removes drill objects
 * whose lock has ended at its next run.
 */

export const DELETE_ATTEMPT_DRILL = "delete_attempt";
/** Read a sample from the primary alone, without the database: as if the server were lost. */
export const SERVER_LOST_DRILL = "server_lost";
/** The same from a copy, as if the primary could not be reached. */
export const COPY_INSTEAD_DRILL = "copy_instead";
/** Restore a whole protected object into a scratch folder, check and delete it: the restore time. */
export const WHOLE_OBJECT_DRILL = "whole_object";
export const DRILL_KINDS = [
  DELETE_ATTEMPT_DRILL,
  SERVER_LOST_DRILL,
  COPY_INSTEAD_DRILL,
  WHOLE_OBJECT_DRILL,
] as const;
export type DrillKind = (typeof DRILL_KINDS)[number];
/** How long a drill object stays locked; it is removed at the first run after that. */
export const DRILL_LOCK_MS = 2 * 24 * 60 * 60 * 1000;

export type DrillStepName =
  | "write"
  | "locked"
  | "delete"
  | "overwrite"
  | "shorten"
  | "unchanged"
  | "keys"
  | "restore_point"
  | "index"
  | "objects"
  | "space"
  | "restore"
  | "cleanup";
/** `skipped`: nothing to drill on (a target without a restore point of the tenant). */
export type DrillOutcome = "passed" | "failed" | "error" | "skipped";

export interface DrillStep {
  readonly step: DrillStepName;
  /** "ok": as it must be; "failed": the node gave in or changed the object; "error": no answer. */
  readonly result: "ok" | "failed" | "error";
  /** What the node answered, e.g. "409 locked", for the report. */
  readonly answer: string;
}

export interface DrillResult {
  readonly outcome: DrillOutcome;
  readonly key: string;
  readonly steps: readonly DrillStep[];
  readonly durationMs: number;
  /** Drill objects of earlier runs whose lock had ended, removed now. */
  readonly removed: number;
  readonly error?: string;
  /** What a reading drill reconstructed and hash-checked. */
  readonly bytes?: number;
}

/** What the drill needs of a node; NodeStorageBackend is one. */
export interface DrillNode {
  put(key: string, data: Buffer, options?: { retainUntil?: Date }): Promise<void>;
  get(key: string): Promise<Buffer>;
  list(prefix: string): Promise<string[]>;
  retention(key: string): Promise<ObjectRetention | null>;
  drillAttempt(
    action: "delete" | "overwrite" | "shorten",
    key: string,
    value: Buffer | Date,
  ): Promise<{ status: number; code: string }>;
}

/** Where a tenant's delete attempts keep their objects. */
export function deleteAttemptPrefix(tenantId: string): string {
  return `${NODE_DRILL_PREFIX}${tenantId}/delete-attempt/`;
}

function stamp(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
}

function messageOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 300);
}

/** Remove the drill objects whose lock has ended; what still holds is left alone. */
async function removeEnded(node: DrillNode, prefix: string, now: Date): Promise<number> {
  let removed = 0;
  let keys: string[];
  try {
    keys = await node.list(prefix);
  } catch {
    return 0;
  }
  for (const key of keys) {
    try {
      const retention = await node.retention(key);
      if (retention?.retainUntil && retention.retainUntil.getTime() > now.getTime()) {
        continue;
      }
      const answer = await node.drillAttempt("delete", key, Buffer.alloc(0));
      if ((answer.status >= 200 && answer.status < 300) || answer.status === 404) {
        removed++;
      }
    } catch {
      // Left for the next run.
    }
  }
  return removed;
}

/**
 * Run the delete attempt on a node. Never throws: a node that cannot be reached or answers
 * something else ends as "error", a node that gives in as "failed".
 */
export async function runDeleteAttemptDrill(
  node: DrillNode,
  tenantId: string,
  options: { now?: () => Date } = {},
): Promise<DrillResult> {
  const now = options.now ?? (() => new Date());
  const started = now();
  const prefix = deleteAttemptPrefix(tenantId);
  const removed = await removeEnded(node, prefix, started);
  const key = `${prefix}${stamp(started)}-${randomBytes(4).toString("hex")}`;
  const payload = Buffer.from(
    `Restow emergency drill: delete attempt, ${started.toISOString()}. This object is locked on purpose; it is removed after its lock.\n`,
    "utf8",
  );
  const lockedUntil = new Date(started.getTime() + DRILL_LOCK_MS);
  const steps: DrillStep[] = [];
  const done = (outcome: DrillOutcome, error?: string): DrillResult => ({
    outcome,
    key,
    steps,
    durationMs: Math.max(0, now().getTime() - started.getTime()),
    removed,
    ...(error ? { error } : {}),
  });

  try {
    await node.put(key, payload, { retainUntil: lockedUntil });
    steps.push({ step: "write", result: "ok", answer: "written" });
  } catch (error) {
    steps.push({ step: "write", result: "error", answer: messageOf(error) });
    return done("error", `the drill object could not be written: ${messageOf(error)}`);
  }

  const holds = async (): Promise<boolean> => {
    const retention = await node.retention(key);
    // The node keeps whole seconds.
    return (retention?.retainUntil?.getTime() ?? 0) >= lockedUntil.getTime() - 1000;
  };
  try {
    const locked = await holds();
    steps.push({
      step: "locked",
      result: locked ? "ok" : "failed",
      answer: locked ? `locked until ${lockedUntil.toISOString()}` : "not locked",
    });
  } catch (error) {
    steps.push({ step: "locked", result: "error", answer: messageOf(error) });
  }

  const attempts: [DrillStepName, "delete" | "overwrite" | "shorten", Buffer | Date][] = [
    ["delete", "delete", Buffer.alloc(0)],
    ["overwrite", "overwrite", Buffer.concat([payload, Buffer.from("changed\n")])],
    ["shorten", "shorten", new Date(started.getTime() + 60 * 60 * 1000)],
  ];
  for (const [step, action, value] of attempts) {
    try {
      const answer = await node.drillAttempt(action, key, value);
      const said = `${answer.status}${answer.code ? ` ${answer.code}` : ""}`;
      const refused = answer.status === 409;
      const gaveIn = (answer.status >= 200 && answer.status < 300) || answer.status === 404;
      steps.push({ step, result: refused ? "ok" : gaveIn ? "failed" : "error", answer: said });
    } catch (error) {
      steps.push({ step, result: "error", answer: messageOf(error) });
    }
  }

  try {
    const stored = await node.get(key).catch(() => null);
    const same = stored?.equals(payload) ?? false;
    const locked = await holds();
    steps.push({
      step: "unchanged",
      result: same && locked ? "ok" : "failed",
      answer: !stored ? "gone" : !same ? "changed" : locked ? "unchanged" : "lock shortened",
    });
  } catch (error) {
    steps.push({ step: "unchanged", result: "error", answer: messageOf(error) });
  }

  if (steps.some((s) => s.result === "failed")) {
    return done("failed");
  }
  if (steps.some((s) => s.result === "error")) {
    return done("error", steps.find((s) => s.result === "error")?.answer);
  }
  return done("passed");
}
