import type { storageDrills } from "@restow/db";
import { describe, expect, it } from "vitest";
import { drillsOf, toDrillStateDto, toStorageDrillsDto } from "./drill-dto.js";

const row = (kind: string, status: string, day: number): typeof storageDrills.$inferSelect => ({
  id: `${kind}${day}`,
  tenantId: "t",
  targetId: "n",
  kind,
  trigger: status === "queued" ? "manual" : "schedule",
  status,
  requestedBy: null,
  startedAt: status === "queued" ? null : new Date(Date.UTC(2026, 11, day, 10)),
  finishedAt: null,
  durationMs: status === "queued" ? null : 900,
  bytes: kind === "delete_attempt" ? null : 4096,
  steps: [],
  objectKey: null,
  errorMessage: status === "error" ? "no answer" : null,
  createdAt: new Date(Date.UTC(2026, 11, day, 10)),
});

describe("the drills of a storage target", () => {
  it("are the delete attempt on a node, server lost on a primary and copy instead on a copy", () => {
    expect(drillsOf({ kind: "node", role: "copy" })).toEqual(["delete_attempt", "copy_instead"]);
    expect(drillsOf({ kind: "node", role: "primary" })).toEqual([
      "delete_attempt",
      "server_lost",
      "whole_object",
    ]);
    expect(drillsOf({ kind: "s3", role: "primary" })).toEqual(["server_lost", "whole_object"]);
    expect(drillsOf({ kind: "local", role: "previous" })).toEqual([]);
    expect(drillsOf({ kind: "installation_default", role: "primary" })).toEqual([]);
  });

  it("take the newest finished run, the newest pass and a waiting request, per drill", () => {
    const dto = toDrillStateDto([
      row("delete_attempt", "queued", 30),
      row("delete_attempt", "error", 29),
      row("delete_attempt", "passed", 22),
      row("delete_attempt", "passed", 15),
    ]);
    expect(dto.last).toMatchObject({ status: "error", errorMessage: "no answer" });
    expect(dto.lastPassedAt).toBe("2026-12-22T10:00:00.000Z");
    expect(dto.queued).toBe(true);
    const all = toStorageDrillsDto({ kind: "node", role: "copy" }, [
      row("copy_instead", "passed", 28),
      row("delete_attempt", "passed", 29),
    ]);
    expect(Object.keys(all)).toEqual(["delete_attempt", "copy_instead"]);
    expect(all.copy_instead?.last).toMatchObject({ status: "passed", bytes: 4096 });
    expect(toStorageDrillsDto({ kind: "s3", role: "primary" }, []).server_lost).toEqual({
      last: null,
      lastPassedAt: null,
      queued: false,
    });
  });
});
