import type { storageDrills } from "@restow/db";
import { describe, expect, it } from "vitest";
import { toNodeDrillDto } from "./node-drill-dto.js";

const row = (status: string, day: number): typeof storageDrills.$inferSelect => ({
  id: `d${day}`,
  tenantId: "t",
  targetId: "n",
  kind: "delete_attempt",
  trigger: status === "queued" ? "manual" : "schedule",
  status,
  requestedBy: null,
  startedAt: status === "queued" ? null : new Date(Date.UTC(2026, 11, day, 10)),
  finishedAt: null,
  durationMs: status === "queued" ? null : 900,
  steps: [],
  objectKey: null,
  errorMessage: status === "error" ? "no answer" : null,
  createdAt: new Date(Date.UTC(2026, 11, day, 10)),
});

describe("toNodeDrillDto", () => {
  it("takes the newest finished run, the newest pass and a waiting request", () => {
    const dto = toNodeDrillDto([
      row("queued", 30),
      row("error", 29),
      row("passed", 22),
      row("passed", 15),
    ]);
    expect(dto.last).toMatchObject({ status: "error", errorMessage: "no answer" });
    expect(dto.lastPassedAt).toBe("2026-12-22T10:00:00.000Z");
    expect(dto.queued).toBe(true);
    expect(toNodeDrillDto([])).toEqual({ last: null, lastPassedAt: null, queued: false });
  });
});
