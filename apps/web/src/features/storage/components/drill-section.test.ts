import { describe, expect, it } from "vitest";
import type { DrillKind, DrillStateDto } from "../types";
import { drillLines } from "./drill-section";

const NOW = new Date("2026-12-30T10:00:00Z");

function drill(
  over: Partial<DrillStateDto> = {},
  last: Partial<NonNullable<DrillStateDto["last"]>> = {},
): DrillStateDto {
  return {
    last: {
      status: "passed",
      trigger: "schedule",
      startedAt: "2026-12-29T10:00:00Z",
      durationMs: 1400,
      bytes: 4096,
      steps: [
        { step: "keys", result: "ok", answer: "opened" },
        { step: "objects", result: "ok", answer: "3 of 3" },
      ],
      errorMessage: null,
      ...last,
    },
    lastPassedAt: "2026-12-29T10:00:00Z",
    queued: false,
    ...over,
  };
}

const keys = (kind: DrillKind, d: DrillStateDto) =>
  drillLines(kind, d, "en", (step) => `<${step}>`, NOW).map((line) => `${line.key}:${line.tone}`);

describe("the lines of an emergency drill", () => {
  it("says when the drill passed, in green only then, with what it read", () => {
    expect(keys("server_lost", drill())).toEqual(["drill.server_lost.passed:ok"]);
    const values = drillLines("server_lost", drill(), "en", undefined, NOW)[0]?.values;
    expect(values?.seconds).toBe(1);
    expect(values?.size).toBe("4 kB");
    expect(keys("delete_attempt", drill({ last: null, lastPassedAt: null }))).toEqual([
      "drill.delete_attempt.never:neutral",
    ]);
    expect(keys("copy_instead", drill({ last: null, lastPassedAt: null, queued: true }))).toEqual([
      "drill.firstQueued:neutral",
    ]);
  });

  it("names the step that failed, and when the drill last passed", () => {
    const failed = drill(
      {},
      {
        status: "failed",
        steps: [{ step: "keys", result: "failed", answer: "no key could be unwrapped" }],
      },
    );
    expect(keys("copy_instead", failed)).toEqual([
      "drill.copy_instead.failed:destructive",
      "drill.lastPassed:neutral",
    ]);
    expect(drillLines("copy_instead", failed, "en", (s) => `<${s}>`, NOW)[0]?.values?.steps).toBe(
      "<keys>",
    );
    expect(keys("server_lost", drill({ lastPassedAt: null }, { status: "skipped" }))).toEqual([
      "drill.server_lost.skipped:neutral",
    ]);
    expect(
      keys("delete_attempt", drill({ lastPassedAt: null }, { status: "error", errorMessage: "x" })),
    ).toEqual(["drill.delete_attempt.error:warning"]);
  });

  it("says when a drill waits, and when it is late for its kind", () => {
    expect(keys("server_lost", drill({ queued: true }))).toEqual([
      "drill.server_lost.passed:ok",
      "drill.queued:neutral",
    ]);
    const tenDaysAgo = drill({}, { startedAt: "2026-12-20T10:00:00Z" });
    expect(keys("delete_attempt", tenDaysAgo)).toEqual([
      "drill.delete_attempt.passed:ok",
      "drill.late:warning",
    ]);
    expect(keys("server_lost", tenDaysAgo)).toEqual(["drill.server_lost.passed:ok"]);
  });

  it("guided: shows the run going on, else the last run and when it is due [NODE-021]", () => {
    const running = drill({
      running: {
        startedAt: "2026-12-30T09:00:00Z",
        requestedBy: "admin@example.com",
        steps: [{ step: "paused", result: "ok", answer: "", at: "2026-12-31T10:00:00Z" }],
        pauseEnds: "2026-12-31T10:00:00Z",
      },
      guided: true,
    });
    expect(keys("silence", running)).toEqual([
      "drill.running:neutral",
      "drill.silence.pausedUntil:neutral",
    ]);
    // Never passed: a hint with the button.
    expect(keys("new_instance", drill({ last: null, lastPassedAt: null, guided: true }))).toEqual([
      "drill.new_instance.never:neutral",
      "drill.guidedNever:warning",
    ]);
    // Passed seven months ago: due again.
    const old = "2026-05-20T10:00:00Z";
    expect(
      keys("disk_failure", drill({ lastPassedAt: old, guided: true }, { startedAt: old })),
    ).toEqual(["drill.disk_failure.passed:ok", "drill.guidedDue:warning"]);
    expect(keys("disk_failure", drill({ guided: true }, { status: "cancelled" }))).toEqual([
      "drill.cancelled:neutral",
      "drill.lastPassed:neutral",
    ]);
    expect(
      keys(
        "silence",
        drill(
          { guided: true, lastPassedAt: null },
          {
            status: "failed",
            steps: [{ step: "node_mail", result: "failed", answer: "no mail" }],
          },
        ),
      ),
    ).toEqual(["drill.silence.failed:destructive", "drill.guidedNever:warning"]);
  });
});
