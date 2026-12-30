import { describe, expect, it } from "vitest";
import type { ObjectRetention } from "./backend.js";
import {
  DRILL_LOCK_MS,
  type DrillNode,
  deleteAttemptPrefix,
  runDeleteAttemptDrill,
} from "./node-drill.js";

/** A node in memory: honest by default, or giving in where told to. */
function fakeNode(
  gives: { delete?: boolean; overwrite?: boolean; shorten?: boolean; lock?: boolean } = {},
) {
  const objects = new Map<string, { data: Buffer; until: Date | null }>();
  const node: DrillNode & { objects: typeof objects } = {
    objects,
    async put(key, data, options) {
      objects.set(key, { data, until: gives.lock ? null : (options?.retainUntil ?? null) });
    },
    async get(key) {
      const object = objects.get(key);
      if (!object) {
        throw Object.assign(new Error("not found"), { code: "not_found" });
      }
      return object.data;
    },
    async list(prefix) {
      return [...objects.keys()].filter((key) => key.startsWith(prefix)).sort();
    },
    async retention(key): Promise<ObjectRetention | null> {
      const object = objects.get(key);
      return object
        ? {
            mode: object.until ? "COMPLIANCE" : null,
            retainUntil: object.until,
            lastModified: null,
            size: object.data.length,
          }
        : null;
    },
    async drillAttempt(action, key, value) {
      const object = objects.get(key);
      if (!object) {
        return { status: 404, code: "not_found" };
      }
      const locked = object.until !== null && object.until.getTime() > now.getTime();
      if (action === "delete") {
        if (locked && !gives.delete) return { status: 409, code: "locked" };
        objects.delete(key);
        return { status: 204, code: "" };
      }
      if (action === "overwrite") {
        if (locked && !gives.overwrite) return { status: 409, code: "locked" };
        object.data = value as Buffer;
        return { status: 200, code: "" };
      }
      if (object.until && (value as Date) < object.until && !gives.shorten) {
        return { status: 409, code: "cannot_shorten" };
      }
      object.until = value as Date;
      return { status: 204, code: "" };
    },
  };
  return node;
}

let now = new Date("2026-12-30T10:00:00Z");
const clock = { now: () => now };

describe("the emergency drill: delete attempt", () => {
  it("passes when the node refuses the deletion, the overwrite and the shorter lock [NODE-020]", async () => {
    const node = fakeNode();
    const result = await runDeleteAttemptDrill(node, "t1", clock);
    expect(result.outcome).toBe("passed");
    expect(result.key.startsWith(deleteAttemptPrefix("t1"))).toBe(true);
    expect(result.steps.map((s) => `${s.step}:${s.result}`)).toEqual([
      "write:ok",
      "locked:ok",
      "delete:ok",
      "overwrite:ok",
      "shorten:ok",
      "unchanged:ok",
    ]);
    expect(result.steps.find((s) => s.step === "delete")?.answer).toBe("409 locked");
    expect(node.objects.get(result.key)?.until?.getTime()).toBe(now.getTime() + DRILL_LOCK_MS);
  });

  it("fails when the node gives in to any of the three [NODE-020]", async () => {
    for (const gives of [
      { delete: true },
      { overwrite: true },
      { shorten: true },
      { lock: true },
    ]) {
      const result = await runDeleteAttemptDrill(fakeNode(gives), "t1", clock);
      expect(result.outcome, JSON.stringify(gives)).toBe("failed");
    }
  });

  it("ends as an error when the drill object cannot be written", async () => {
    const node = fakeNode();
    node.put = async () => {
      throw new Error("the storage node does not answer");
    };
    const result = await runDeleteAttemptDrill(node, "t1", clock);
    expect(result.outcome).toBe("error");
    expect(result.error).toMatch(/could not be written: the storage node does not answer/);
  });

  it("removes drill objects whose lock has ended, and only those", async () => {
    const node = fakeNode();
    now = new Date("2026-12-01T10:00:00Z");
    const old = await runDeleteAttemptDrill(node, "t1", clock);
    now = new Date("2026-12-02T10:00:00Z");
    const young = await runDeleteAttemptDrill(node, "t1", clock);
    now = new Date("2026-12-30T10:00:00Z");
    const other = await runDeleteAttemptDrill(node, "t2", clock);
    // On the 4th the first lock (until the 3rd) has ended, the second (until the 4th, 10:00) not.
    now = new Date("2026-12-04T09:00:00Z");
    const next = await runDeleteAttemptDrill(node, "t1", clock);
    expect(next.removed).toBe(1);
    expect(node.objects.has(old.key)).toBe(false);
    expect(node.objects.has(young.key)).toBe(true);
    expect(node.objects.has(other.key)).toBe(true);
    now = new Date("2026-12-30T10:00:00Z");
  });
});
