import { describe, expect, it } from "vitest";
import {
  sqlServerConnectionName,
  sqlServerConnectionsOf,
  sqlSettingsOfConnections,
} from "./connections.js";
import { DEFAULT_SQL_VERIFY, type SqlSettings } from "./settings.js";

const base: SqlSettings = {
  enabled: true,
  mode: "alongside",
  instances: "all",
  databases: "all",
  exclude: [{ instance: "SQLEXPRESS", name: "Scratch" }, { name: "Tmp" }],
  stagingDir: "E:\\SqlStaging",
  verify: { ...DEFAULT_SQL_VERIFY },
};

describe("SQL Server's native backup as connections (D5) [DB-010]", () => {
  it("makes one connection per selected instance of the inventory", () => {
    const drafts = sqlServerConnectionsOf(base, ["MSSQLSERVER", "SQLEXPRESS"]);
    expect(drafts).toEqual([
      {
        instance: "MSSQLSERVER",
        selection: { mode: "all", names: [], exclude: ["Tmp"] },
        sqlOptions: { stagingDir: "E:\\SqlStaging", verify: DEFAULT_SQL_VERIFY },
      },
      {
        instance: "SQLEXPRESS",
        selection: { mode: "all", names: [], exclude: ["Scratch", "Tmp"] },
        sqlOptions: { stagingDir: "E:\\SqlStaging", verify: DEFAULT_SQL_VERIFY },
      },
    ]);
    expect(
      sqlServerConnectionsOf({ ...base, instances: ["sqlexpress"] }, [
        "MSSQLSERVER",
        "SQLEXPRESS",
      ]).map((d) => d.instance),
    ).toEqual(["SQLEXPRESS"]);
    expect(sqlServerConnectionsOf({ ...base, enabled: false }, ["MSSQLSERVER"])).toEqual([]);
    expect(sqlServerConnectionsOf(undefined, ["MSSQLSERVER"])).toEqual([]);
  });

  it("keeps a list of databases per instance", () => {
    const drafts = sqlServerConnectionsOf(
      {
        ...base,
        databases: [{ name: "ERP" }, { instance: "SQLEXPRESS", name: "Shop" }],
        exclude: [],
        stagingDir: undefined,
        verify: undefined,
      },
      ["MSSQLSERVER", "SQLEXPRESS"],
    );
    expect(drafts.map((d) => [d.instance, d.selection.names, d.sqlOptions])).toEqual([
      ["MSSQLSERVER", ["ERP"], null],
      ["SQLEXPRESS", ["ERP", "Shop"], null],
    ]);
  });

  it("gives agents 0.5.x the same settings back", () => {
    const drafts = sqlServerConnectionsOf(base, ["SQLEXPRESS", "MSSQLSERVER"]);
    expect(sqlSettingsOfConnections(drafts)).toEqual({
      enabled: true,
      mode: "alongside",
      instances: ["MSSQLSERVER", "SQLEXPRESS"],
      databases: "all",
      exclude: [
        { instance: "MSSQLSERVER", name: "Tmp" },
        { instance: "SQLEXPRESS", name: "Scratch" },
        { instance: "SQLEXPRESS", name: "Tmp" },
      ],
      stagingDir: "E:\\SqlStaging",
      verify: DEFAULT_SQL_VERIFY,
    });
    const listed = sqlServerConnectionsOf({ ...base, databases: [{ name: "ERP" }], exclude: [] }, [
      "MSSQLSERVER",
    ]);
    expect(sqlSettingsOfConnections(listed)?.databases).toEqual([
      { instance: "MSSQLSERVER", name: "ERP" },
    ]);
    expect(sqlSettingsOfConnections([])).toBeNull();
  });

  it("turns a list beside 'all' into exceptions of the databases it knows: more, never less", () => {
    const settings = sqlSettingsOfConnections(
      [
        {
          instance: "MSSQLSERVER",
          selection: { mode: "all", names: [], exclude: [] },
          sqlOptions: null,
        },
        {
          instance: "SQLEXPRESS",
          selection: { mode: "selected", names: ["Shop"], exclude: [] },
          sqlOptions: null,
        },
      ],
      new Map([["sqlexpress", ["Shop", "Archive", "shop"]]]),
    );
    expect(settings?.databases).toBe("all");
    expect(settings?.exclude).toEqual([{ instance: "SQLEXPRESS", name: "Archive" }]);
  });

  it("names a connection after its machine and instance", () => {
    expect(sqlServerConnectionName("SRV-01", "MSSQLSERVER")).toBe("SRV-01");
    expect(sqlServerConnectionName("SRV-01", "SQLEXPRESS")).toBe("SRV-01\\SQLEXPRESS");
  });
});
