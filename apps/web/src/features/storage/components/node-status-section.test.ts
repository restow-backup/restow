import { describe, expect, it } from "vitest";
import type { NodeStatusDto } from "../types";
import { nodeStatusLines } from "./node-status-section";

const BASE: NodeStatusDto = {
  sampledAt: "2026-12-22T10:00:00.000Z",
  ok: true,
  error: null,
  delivery: "image",
  version: "0.7.0",
  time: "2026-12-22T10:00:00.000Z",
  clockPendingSeconds: 0,
  clockBehindSeconds: 0,
  minLockSeconds: 2_592_000,
  space: { freeBytes: 100, totalBytes: 1000 },
  occupancy: {
    objects: 3,
    bytes: 900,
    lockedBytes: 900,
    lockedUntil: "2027-01-21T10:00:00.000Z",
    scannedAt: "2026-12-22T10:00:00.000Z",
  },
  lastServerContact: "2026-12-22T09:59:00.000Z",
  lastWrite: "2026-12-22T09:00:00.000Z",
  refusedLocked: 0,
  refusedCertificates: 0,
  findings: [],
};

const keys = (status: NodeStatusDto) =>
  nodeStatusLines(status, "en").map((line) => `${line.key}:${line.tone}`);

describe("the lines of a storage node's status", () => {
  it("says how the node runs, its space, locks and last write", () => {
    expect(keys(BASE)).toEqual([
      "node.status.deliveryImage:neutral",
      "node.status.checked:neutral",
      "node.status.space:destructive",
      "node.status.locked:neutral",
      "node.status.lastWrite:neutral",
    ]);
    expect(keys({ ...BASE, delivery: "iso", space: { freeBytes: 500, totalBytes: 1000 } })[0]).toBe(
      "node.status.deliveryIso:neutral",
    );
  });

  it("warns of a pending clock jump and refused certificates, and names an unreachable node", () => {
    expect(
      keys({ ...BASE, clockPendingSeconds: 7200, findings: ["certificates_refused"] }),
    ).toContain("node.status.clockPending:warning");
    expect(keys({ ...BASE, findings: ["certificates_refused"] })).toContain(
      "node.status.certificatesRefused:warning",
    );
    expect(
      keys({
        ...BASE,
        ok: false,
        error: { code: "ECONNREFUSED", message: "refused" },
        findings: ["unreachable"],
      }),
    ).toEqual(["node.status.unreachable:destructive"]);
  });

  it("says when an update waits, fell back or could not be looked for [NODE-014]", () => {
    const update = {
      running: "0.7.1",
      staged: "0.7.2",
      latest: "0.7.2",
      lastCheck: "2026-12-22T08:00:00.000Z",
      lastError: null,
      lastFallback: null,
      window: "03:30",
      mirror: false,
    };
    expect(keys({ ...BASE, delivery: "iso", update })).toContain(
      "node.status.updateStaged:neutral",
    );
    expect(keys({ ...BASE, delivery: "iso", update: { ...update, window: "off" } })).toContain(
      "node.status.updateStagedManual:neutral",
    );
    const fallen = keys({
      ...BASE,
      delivery: "iso",
      update: {
        ...update,
        staged: null,
        lastError: "HTTP 503",
        lastFallback: { version: "0.7.2", at: "2026-12-21T03:40:00.000Z" },
      },
      findings: ["update_fallback"],
    });
    expect(fallen).toContain("node.status.updateFallback:destructive");
    expect(fallen).toContain("node.status.updateFailed:warning");
    expect(fallen.some((line) => line.startsWith("node.status.updateStaged"))).toBe(false);
  });
});
