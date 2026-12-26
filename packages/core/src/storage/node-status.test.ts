import { describe, expect, it } from "vitest";
import type { NodeStatus } from "./node.js";
import { daysUntilFull, newFindings, nodeFindings } from "./node-status.js";

const NOW = new Date("2026-12-22T10:00:00Z");

function status(over: Partial<NodeStatus> = {}): NodeStatus {
  return {
    protocol: 1,
    version: "0.7.0",
    delivery: "image",
    fingerprint: "ab",
    startedAt: "2026-12-20T00:00:00Z",
    time: NOW.toISOString(),
    minLockSeconds: 2_592_000,
    clock: {
      trusted: NOW.toISOString(),
      system: NOW.toISOString(),
      pendingSeconds: 0,
      behindSeconds: 0,
    },
    space: { freeBytes: 500, totalBytes: 1000 },
    interface: { calls: {}, refusedLocked: 0, refusedCertificates: 2, bytesIn: 0, bytesOut: 0 },
    paired: { server: 1, reader: 0 },
    ...over,
  };
}

describe("storage node findings", () => {
  it("finds nothing on a healthy node", () => {
    expect(nodeFindings({ status: status(), error: null, now: NOW })).toEqual([]);
  });

  it("reports space at 80 and 90 percent, full soon, the clock and refused certificates", () => {
    const codes = (over: Partial<NodeStatus>, extra: object = {}) =>
      nodeFindings({ status: status(over), error: null, now: NOW, ...extra }).map(
        (f) => `${f.code}:${f.level}`,
      );
    expect(codes({ space: { freeBytes: 150, totalBytes: 1000 } })).toEqual(["space_high:warning"]);
    expect(codes({ space: { freeBytes: 50, totalBytes: 1000 } })).toEqual(["space_critical:error"]);
    expect(codes({}, { fullInDays: 9.6 })).toEqual(["full_soon:warning"]);
    expect(codes({ clock: { ...status().clock, pendingSeconds: 86_400 } })).toEqual([
      "clock_pending:warning",
    ]);
    expect(codes({ time: "2026-12-22T09:30:00Z" })).toEqual(["clock_offset:warning"]);
    expect(
      codes({}, { previous: { startedAt: "2026-12-20T00:00:00Z", refusedCertificates: 1 } }),
    ).toEqual(["certificates_refused:warning"]);
    // After a restart the counter starts again: nothing to compare.
    expect(
      codes({}, { previous: { startedAt: "2026-12-19T00:00:00Z", refusedCertificates: 1 } }),
    ).toEqual([]);
  });

  it("passes on what the appliance finds about its disks, once per code", () => {
    const appliance = nodeFindings({
      status: status({
        applianceFindings: [
          { code: "pool_degraded", level: "error", text: "A disk is missing." },
          { code: "disk_smart", level: "error", text: "Disk /dev/sda failing." },
          { code: "disk_smart", level: "error", text: "Disk /dev/sdb failing." },
          { code: "made_up", level: "error", text: "?" },
        ],
      }),
      error: null,
      now: NOW,
    });
    expect(appliance.map((f) => `${f.code}:${f.level}`)).toEqual([
      "pool_degraded:error",
      "disk_smart:error",
    ]);
  });

  it("tells an unreachable node from a status that does not verify [NODE-007]", () => {
    expect(
      nodeFindings({
        status: null,
        error: { code: "ECONNREFUSED", message: "refused" },
        now: NOW,
      })[0]?.code,
    ).toBe("unreachable");
    expect(
      nodeFindings({
        status: null,
        error: { code: "node_status_signature", message: "x" },
        now: NOW,
      })[0]?.code,
    ).toBe("status_unsigned");
  });

  it("announces a finding once per episode", () => {
    const findings = nodeFindings({
      status: status({ space: { freeBytes: 150, totalBytes: 1000 } }),
      error: null,
      now: NOW,
    });
    expect(newFindings(findings, null)).toHaveLength(1);
    expect(newFindings(findings, ["space_high"])).toHaveLength(0);
  });

  it("forecasts the day the node is full from its growth", () => {
    const day = 86_400_000;
    const samples = [0, 1, 2, 3].map((i) => ({
      at: new Date(NOW.getTime() + i * day),
      usedBytes: 100 + i * 10,
    }));
    expect(daysUntilFull(samples, 1000)).toBeCloseTo(87, 0);
    expect(daysUntilFull(samples.slice(0, 1), 1000)).toBeNull();
    expect(
      daysUntilFull(
        samples.map((s) => ({ ...s, usedBytes: 100 })),
        1000,
      ),
    ).toBeNull();
  });

  it("reports an update that fell back for two weeks [NODE-014]", () => {
    const update = (at: string) => ({
      running: "0.7.1",
      window: "03:30",
      lastFallback: { version: "0.7.2", at },
    });
    expect(
      nodeFindings({
        status: status({ delivery: "iso", update: update("2026-12-20T03:40:00Z") }),
        error: null,
        now: NOW,
      }),
    ).toEqual([
      { code: "update_fallback", level: "warning", values: { version: "0.7.2", running: "0.7.1" } },
    ]);
    expect(
      nodeFindings({
        status: status({ delivery: "iso", update: update("2026-11-01T03:40:00Z") }),
        error: null,
        now: NOW,
      }),
    ).toEqual([]);
    expect(
      nodeFindings({
        status: status({
          delivery: "iso",
          update: { running: "0.7.1", window: "03:30", staged: "0.7.2" },
        }),
        error: null,
        now: NOW,
      }),
    ).toEqual([]);
  });
});
