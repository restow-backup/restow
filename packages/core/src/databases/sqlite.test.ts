import { describe, expect, it } from "vitest";
import {
  defaultSqliteRestoreName,
  parseSqliteRestoreTarget,
  validSqliteFileName,
} from "./sqlite.js";

describe("SQLite restore targets (D5, S4) [DB-009]", () => {
  it("names a restored file beside the source by default", () => {
    const now = new Date("2026-11-30T10:15:00.123Z");
    expect(defaultSqliteRestoreName("app.db", now)).toBe("app.restored-20261130T101500Z.db");
    expect(defaultSqliteRestoreName("data", now)).toBe("data.restored-20261130T101500Z");
    expect(defaultSqliteRestoreName(".hidden", now)).toBe(".hidden.restored-20261130T101500Z");
    expect(
      Buffer.byteLength(defaultSqliteRestoreName(`${"ä".repeat(200)}.db`, now)),
    ).toBeLessThanOrEqual(255);
  });

  it("takes a plain name or an absolute path, nothing else", () => {
    expect(parseSqliteRestoreTarget("copy.db")).toEqual({ folder: null, name: "copy.db" });
    expect(parseSqliteRestoreTarget("/srv/app/copy.db")).toEqual({
      folder: "/srv/app",
      name: "copy.db",
    });
    expect(parseSqliteRestoreTarget("/copy.db")).toEqual({ folder: "/", name: "copy.db" });
    expect(parseSqliteRestoreTarget("C:\\data\\copy.db")).toEqual({
      folder: "C:\\data",
      name: "copy.db",
    });
    expect(parseSqliteRestoreTarget("C:\\copy.db")).toEqual({ folder: "C:\\", name: "copy.db" });
    for (const bad of [
      "",
      "srv/copy.db",
      "/srv/../etc/copy.db",
      "//server/share/copy.db",
      "\\\\server\\share\\x.db",
      "/srv/",
      "/srv/a:b",
      "/s\u0001rv/x.db",
      "x.",
    ]) {
      expect(parseSqliteRestoreTarget(bad), bad).toBeNull();
    }
    expect(validSqliteFileName("a|b")).toBe(false);
  });
});
