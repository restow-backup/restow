import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type AgentRunSpec, agentRunFinishSchema } from "./runs.js";

/** The fixtures the Go agent decodes strictly (agent/internal/api/contract_test.go). */
function fixture(name: string): Record<string, unknown> {
  return JSON.parse(
    readFileSync(
      new URL(`../../../../../agent/internal/api/testdata/contract/${name}`, import.meta.url),
      "utf8",
    ),
  ) as Record<string, unknown>;
}

describe("the contract of a database run with the agent (docs/DATABASES.md 9) [DB-007]", () => {
  it("hands the agent the fields it reads and reads every field of its report", () => {
    const spec = fixture("db-run-spec.json") as unknown as AgentRunSpec;
    const keys: (keyof AgentRunSpec)[] = [
      "runId",
      "kind",
      "connection",
      "repository",
      "restore",
      "maxDurationSeconds",
    ];
    expect(Object.keys(spec).sort()).toEqual([...keys].sort());
    expect(Object.keys(spec.connection).sort()).toEqual(
      [
        "allowUnencrypted",
        "authMethod",
        "connectionId",
        "engine",
        "host",
        "instance",
        "instanceKey",
        "loginDatabase",
        "password",
        "path",
        "pathPatterns",
        "pinnedFingerprintSha256",
        "port",
        "selection",
        "sql",
        "user",
      ].sort(),
    );
    // A restore reads its one dump from the server: no repository, no snapshot id.
    expect(spec.kind).toBe("restore");
    expect(spec.repository).toBeNull();
    expect(Object.keys(spec.restore ?? {}).sort()).toEqual([
      "engineOptions",
      "fileName",
      "sha256",
      "targetName",
    ]);
    const backup = fixture("db-run-spec-backup.json") as unknown as AgentRunSpec;
    expect(backup.restore).toBeNull();
    expect(Object.keys(backup.repository ?? {}).sort()).toEqual(
      ["password", "repositoryPassword", "url", "username"].sort(),
    );
    expect(fixture("task-db-backup.json")).toMatchObject({
      kind: "db_backup",
      params: { runId: spec.runId },
    });
    const finish = agentRunFinishSchema.parse(fixture("db-run-finish.json"));
    expect(finish).toMatchObject({ status: "partial", error: { code: "db_dump_failed" } });
    expect(finish.backups.map((backup) => backup.kind)).toEqual(["database", "globals"]);
    expect(finish.backups[0]?.objects).toEqual({ TABLE: 2, "TABLE DATA": 2, VIEW: 1 });
    expect(finish.instance?.databases).toHaveLength(2);
    const mysql = agentRunFinishSchema.parse(fixture("db-run-finish-mysql.json"));
    expect(mysql.instance).toMatchObject({
      serverUuid: "3e11fa47-71ca-11e1-9e33-c80aa9429562",
      databases: [{ name: "shop", oid: null }],
    });
    expect(mysql.backups.map((backup) => backup.fileName)).toEqual([
      "mysql/shop.sql",
      "mysql/users.sql",
    ]);
    expect(mysql.backups[0]?.engineOptions).toEqual({
      characterSet: "utf8mb4",
      collation: "utf8mb4_0900_ai_ci",
    });
    // D5: SQLite reports the folder's identity, a file's inode as its OID.
    const sqlite = agentRunFinishSchema.parse(fixture("db-run-finish-sqlite.json"));
    expect(sqlite.instance?.sqlite).toMatchObject({ path: "/var/lib/app/data", inode: "1835008" });
    expect(sqlite.backups).toMatchObject([
      { name: "app.db", oid: "1835021", fileName: "sqlite/app.db" },
    ]);
    const restore = fixture("db-run-spec-sqlite-restore.json") as unknown as AgentRunSpec;
    expect(restore.connection).toMatchObject({
      engine: "sqlite",
      pathPatterns: ["*.db", "*.sqlite"],
    });
    expect(restore.restore).toMatchObject({
      targetName: "app-copy.db",
      targetFolder: "D:\\Restore",
    });
    // D5: SQL Server's native backup with its own schedule, into the machine's repository.
    const native = fixture("db-run-spec-sqlserver.json") as unknown as AgentRunSpec;
    expect(native.repository).toBeNull();
    expect(native.connection).toMatchObject({
      engine: "sqlserver",
      instance: "SQLEXPRESS",
      sql: { stagingDir: "D:\\SQLStaging" },
    });
    const nativeFinish = agentRunFinishSchema.parse(fixture("db-run-finish-sqlserver.json"));
    expect(nativeFinish.endpointRunId).toBe("7f809102-a3b4-4c5d-8e6f-708192a3b4c5");
  });
});
