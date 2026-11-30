/**
 * SQLite runs through the API, stage D5, against Postgres (docs/DATABASES.md 5.4, 16 "D5" S4):
 * an agent on Windows backs SQLite up (no relay, no programs), the run carries the folder and its
 * patterns, the server records the copies it finds in the repository under the folder's
 * identity, a restore takes a file name or an absolute path and nothing else, and the guide is
 * the one of a database file.
 *
 * Needs RESTOW_TEST_DATABASE_URL (a superuser) and restic on PATH; skipped otherwise.
 */
import { execFileSync } from "node:child_process";
import {
  type RepositoryAccess,
  resticBinary,
  resticCacheBase,
  runRestic,
  withRepository,
} from "@restow/core";
import {
  databaseBackups,
  databaseConnections,
  databaseRuns,
  databases,
  endpoints,
  endpointTasks,
  settings,
} from "@restow/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type EndpointFixture,
  startFixture,
  testDatabaseAdminUrl,
} from "../endpoints/testing/fixture.js";
import type { DatabaseContext } from "./service.js";

const DATABASE = "restow_api_database_sqlite_runs_test";
const FOLDER = "C:\\ProgramData\\App\\data";
const INSTANCE_KEY = `sqlite:${FOLDER}:3735928559:844424930131969:2026-11-30T09:00:00Z`;
const RESTIC_TEST_MS = 60_000;

type Runs = typeof import("./runs.js");
type Secrets = typeof import("../../lib/secrets.js");
type Repository = typeof import("../endpoints/repository.js");
type Shared = typeof import("../../db.js");

describe.skipIf(!testDatabaseAdminUrl)("SQLite runs through the API against Postgres", () => {
  let fixture: EndpointFixture;
  let runs: Runs;
  let secretStore: Secrets;
  let repository: Repository;
  let shared: Shared;
  let agentId: string;
  let connectionId: string;
  let databaseId: string;

  const ctx = (): DatabaseContext => ({
    actor: { label: "admin@contoso.example", userId: fixture.adminId, ip: "192.0.2.1" },
    isProviderAdmin: false,
  });
  const agent = () => ({ endpointId: agentId, tenantId: fixture.tenantId });

  const repositoryOf = async (): Promise<RepositoryAccess> => {
    const [connection] = await fixture.db
      .select()
      .from(databaseConnections)
      .where(eq(databaseConnections.id, connectionId));
    const password = await secretStore.readSecret(shared.db, {
      id: connection?.repositorySecretId as string,
      tenantId: fixture.tenantId,
    });
    const { storage } = await repository.tenantStorage(shared.db, fixture.tenantId);
    return {
      storage,
      prefix: `db/${connectionId}/`,
      repositoryPassword: password as string,
      repositoryKey: `db-${connectionId}`,
      binary: resticBinary(),
      cacheBase: resticCacheBase(),
    };
  };

  const writeSnapshot = async (fileName: string, tags: string[]): Promise<string> => {
    const access = await repositoryOf();
    const result = await withRepository(access, (session) =>
      runRestic(session, [
        "backup",
        "--json",
        "--host",
        "restow-db",
        "--stdin-from-command",
        "--stdin-filename",
        fileName,
        ...tags.flatMap((tag) => ["--tag", tag]),
        "--",
        "printf",
        "SQLite format 3",
      ]),
    );
    return result.stdout
      .split("\n")
      .map((line) => {
        try {
          return JSON.parse(line) as { message_type?: string; snapshot_id?: string };
        } catch {
          return null;
        }
      })
      .find((message) => message?.message_type === "summary")?.snapshot_id as string;
  };

  const instance = (inode = "844424930131969") => ({
    sqlite: { path: FOLDER, device: "3735928559", inode, createdAt: "2026-11-30T09:00:00Z" },
    serverVersion: "SQLite 3.51.0",
    databases: [
      { name: "app.db", oid: "844424930132001" },
      { name: "cache.sqlite", oid: "844424930132002" },
    ],
  });

  beforeAll(async () => {
    fixture = await startFixture(DATABASE);
    shared = await import("../../db.js");
    runs = await import("./runs.js");
    secretStore = await import("../../lib/secrets.js");
    repository = await import("../endpoints/repository.js");
    await fixture.db.insert(settings).values({}).onConflictDoNothing();
    const [endpoint] = await fixture.db
      .insert(endpoints)
      .values({
        tenantId: fixture.tenantId,
        hostname: "app-host",
        os: "windows",
        arch: "amd64",
        profile: "server",
        secretHash: "x",
        config: {} as never,
        lastSeenAt: new Date(),
        settings: { agent: { capabilities: ["db_runner_v1"] } },
      })
      .returning();
    agentId = endpoint?.id as string;
    const [connection] = await fixture.db
      .insert(databaseConnections)
      .values({
        tenantId: fixture.tenantId,
        name: "App data",
        engine: "sqlite",
        path: FOLDER,
        pathPatterns: ["*.db", "*.sqlite"],
        executorKind: "agent",
        executorEndpointId: agentId,
        authMethod: "password",
        instanceKey: INSTANCE_KEY,
        schedule: { kind: "interval", intervalMinutes: 60, timeZone: "UTC" },
      })
      .returning();
    connectionId = connection?.id as string;
    const [database] = await fixture.db
      .insert(databases)
      .values({
        tenantId: fixture.tenantId,
        connectionId,
        name: "app.db",
        identity: "844424930132001",
        instanceKey: INSTANCE_KEY,
      })
      .returning();
    databaseId = database?.id as string;
  }, 120_000);

  afterAll(async () => {
    await fixture?.cleanup();
  });

  beforeEach(async () => {
    await fixture.db.delete(databaseRuns);
    await fixture.db.delete(endpointTasks);
  });

  it(
    "backs a folder up through an agent on Windows and records the copies it finds [DB-009]",
    async () => {
      const run = await runs.requestBackup(shared.db, fixture.tenantId, databaseId, ctx());
      const spec = await runs.agentFetchRun(
        shared.db,
        agent(),
        run.id,
        "https://restow.example.test",
      );
      expect(spec.connection).toMatchObject({
        engine: "sqlite",
        path: FOLDER,
        pathPatterns: ["*.db", "*.sqlite"],
        host: null,
        user: null,
        password: null,
        instanceKey: INSTANCE_KEY,
      });
      expect(spec.repository?.url).toContain(`/agent/db/restic/${connectionId}/`);
      const tags = [
        "restow-db",
        "restow-db-engine=sqlite",
        `restow-db-connection=${connectionId}`,
        `restow-db-run=${run.id}`,
      ];
      const app = await writeSnapshot("sqlite/app.db", tags);
      const cache = await writeSnapshot("sqlite/cache.sqlite", tags);
      const now = new Date().toISOString();
      const backup = (name: string, snapshotId: string, oid: string) => ({
        kind: "database",
        name,
        oid,
        snapshotId,
        fileName: `sqlite/${name}`,
        sha256: "c".repeat(64),
        bytes: 15,
        objects: { table: 3, index: 1 },
        startedAt: now,
        finishedAt: now,
        toolVersion: "3.51.0",
      });
      await runs.agentFinishRun(shared.db, agent(), run.id, {
        status: "succeeded",
        error: null,
        instance: instance(),
        backups: [
          backup("app.db", app, "844424930132001"),
          backup("cache.sqlite", cache, "844424930132002"),
        ],
        notes: [],
        targetOid: null,
      });
      const [done] = await fixture.db
        .select()
        .from(databaseRuns)
        .where(eq(databaseRuns.id, run.id));
      expect(done).toMatchObject({ status: "succeeded", errorCode: null });
      const recorded = await fixture.db
        .select()
        .from(databaseBackups)
        .where(eq(databaseBackups.runId, run.id));
      expect(recorded.map((row) => row.databaseName).sort()).toEqual(["app.db", "cache.sqlite"]);
      expect(recorded.every((row) => row.instanceKey === INSTANCE_KEY)).toBe(true);
      const cacheDb = await fixture.db
        .select()
        .from(databases)
        .where(eq(databases.name, "cache.sqlite"));
      expect(cacheDb).toMatchObject([{ identity: "844424930132002" }]);

      // Another folder under the path records nothing.
      const again = await runs.requestBackup(shared.db, fixture.tenantId, databaseId, ctx());
      await runs.agentFetchRun(shared.db, agent(), again.id, "https://restow.example.test");
      await runs.agentFinishRun(shared.db, agent(), again.id, {
        status: "succeeded",
        error: null,
        instance: instance("1"),
        backups: [],
        notes: [],
        targetOid: null,
      });
      const [changed] = await fixture.db
        .select()
        .from(databaseRuns)
        .where(eq(databaseRuns.id, again.id));
      expect(changed).toMatchObject({ status: "failed", errorCode: "db_instance_changed" });
    },
    RESTIC_TEST_MS,
  );

  it("restores into a file name or an absolute folder, never anywhere else [DB-009]", async () => {
    const [row] = await fixture.db
      .insert(databaseBackups)
      .values({
        tenantId: fixture.tenantId,
        connectionId,
        databaseId,
        kind: "database",
        databaseName: "app.db",
        snapshotId: "e".repeat(64),
        fileName: "sqlite/app.db",
        sha256: "d".repeat(64),
        bytes: 4096,
        serverVersion: "SQLite 3.51.0",
        startedAt: new Date(),
        finishedAt: new Date("2026-11-30T10:15:00Z"),
      })
      .returning();
    const backupId = row?.id as string;
    for (const name of ["..\\app.db", "data\\app.db", "\\\\server\\share\\app.db", "a:b.db"]) {
      await expect(
        runs.requestRestore(shared.db, fixture.tenantId, databaseId, { backupId, name }, ctx()),
      ).rejects.toMatchObject({ status: 422, type: runs.RUN_PROBLEMS.restoreName });
    }
    const plain = await runs.requestRestore(
      shared.db,
      fixture.tenantId,
      databaseId,
      { backupId },
      ctx(),
    );
    expect(plain.targetName).toMatch(/^app\.restored-\d{8}T\d{6}Z\.db$/);
    const spec = await runs.agentFetchRun(
      shared.db,
      agent(),
      plain.id,
      "https://restow.example.test",
    );
    expect(spec.repository).toBeNull();
    expect(spec.restore).toMatchObject({ fileName: "sqlite/app.db", sha256: "d".repeat(64) });
    expect(spec.restore?.targetFolder).toBeUndefined();
    await fixture.db.delete(databaseRuns);

    const elsewhere = await runs.requestRestore(
      shared.db,
      fixture.tenantId,
      databaseId,
      { backupId, name: "D:\\Restore\\app-copy.db" },
      ctx(),
    );
    const moved = await runs.agentFetchRun(
      shared.db,
      agent(),
      elsewhere.id,
      "https://restow.example.test",
    );
    expect(moved.restore).toMatchObject({ targetName: "app-copy.db", targetFolder: "D:\\Restore" });

    // The guide: the file itself, every word quoted.
    const guide = await runs.restoreGuide(shared.db, fixture.tenantId, databaseId, backupId);
    expect(guide).toContain("sqlite3 'app.db' 'PRAGMA integrity_check'");
    expect(guide).toContain("cp 'app.db' 'app.restored-20261130T101500Z.db'");
    const cp = guide.split("\n").find((line) => line.trim().startsWith("cp ")) as string;
    expect(
      execFileSync("bash", ["-c", cp.trim().replace(/^cp /, "printf '%s\\n' ")]).toString("utf8"),
    ).toBe("app.db\napp.restored-20261130T101500Z.db\n");
  });
});
