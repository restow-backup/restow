import type { NodeStatus } from "./node.js";

/**
 * The guided emergency drills of a storage node (docs/STORAGE-NODE.md, section 13): drills that
 * need a person, at the node's console or in a drill environment. Restow lists the steps, checks
 * the ones it can see in the node's signed status by itself, and records the ones only the person
 * can confirm. Every six months; a run that is not finished in {@link GUIDED_DRILL_LIMIT_MS} ends
 * as an error.
 *
 *   - `new_instance`: a drill environment reads the node with the emergency access alone
 *     (`restow-restore` with the access code and the master key), finds tenants and restore
 *     points and restores a sample. Restow sees the reader's read in the node's status.
 *   - `disk_failure` (appliance): a disk is taken out of the pool at the console. Restow sees the
 *     pool degraded, the node's own mail about it, the pool whole again and a scrub after that.
 *   - `silence` (a node that is a copy): Restow does not contact the node for its threshold of
 *     "Funkstille" plus an hour. Afterwards the node's status shows that it mailed the silence.
 */

export const NEW_INSTANCE_DRILL = "new_instance";
export const DISK_FAILURE_DRILL = "disk_failure";
export const SILENCE_DRILL = "silence";
export const GUIDED_DRILL_KINDS = [NEW_INSTANCE_DRILL, DISK_FAILURE_DRILL, SILENCE_DRILL] as const;
export type GuidedDrillKind = (typeof GUIDED_DRILL_KINDS)[number];

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** How often each guided drill is due. */
export const GUIDED_DRILL_EVERY_MS = 182 * DAY_MS;
/** A guided drill not finished in this time ends as an error. */
export const GUIDED_DRILL_LIMIT_MS = 14 * DAY_MS;
/** The silence lasts the node's threshold plus this. */
export const SILENCE_MARGIN_MS = HOUR_MS;
/** The node's threshold when its status does not say (agent/internal/store/mail.go). */
export const DEFAULT_SILENCE_HOURS = 24;
/**
 * A contact of Restow's later than this after the start (a run that was already going) can push
 * the node's mail past the end of the pause: then a missing mail proves nothing.
 */
const LATE_CONTACT_MS = 30 * 60 * 1000;

export type GuidedStepName =
  | "prepared"
  | "reader_read"
  | "restore_points"
  | "sample"
  | "cleaned_up"
  | "degraded"
  | "node_mail"
  | "mail_received"
  | "rebuilt"
  | "scrubbed"
  | "paused"
  | "resumed";

/** `auto`: Restow sees it in the node's status; `confirm`: the person confirms it. */
export type GuidedCheck = "auto" | "confirm";

export const GUIDED_STEPS: Readonly<
  Record<GuidedDrillKind, readonly { readonly step: GuidedStepName; readonly check: GuidedCheck }[]>
> = {
  [NEW_INSTANCE_DRILL]: [
    { step: "prepared", check: "confirm" },
    { step: "reader_read", check: "auto" },
    { step: "restore_points", check: "confirm" },
    { step: "sample", check: "confirm" },
    { step: "cleaned_up", check: "confirm" },
  ],
  [DISK_FAILURE_DRILL]: [
    { step: "degraded", check: "auto" },
    { step: "node_mail", check: "auto" },
    { step: "mail_received", check: "confirm" },
    { step: "rebuilt", check: "auto" },
    { step: "scrubbed", check: "auto" },
  ],
  [SILENCE_DRILL]: [
    { step: "paused", check: "auto" },
    { step: "node_mail", check: "auto" },
    { step: "mail_received", check: "confirm" },
    { step: "resumed", check: "auto" },
  ],
};

export interface GuidedStep {
  readonly step: GuidedStepName;
  /** `open` until seen or confirmed. */
  readonly result: "open" | "ok" | "failed" | "error";
  /** What was seen, or the person's note. */
  readonly answer: string;
  /** When it was seen or confirmed; for `paused`, when the pause ends. */
  readonly at?: string;
  /** Who confirmed it. */
  readonly by?: string;
}

export type GuidedOutcome = "running" | "passed" | "failed" | "error";

export function isGuidedDrill(kind: string): kind is GuidedDrillKind {
  return (GUIDED_DRILL_KINDS as readonly string[]).includes(kind);
}

export function isConfirmStep(kind: GuidedDrillKind, step: string): step is GuidedStepName {
  return GUIDED_STEPS[kind].some((entry) => entry.step === step && entry.check === "confirm");
}

/** How long the silence of a node lasts: its threshold plus the margin. */
export function silenceMs(status: NodeStatus | null): number {
  const hours = status?.mail?.silenceHours;
  return (hours && hours > 0 ? hours : DEFAULT_SILENCE_HOURS) * HOUR_MS + SILENCE_MARGIN_MS;
}

/**
 * Whether a guided drill can run on a target, from its kind, role and the node's last status;
 * null when it can, else why not.
 */
export function guidedDrillBlocked(
  kind: GuidedDrillKind,
  target: { readonly kind: string; readonly role: string },
  status: NodeStatus | null,
):
  | null
  | "not_a_node"
  | "not_a_copy"
  | "no_status"
  | "no_emergency_access"
  | "not_an_appliance"
  | "no_mail" {
  if (target.kind !== "node" || (target.role !== "primary" && target.role !== "copy")) {
    return "not_a_node";
  }
  if (kind === SILENCE_DRILL && target.role !== "copy") {
    return "not_a_copy";
  }
  if (!status) {
    return "no_status";
  }
  if (kind === NEW_INSTANCE_DRILL && !((status.paired.reader ?? 0) > 0)) {
    return "no_emergency_access";
  }
  if (kind === DISK_FAILURE_DRILL && status.delivery !== "iso") {
    return "not_an_appliance";
  }
  if (
    (kind === DISK_FAILURE_DRILL || kind === SILENCE_DRILL) &&
    !(status.mail?.configured && status.mail.recipients > 0)
  ) {
    return "no_mail";
  }
  return null;
}

/** The steps of a new run; `paused` of a silence is seen at once, with the end of the pause. */
export function startGuidedSteps(kind: GuidedDrillKind, pauseEnds?: Date): GuidedStep[] {
  return GUIDED_STEPS[kind].map(({ step }) =>
    step === "paused" && pauseEnds
      ? {
          step,
          result: "ok",
          answer: `until ${pauseEnds.toISOString()}`,
          at: pauseEnds.toISOString(),
        }
      : { step, result: "open", answer: "" },
  );
}

/** A sample of the node as the worker keeps it (storage_node_samples). */
export interface GuidedSample {
  readonly sampledAt: Date;
  readonly ok: boolean;
  readonly status: NodeStatus | null;
  readonly findings: readonly string[];
}

function after(value: string | undefined, than: number): number | null {
  if (!value) {
    return null;
  }
  const time = Date.parse(value);
  return Number.isFinite(time) && time > than ? time : null;
}

const DEGRADED_STATES = new Set(["degraded", "missing"]);
const DEGRADED_FINDINGS = ["pool_degraded", "pool_missing"];

/** What Restow sees by itself, from the samples taken since the start (ascending). */
function seen(
  kind: GuidedDrillKind,
  startedAt: number,
  samples: readonly GuidedSample[],
  pauseEnds: number | null,
): Map<GuidedStepName, Omit<GuidedStep, "step">> {
  const found = new Map<GuidedStepName, Omit<GuidedStep, "step">>();
  const ok = (step: GuidedStepName, answer: string, at: number) => {
    if (!found.has(step)) {
      found.set(step, { result: "ok", answer, at: new Date(at).toISOString() });
    }
  };
  const answered = samples.filter(
    (sample): sample is GuidedSample & { status: NodeStatus } =>
      sample.ok && sample.status !== null && sample.sampledAt.getTime() >= startedAt,
  );
  if (kind === NEW_INSTANCE_DRILL) {
    for (const sample of answered) {
      const read = after(sample.status.interface.lastReaderContact, startedAt);
      if (read !== null) {
        ok("reader_read", "the node reports a read with the emergency access", read);
      }
    }
    return found;
  }
  if (kind === DISK_FAILURE_DRILL) {
    let degradedAt: number | null = null;
    let rebuiltAt: number | null = null;
    for (const sample of answered) {
      const at = sample.sampledAt.getTime();
      const state = sample.status.appliance?.pool.state ?? "";
      if (
        degradedAt === null &&
        (DEGRADED_STATES.has(state) ||
          DEGRADED_FINDINGS.some((code) => sample.findings.includes(code)))
      ) {
        degradedAt = at;
        ok("degraded", `pool ${state || "degraded"}`, at);
      }
      if (degradedAt !== null) {
        const sent = sample.status.mail?.lastSentByEvent ?? {};
        for (const code of DEGRADED_FINDINGS) {
          const mailed = after(sent[code], startedAt);
          if (mailed !== null) {
            ok("node_mail", `mailed ${code}`, mailed);
          }
        }
        if (rebuiltAt === null && at > degradedAt && state === "ok") {
          rebuiltAt = at;
          ok("rebuilt", "pool ok", at);
        }
      }
      // The node starts a scrub as soon as the pool is whole again (a degraded pool is never
      // scrubbed), which can be before Restow's first sample sees it whole.
      if (rebuiltAt !== null && degradedAt !== null) {
        const scrub = after(sample.status.appliance?.lastScrub, degradedAt);
        if (scrub !== null) {
          ok("scrubbed", "scrub started after the rebuild", scrub);
        }
      }
    }
    return found;
  }
  // The silence: nothing is seen before the pause ends.
  if (pauseEnds === null) {
    return found;
  }
  const first = answered.find((sample) => sample.sampledAt.getTime() >= pauseEnds);
  if (!first) {
    return found;
  }
  const at = first.sampledAt.getTime();
  ok("resumed", "the node answers again", at);
  const mail = first.status.mail;
  const mailed = after(mail?.lastSentByEvent?.silence_contact, startedAt);
  if (mailed !== null) {
    ok("node_mail", "mailed silence_contact", mailed);
    return found;
  }
  // The status answering the first contact after the pause still names the contact before it.
  const contact = Date.parse(first.status.interface.lastServerContact ?? "");
  if (Number.isFinite(contact) && contact > startedAt + LATE_CONTACT_MS) {
    found.set("node_mail", {
      result: "error",
      answer: `Restow contacted the node during the pause (${new Date(contact).toISOString()}), so it was not silent long enough`,
      at: new Date(at).toISOString(),
    });
  } else {
    found.set("node_mail", {
      result: "failed",
      answer: mail?.lastError ? `no mail: ${mail.lastError}` : "no mail about the silence",
      at: new Date(at).toISOString(),
    });
  }
  return found;
}

/**
 * The run's steps after the samples since its start, and what it comes to: `failed` when a step
 * failed (the node did not do what it must, or the person says it did not work), `error` when a
 * step could not be judged or the run took longer than {@link GUIDED_DRILL_LIMIT_MS}, `passed`
 * when every step is ok, else still `running`. Confirmed steps are kept as they are.
 */
export function advanceGuidedDrill(input: {
  readonly kind: GuidedDrillKind;
  readonly startedAt: Date;
  readonly now: Date;
  readonly steps: readonly GuidedStep[];
  readonly samples: readonly GuidedSample[];
}): { steps: GuidedStep[]; outcome: GuidedOutcome; error?: string } {
  const startedAt = input.startedAt.getTime();
  const pause = input.steps.find((step) => step.step === "paused")?.at;
  const pauseEnds = pause ? Date.parse(pause) : null;
  const found = seen(input.kind, startedAt, input.samples, pauseEnds);
  const steps = GUIDED_STEPS[input.kind].map(({ step, check }): GuidedStep => {
    const stored = input.steps.find((entry) => entry.step === step);
    if (check === "confirm" || (stored && stored.result !== "open")) {
      return stored ?? { step, result: "open", answer: "" };
    }
    const now = found.get(step);
    return now ? { step, ...now } : { step, result: "open", answer: "" };
  });
  if (steps.some((step) => step.result === "failed")) {
    return { steps, outcome: "failed" };
  }
  const broken = steps.find((step) => step.result === "error");
  if (broken) {
    return { steps, outcome: "error", error: broken.answer };
  }
  if (steps.every((step) => step.result === "ok")) {
    return { steps, outcome: "passed" };
  }
  if (input.now.getTime() - startedAt > GUIDED_DRILL_LIMIT_MS) {
    const open = steps.filter((step) => step.result === "open").map((step) => step.step);
    return { steps, outcome: "error", error: `not finished in 14 days (open: ${open.join(", ")})` };
  }
  return { steps, outcome: "running" };
}
