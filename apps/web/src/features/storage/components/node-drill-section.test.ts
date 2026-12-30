import { describe, expect, it } from "vitest";
import type { NodeDrillDto } from "../types";
import { nodeDrillLines } from "./node-drill-section";

const NOW = new Date("2026-12-30T10:00:00Z");
const steps = (failed: string | null) =>
  ["write", "locked", "delete", "overwrite", "shorten", "unchanged"].map((step) => ({
    step,
    result: step === failed ? "failed" : "ok",
    answer: step === failed ? "204" : "409 locked",
  }));

function drill(
  over: Partial<NodeDrillDto> = {},
  last: Partial<NonNullable<NodeDrillDto["last"]>> = {},
): NodeDrillDto {
  return {
    last: {
      status: "passed",
      trigger: "schedule",
      startedAt: "2026-12-29T10:00:00Z",
      durationMs: 1400,
      steps: steps(null),
      errorMessage: null,
      ...last,
    },
    lastPassedAt: "2026-12-29T10:00:00Z",
    queued: false,
    ...over,
  };
}

const keys = (d: NodeDrillDto) =>
  nodeDrillLines(d, "en", (step) => `<${step}>`, NOW).map((line) => `${line.key}:${line.tone}`);

describe("the lines of a storage node's emergency drill", () => {
  it("says when the node refused everything, in green only then", () => {
    expect(keys(drill())).toEqual(["node.drill.passed:ok"]);
    expect(nodeDrillLines(drill(), "en", undefined, NOW)[0]?.values?.seconds).toBe(1);
    expect(keys(drill({ last: null, lastPassedAt: null }))).toEqual(["node.drill.never:neutral"]);
    expect(keys(drill({ last: null, lastPassedAt: null, queued: true }))).toEqual([
      "node.drill.firstQueued:neutral",
    ]);
  });

  it("names what the node gave in to, and when it last passed", () => {
    const failed = drill({}, { status: "failed", steps: steps("delete") });
    expect(keys(failed)).toEqual([
      "node.drill.failed:destructive",
      "node.drill.lastPassed:neutral",
    ]);
    expect(nodeDrillLines(failed, "en", (step) => `<${step}>`, NOW)[0]?.values?.steps).toBe(
      "<delete>",
    );
    expect(
      keys(drill({ lastPassedAt: null }, { status: "error", errorMessage: "no answer" })),
    ).toEqual(["node.drill.error:warning"]);
  });

  it("says when a drill waits or is late", () => {
    expect(keys(drill({ queued: true }))).toEqual([
      "node.drill.passed:ok",
      "node.drill.queued:neutral",
    ]);
    expect(keys(drill({}, { startedAt: "2026-12-20T10:00:00Z" }))).toEqual([
      "node.drill.passed:ok",
      "node.drill.late:warning",
    ]);
  });
});
