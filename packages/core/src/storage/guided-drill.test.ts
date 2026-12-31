import { describe, expect, it } from "vitest";
import {
  advanceGuidedDrill,
  DISK_FAILURE_DRILL,
  GUIDED_DRILL_LIMIT_MS,
  type GuidedSample,
  type GuidedStep,
  guidedDrillBlocked,
  NEW_INSTANCE_DRILL,
  SILENCE_DRILL,
  silenceMs,
  startGuidedSteps,
} from "./guided-drill.js";
import type { NodeStatus } from "./node.js";

const START = new Date("2027-01-10T08:00:00Z");
const at = (hours: number) => new Date(START.getTime() + hours * 3600_000);

function status(extra: Partial<NodeStatus> = {}): NodeStatus {
  return {
    protocol: 1,
    version: "0.7.0",
    delivery: "iso",
    fingerprint: "f",
    startedAt: "2027-01-01T00:00:00Z",
    time: START.toISOString(),
    minLockSeconds: 0,
    clock: { trusted: "", system: "", pendingSeconds: 0, behindSeconds: 0 },
    interface: { calls: {}, refusedLocked: 0, refusedCertificates: 0, bytesIn: 0, bytesOut: 0 },
    paired: { server: 1, reader: 1 },
    mail: { configured: true, recipients: 1, sent: 0, failed: 0 },
    ...extra,
  };
}

function sample(hours: number, value: NodeStatus, findings: string[] = []): GuidedSample {
  return { sampledAt: at(hours), ok: true, status: value, findings };
}

function confirm(steps: GuidedStep[], ...names: string[]): GuidedStep[] {
  return steps.map((step) =>
    names.includes(step.step) ? { ...step, result: "ok", answer: "done", by: "admin" } : step,
  );
}

describe("guided drills [NODE-021]", () => {
  it("names why a drill cannot run on a target", () => {
    const node = { kind: "node", role: "copy" };
    expect(guidedDrillBlocked(SILENCE_DRILL, { kind: "s3", role: "copy" }, status())).toBe(
      "not_a_node",
    );
    expect(guidedDrillBlocked(SILENCE_DRILL, { kind: "node", role: "primary" }, status())).toBe(
      "not_a_copy",
    );
    expect(guidedDrillBlocked(SILENCE_DRILL, node, null)).toBe("no_status");
    expect(
      guidedDrillBlocked(NEW_INSTANCE_DRILL, node, status({ paired: { server: 1, reader: 0 } })),
    ).toBe("no_emergency_access");
    expect(guidedDrillBlocked(DISK_FAILURE_DRILL, node, status({ delivery: "image" }))).toBe(
      "not_an_appliance",
    );
    expect(guidedDrillBlocked(SILENCE_DRILL, node, status({ mail: undefined }))).toBe("no_mail");
    expect(guidedDrillBlocked(SILENCE_DRILL, node, status())).toBeNull();
  });

  it("new instance: sees the reader's read, the person confirms the rest", () => {
    let steps = startGuidedSteps(NEW_INSTANCE_DRILL);
    const before = status({
      interface: { ...status().interface, lastReaderContact: at(-48).toISOString() },
    });
    let result = advanceGuidedDrill({
      kind: NEW_INSTANCE_DRILL,
      startedAt: START,
      now: at(1),
      steps,
      samples: [sample(0.5, before)],
    });
    expect(result.outcome).toBe("running");
    expect(result.steps.find((step) => step.step === "reader_read")?.result).toBe("open");

    const read = status({
      interface: { ...status().interface, lastReaderContact: at(1).toISOString() },
    });
    steps = confirm(result.steps, "prepared", "restore_points", "sample", "cleaned_up");
    result = advanceGuidedDrill({
      kind: NEW_INSTANCE_DRILL,
      startedAt: START,
      now: at(2),
      steps,
      samples: [sample(0.5, before), sample(1.2, read)],
    });
    expect(result.outcome).toBe("passed");
    expect(result.steps.find((step) => step.step === "reader_read")).toMatchObject({
      result: "ok",
      at: at(1).toISOString(),
    });
  });

  it("a step the person says did not work fails the drill", () => {
    const steps = startGuidedSteps(NEW_INSTANCE_DRILL).map((step) =>
      step.step === "sample"
        ? { ...step, result: "failed" as const, answer: "hash mismatch" }
        : step,
    );
    expect(
      advanceGuidedDrill({
        kind: NEW_INSTANCE_DRILL,
        startedAt: START,
        now: at(1),
        steps,
        samples: [],
      }).outcome,
    ).toBe("failed");
  });

  it("disk failure: degraded, mailed, whole again and scrubbed, in this order", () => {
    const pool = (state: string, lastScrub?: string) => ({ pool: { state }, lastScrub });
    const mailed = {
      configured: true,
      recipients: 1,
      sent: 1,
      failed: 0,
      lastSentByEvent: { pool_degraded: at(1.1).toISOString() },
    };
    const samples = [
      // A scrub of the week before does not count.
      sample(0.2, status({ appliance: pool("ok", at(-100).toISOString()) })),
      sample(1, status({ appliance: pool("degraded"), mail: mailed }), ["pool_degraded"]),
      sample(3, status({ appliance: pool("ok", at(-100).toISOString()), mail: mailed })),
    ];
    let steps = startGuidedSteps(DISK_FAILURE_DRILL);
    let result = advanceGuidedDrill({
      kind: DISK_FAILURE_DRILL,
      startedAt: START,
      now: at(4),
      steps,
      samples,
    });
    expect(result.steps.map((step) => [step.step, step.result])).toEqual([
      ["degraded", "ok"],
      ["node_mail", "ok"],
      ["mail_received", "open"],
      ["rebuilt", "ok"],
      ["scrubbed", "open"],
    ]);
    steps = confirm(result.steps, "mail_received");
    result = advanceGuidedDrill({
      kind: DISK_FAILURE_DRILL,
      startedAt: START,
      now: at(9),
      steps,
      samples: [
        ...samples,
        sample(8, status({ appliance: pool("ok", at(7).toISOString()), mail: mailed })),
      ],
    });
    expect(result.outcome).toBe("passed");
  });

  it("a drill not finished in 14 days ends as an error", () => {
    const steps = startGuidedSteps(DISK_FAILURE_DRILL);
    const result = advanceGuidedDrill({
      kind: DISK_FAILURE_DRILL,
      startedAt: START,
      now: new Date(START.getTime() + GUIDED_DRILL_LIMIT_MS + 1),
      steps,
      samples: [],
    });
    expect(result.outcome).toBe("error");
    expect(result.error).toContain("degraded");
  });

  describe("silence", () => {
    const pauseEnds = new Date(START.getTime() + silenceMs(status()));
    const steps = confirm(startGuidedSteps(SILENCE_DRILL, pauseEnds), "mail_received");
    const after = (hours: number, mail: NodeStatus["mail"], lastServerContact: string) =>
      sample(hours, status({ mail, interface: { ...status().interface, lastServerContact } }));

    it("lasts the node's threshold plus an hour", () => {
      expect(silenceMs(status())).toBe(25 * 3600_000);
      expect(
        silenceMs(
          status({
            mail: { configured: true, recipients: 1, sent: 0, failed: 0, silenceHours: 6 },
          }),
        ),
      ).toBe(7 * 3600_000);
      expect(steps[0]).toMatchObject({ step: "paused", result: "ok", at: pauseEnds.toISOString() });
    });

    it("sees nothing before the pause ends, then the node's mail", () => {
      const mail = {
        configured: true,
        recipients: 1,
        sent: 3,
        failed: 0,
        lastSentByEvent: { silence_contact: at(24.1).toISOString() },
      };
      const running = advanceGuidedDrill({
        kind: SILENCE_DRILL,
        startedAt: START,
        now: at(10),
        steps,
        samples: [],
      });
      expect(running.outcome).toBe("running");
      const done = advanceGuidedDrill({
        kind: SILENCE_DRILL,
        startedAt: START,
        now: at(26),
        steps,
        samples: [after(25.2, mail, at(-0.1).toISOString())],
      });
      expect(done.outcome).toBe("passed");
    });

    it("fails when the node stayed quiet although Restow did", () => {
      const result = advanceGuidedDrill({
        kind: SILENCE_DRILL,
        startedAt: START,
        now: at(26),
        steps,
        samples: [
          after(
            25.2,
            { configured: true, recipients: 1, sent: 0, failed: 0 },
            at(-0.1).toISOString(),
          ),
        ],
      });
      expect(result.outcome).toBe("failed");
    });

    it("proves nothing when Restow itself spoke during the pause", () => {
      const result = advanceGuidedDrill({
        kind: SILENCE_DRILL,
        startedAt: START,
        now: at(26),
        steps,
        samples: [
          after(25.2, { configured: true, recipients: 1, sent: 0, failed: 0 }, at(3).toISOString()),
        ],
      });
      expect(result.outcome).toBe("error");
      expect(result.error).toContain("during the pause");
    });
  });
});
