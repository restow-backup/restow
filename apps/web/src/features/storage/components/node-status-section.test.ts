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
});
