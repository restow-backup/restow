/**
 * SQL Server's native backup moves into the module "Databases" (docs/DATABASES.md 16 "D5 SQL
 * Server", step 1), against Postgres: a job's `sql` settings turn into a connection per machine
 * and instance once the machine reported its instances, the machine's `config.sql` (what agents
 * 0.5.x read) is made from them, a machine without an inventory keeps the job's settings until its
 * heartbeat brings one, and a connection deleted in the module leaves the configuration too.
 *
 * Needs RESTOW_TEST_DATABASE_URL (a superuser); skipped otherwise.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { generateAgentSecret } from "@restow/core";
import {
  backupJobMembers,
  backupJobs,
  databaseConnections,
  databaseHealthSamples,
  databaseRuns,
  databases,
  type EndpointConfig,
  endpointRuns,
  endpointSqlBackups,
  endpointSqlDatabases,
  endpoints,
  endpointTasks,
} from "@restow/db";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  basic,
  type EndpointFixture,
  startFixture,
  testDatabaseAdminUrl,
} from "../endpoints/testing/fixture.js";

const DATABASE = "restow_api_database_sqlserver_test";

type Json = Record<string, unknown>;

const SQL = {
  enabled: true,
  mode: "alongside" as const,
  instances: "all" as const,
  databases: "all" as const,
  exclude: [{ instance: "SQLEXPRESS", name: "Scratch" }],
  stagingDir: "E:\\SqlStaging",
  verify: { enabled: true, weekday: 7, time: "03:00", maxGiB: 200, physicalOnly: false },
};

function config(): EndpointConfig {
  return {
    profile: "server",
    schedule: { kind: "daily", timeOfDay: "22:00", timeZone: "Europe/Berlin" },
    paths: ["C:\\Data"],
    excludes: [],
    hooks: {},
    bandwidthKbps: null,
    onlyOnAcPower: false,
    useVss: true,
    sql: SQL,
  };
}

function inventoryFixture(): Json {
  const heartbeat = JSON.parse(
    readFileSync(
      new URL(
        "../../../../../agent/internal/api/testdata/contract/heartbeat-windows-sql.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ) as Json;
  return {
    capabilities: heartbeat.capabilities,
    machine: heartbeat.machine,
    sqlInventory: heartbeat.sqlInventory,
  };
}

describe.skipIf(!testDatabaseAdminUrl)("SQL Server's native backup in the module (D5)", () => {
  let fixture: EndpointFixture;
  let app: Hono;
  let appDb: typeof import("../../db.js")["db"];
  let providerDb: typeof import("../../db.js")["providerDb"];
  let tenantTx: typeof import("../../lib/tenant-context.js")["withTenantTx"];
  let sync: typeof import("../backup-jobs/endpoint-sync.js")["syncEndpointConfigs"];
  let sqlserver: typeof import("./sqlserver.js");
  let service: typeof import("./service.js");
  let runs: typeof import("./runs.js");
  const actor = { label: "admin@contoso.example", userId: null, ip: "192.0.2.1" };

  beforeAll(async () => {
    fixture = await startFixture(DATABASE);
    ({ db: appDb, providerDb } = await import("../../db.js"));
    ({ withTenantTx: tenantTx } = await import("../../lib/tenant-context.js"));
    ({ syncEndpointConfigs: sync } = await import("../backup-jobs/endpoint-sync.js"));
    sqlserver = await import("./sqlserver.js");
    service = await import("./service.js");
    runs = await import("./runs.js");
    const { agentRoutes } = await import("../endpoints/agent-routes.js");
    const { errorHandler } = await import("../../problem.js");
    app = new Hono();
    app.onError(errorHandler);
    app.route("/agent/v1", agentRoutes);
  }, 90_000);

  afterAll(async () => {
    await fixture?.cleanup();
  });

  async function machine(instances: string[]) {
    const secret = generateAgentSecret();
    const id = randomUUID();
    const hostname = `SQL-${id.slice(0, 6).toUpperCase()}`;
    await fixture.db.insert(endpoints).values({
      id,
      tenantId: fixture.tenantId,
      hostname,
      os: "windows",
      arch: "amd64",
      profile: "server",
      agentVersion: "0.5.0",
      secretHash: secret.hash,
      config: config(),
      configVersion: 1,
      lastSeenAt: new Date(),
      settings:
        instances.length > 0
          ? {
              sqlInstances: {
                collectedAt: new Date().toISOString(),
                truncated: false,
                instances: instances.map((name) => ({ name, state: "ok" as const })),
              },
            }
          : {},
    });
    for (const instance of instances) {
      for (const database of ["ERP", "Scratch"]) {
        await fixture.db.insert(endpointSqlDatabases).values({
          tenantId: fixture.tenantId,
          endpointId: id,
          instance,
          database,
          familyGuid: randomUUID(),
          databaseGuid: randomUUID(),
          recoveryModel: "FULL",
        });
      }
    }
    return { id, hostname, secret: secret.value };
  }

  async function job(members: string[], settings: Json = { sql: SQL }) {
    const [row] = await fixture.db
      .insert(backupJobs)
      .values({
        tenantId: fixture.tenantId,
        kind: "endpoint",
        name: `Servers ${randomUUID().slice(0, 4)}`,
        schedule: { kind: "daily", timeOfDay: "22:00", timeZone: "Europe/Berlin" } as never,
        settings: settings as never,
      })
      .returning();
    for (const endpointId of members) {
      await fixture.db
        .insert(backupJobMembers)
        .values({ tenantId: fixture.tenantId, jobId: row?.id as string, endpointId });
    }
    return row as NonNullable<typeof row>;
  }

  const connectionsOf = (endpointId: string) =>
    fixture.db
      .select()
      .from(databaseConnections)
      .where(eq(databaseConnections.executorEndpointId, endpointId))
      .orderBy(databaseConnections.instance);

  const machineRow = async (id: string) =>
    (await fixture.db.select().from(endpoints).where(eq(endpoints.id, id)))[0];

  it("turns a job's settings into a connection per machine and instance [DB-010]", async () => {
    const reported = await machine(["MSSQLSERVER", "SQLEXPRESS"]);
    const silent = await machine([]);
    const servers = await job([reported.id, silent.id]);
    await tenantTx(appDb, fixture.tenantId, (tx) =>
      sync(tx, fixture.tenantId, servers, { actor, now: new Date() }),
    );

    const rows = await connectionsOf(reported.id);
    expect(rows.map((row) => [row.name, row.instance])).toEqual([
      [reported.hostname, "MSSQLSERVER"],
      [`${reported.hostname}\\SQLEXPRESS`, "SQLEXPRESS"],
    ]);
    expect(rows[1]).toMatchObject({
      engine: "sqlserver",
      executorKind: "agent",
      authMethod: "integrated",
      credentialSecretId: null,
      schedule: { kind: "job", jobId: servers.id },
      selection: { mode: "all", names: [], exclude: ["Scratch"] },
      sqlOptions: { stagingDir: "E:\\SqlStaging", verify: SQL.verify },
    });
    // The agent reads the same settings as before, now made from the connections.
    expect((await machineRow(reported.id))?.config.sql).toEqual({
      ...SQL,
      instances: ["MSSQLSERVER", "SQLEXPRESS"],
      exclude: [{ instance: "SQLEXPRESS", name: "Scratch" }],
    });
    // The machine without an inventory keeps the job's settings, and so does the job.
    expect(await connectionsOf(silent.id)).toEqual([]);
    expect((await machineRow(silent.id))?.config.sql).toEqual(SQL);
    const [kept] = await fixture.db.select().from(backupJobs).where(eq(backupJobs.id, servers.id));
    expect(kept?.settings.sql).toEqual(SQL);

    // Its heartbeat with the inventory finishes the move: connection, settings gone, new config.
    const heartbeat = await app.request("/agent/v1/heartbeat", {
      method: "POST",
      headers: {
        ...basic(silent.id, silent.secret),
        "content-type": "application/json",
        "x-forwarded-for": "198.51.100.40",
      },
      body: JSON.stringify({
        agentVersion: "0.5.0",
        osVersion: "Windows Server 2022 Standard 21H2 (build 20348.2340)",
        state: "idle",
        nextRunAt: null,
        configVersion: 1,
        ...inventoryFixture(),
      }),
    });
    expect(heartbeat.status, await heartbeat.clone().text()).toBe(200);
    // The fixture's inventory has two instances.
    expect((await connectionsOf(silent.id)).map((row) => row.instance)).toEqual([
      "RESTOWB",
      "SQLEXPRESS",
    ]);
    // The inventory is the health check of connections that sign in as the agent: SQLEXPRESS was
    // read, RESTOWB has no login for the agent.
    const [restowb, express] = await connectionsOf(silent.id);
    const samples = await fixture.db
      .select()
      .from(databaseHealthSamples)
      .where(eq(databaseHealthSamples.connectionId, express?.id as string));
    expect(samples).toMatchObject([{ okChecks: 1, serverVersion: "16.0.4135.4" }]);
    const [missing] = await fixture.db
      .select()
      .from(databaseHealthSamples)
      .where(eq(databaseHealthSamples.connectionId, restowb?.id as string));
    expect(missing).toMatchObject({ okChecks: 0, errorCode: "db_login_failed" });
    const [moved] = await fixture.db.select().from(backupJobs).where(eq(backupJobs.id, servers.id));
    expect(moved?.settings.sql).toBeUndefined();
    const after = await machineRow(silent.id);
    expect(after?.config.sql?.instances).toEqual(["RESTOWB", "SQLEXPRESS"]);
    expect(after?.configVersion).toBeGreaterThan(1);
    const tasks = await fixture.db
      .select()
      .from(endpointTasks)
      .where(and(eq(endpointTasks.endpointId, silent.id), eq(endpointTasks.kind, "update_config")));
    expect(tasks.length).toBeGreaterThan(0);

    // The module lists the inventory's databases and the machine's backups of them (step 2).
    const listed = await fixture.db
      .select()
      .from(databases)
      .where(eq(databases.connectionId, rows[0]?.id as string))
      .orderBy(databases.name);
    expect(listed.map((row) => row.name)).toEqual(["ERP", "Scratch"]);
    const [erp] = await fixture.db
      .select()
      .from(endpointSqlDatabases)
      .where(
        and(
          eq(endpointSqlDatabases.endpointId, reported.id),
          eq(endpointSqlDatabases.instance, "MSSQLSERVER"),
          eq(endpointSqlDatabases.database, "ERP"),
        ),
      );
    expect(listed[0]?.identity).toBe(erp?.familyGuid);
    const finished = new Date(Date.now() - 3600_000);
    await fixture.db.insert(endpointSqlBackups).values({
      tenantId: fixture.tenantId,
      endpointId: reported.id,
      databaseId: erp?.id as string,
      kind: "full",
      copyOnly: true,
      resticSnapshotId: "a".repeat(64),
      pathInSnapshot: "/sql/MSSQLSERVER/ERP.bak",
      sha256: "b".repeat(64),
      firstLsn: "1000",
      lastLsn: "2000",
      databaseGuid: erp?.databaseGuid as string,
      familyGuid: erp?.familyGuid as string,
      backupStart: new Date(finished.getTime() - 60_000),
      backupFinish: finished,
      bytes: 4096,
    });
    const detail = await service.getDatabase(appDb, fixture.tenantId, listed[0]?.id as string);
    expect(detail.lastBackupAt).toBe(finished.toISOString());
    const backups = await runs.listBackups(appDb, fixture.tenantId, listed[0]?.id as string);
    expect(backups.backups).toMatchObject([
      {
        fileName: "/sql/MSSQLSERVER/ERP.bak",
        bytes: 4096,
        native: { endpointId: reported.id, sqlDatabaseId: erp?.id, kind: "full", copyOnly: true },
      },
    ]);
    // Its runs are the machine's: the module starts none.
    await expect(
      runs.requestBackup(appDb, fixture.tenantId, listed[0]?.id as string, {
        actor,
        isProviderAdmin: false,
      }),
    ).rejects.toMatchObject({ status: 422, type: runs.RUN_PROBLEMS.native });

    // A second sync changes nothing more.
    await tenantTx(appDb, fixture.tenantId, (tx) =>
      sync(tx, fixture.tenantId, { ...servers, settings: {} }, { actor, now: new Date() }),
    );
    expect(await connectionsOf(reported.id)).toHaveLength(2);

    // Deleted in the module: the agent stops backing that instance up.
    await service.deleteConnection(appDb, fixture.tenantId, rows[1]?.id as string, {
      actor,
      isProviderAdmin: false,
    });
    expect((await machineRow(reported.id))?.config.sql?.instances).toEqual(["MSSQLSERVER"]);
  });

  it("edits a native connection in the module and hands the machine the result [DB-010]", async () => {
    const box = await machine(["MSSQLSERVER", "SQLEXPRESS"]);
    const servers = await job([box.id], {});
    // A job without SQL settings: its machines' instances are taken over on request.
    const created = await tenantTx(appDb, fixture.tenantId, (tx) =>
      sqlserver.adoptJobInstancesTx(tx, fixture.tenantId, servers, { now: new Date(), actor }),
    );
    expect(created).toBe(2);
    const [main, express] = await connectionsOf(box.id);
    expect(main?.selection).toEqual({ mode: "all", names: [], exclude: [] });
    expect(main?.sqlOptions?.verify).toMatchObject({ enabled: true, weekday: 7, time: "03:00" });
    expect((await machineRow(box.id))?.config.sql?.instances).toEqual([
      "MSSQLSERVER",
      "SQLEXPRESS",
    ]);
    // Taking over again creates nothing more.
    expect(
      await tenantTx(appDb, fixture.tenantId, (tx) =>
        sqlserver.adoptJobInstancesTx(tx, fixture.tenantId, servers, { now: new Date(), actor }),
      ),
    ).toBe(0);

    // A list of databases on one instance, a staging folder for the machine.
    await service.updateConnection(
      appDb,
      fixture.tenantId,
      express?.id as string,
      {
        selection: { mode: "selected", names: ["ERP"], exclude: [] },
        sqlOptions: { stagingDir: "F:\\Staging" },
      },
      { actor, isProviderAdmin: false },
    );
    const after = await connectionsOf(box.id);
    expect(after.map((row) => row.sqlOptions?.stagingDir)).toEqual(["F:\\Staging", "F:\\Staging"]);
    const sql = (await machineRow(box.id))?.config.sql;
    expect(sql?.stagingDir).toBe("F:\\Staging");
    // Beside "all" on MSSQLSERVER the list turns into exceptions of what the machine has.
    expect(sql?.databases).toBe("all");
    expect(sql?.exclude).toEqual([{ instance: "SQLEXPRESS", name: "Scratch" }]);
    // Executor, sign-in, schedule and mode stay what the native backup needs.
    for (const input of [
      { schedule: { intervalMinutes: 60 } },
      { user: "sa", password: "x" },
      { mode: "pitr" as const },
    ]) {
      await expect(
        service.updateConnection(appDb, fixture.tenantId, express?.id as string, input, {
          actor,
          isProviderAdmin: false,
        }),
      ).rejects.toMatchObject({ status: 422 });
    }
  });

  it("runs a connection with its own schedule and SQL login into the machine's repository [DB-011]", async () => {
    const box = await machine(["SQLEXPRESS"]);
    const servers = await job([box.id], {});
    await tenantTx(appDb, fixture.tenantId, (tx) =>
      sqlserver.adoptJobInstancesTx(tx, fixture.tenantId, servers, { now: new Date(), actor }),
    );
    const [connection] = await connectionsOf(box.id);
    const id = connection?.id as string;
    const ctx = { actor, isProviderAdmin: false };
    // An agent 0.5.x has no own schedule; "with the job" signs in as the agent only.
    await expect(
      service.updateConnection(
        appDb,
        fixture.tenantId,
        id,
        { schedule: { intervalMinutes: 60 } },
        ctx,
      ),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      service.updateConnection(
        appDb,
        fixture.tenantId,
        id,
        { authMethod: "password", user: "restow_backup", password: "s3cret-login" },
        ctx,
      ),
    ).rejects.toMatchObject({ status: 422 });
    const current = await machineRow(box.id);
    await fixture.db
      .update(endpoints)
      .set({
        settings: {
          ...(current?.settings ?? {}),
          agent: { capabilities: ["db_runner_v1", "sql_native_v1", "db_sqlserver_v1"] },
        } as never,
      })
      .where(eq(endpoints.id, box.id));
    // A password alone is not a login.
    await expect(
      service.updateConnection(
        appDb,
        fixture.tenantId,
        id,
        { schedule: { intervalMinutes: 60 }, authMethod: "password", password: "x" },
        ctx,
      ),
    ).rejects.toMatchObject({ status: 422 });
    await service.updateConnection(
      appDb,
      fixture.tenantId,
      id,
      {
        schedule: { intervalMinutes: 120, timeZone: "Europe/Berlin" },
        authMethod: "password",
        user: "restow_backup",
        password: "s3cret-login",
      },
      ctx,
    );
    const [own] = await connectionsOf(box.id);
    expect(own?.schedule).toEqual({
      kind: "interval",
      intervalMinutes: 120,
      timeZone: "Europe/Berlin",
    });
    expect(own?.authMethod).toBe("password");
    expect(own?.credentialSecretId).toBeTruthy();
    // It left the machine's configuration: the job no longer backs it up.
    const sql = (await machineRow(box.id))?.config.sql;
    expect(sql?.enabled === true && JSON.stringify(sql.instances).includes("SQLEXPRESS")).toBe(
      false,
    );
    expect(JSON.stringify((await machineRow(box.id))?.config)).not.toContain("s3cret-login");

    // "Back up now" queues a run of the module for the machine's agent.
    await tenantTx(appDb, fixture.tenantId, (tx) =>
      sqlserver.syncSqlServerDatabasesTx(tx, box.id, new Date()),
    );
    const [erp] = await fixture.db
      .select()
      .from(databases)
      .where(and(eq(databases.connectionId, id), eq(databases.name, "ERP")));
    const queued = await runs.requestBackup(appDb, fixture.tenantId, erp?.id as string, ctx);
    const agent = { endpointId: box.id, tenantId: fixture.tenantId };
    const spec = await runs.agentFetchRun(appDb, agent, queued.id, "https://restow.example.test");
    expect(spec.connection).toMatchObject({
      engine: "sqlserver",
      instance: "SQLEXPRESS",
      authMethod: "password",
      user: "restow_backup",
      password: "s3cret-login",
      sql: {},
    });
    // The machine's own repository: no repository of the connection.
    expect(spec.repository).toBeNull();

    // The machine's sql run recorded the backups; the run of the module takes them over.
    const [sqlRun] = await fixture.db
      .insert(endpointRuns)
      .values({
        tenantId: fixture.tenantId,
        endpointId: box.id,
        kind: "sql",
        status: "succeeded",
        startedAt: new Date(),
      } as never)
      .returning();
    const [erpRow] = await fixture.db
      .select()
      .from(endpointSqlDatabases)
      .where(
        and(eq(endpointSqlDatabases.endpointId, box.id), eq(endpointSqlDatabases.database, "ERP")),
      );
    await fixture.db.insert(endpointSqlBackups).values({
      tenantId: fixture.tenantId,
      endpointId: box.id,
      databaseId: erpRow?.id as string,
      runId: sqlRun?.id as string,
      kind: "full",
      copyOnly: true,
      resticSnapshotId: "a".repeat(64),
      pathInSnapshot: "/C/ProgramData/Restow/data/staging/sql/SQLEXPRESS/ERP/ERP.bak",
      sha256: "b".repeat(64),
      firstLsn: "1000",
      lastLsn: "2000",
      databaseGuid: erpRow?.databaseGuid as string,
      familyGuid: erpRow?.familyGuid as string,
      backupStart: new Date(),
      backupFinish: new Date(),
      bytes: 4096,
    });
    await runs.agentFinishRun(appDb, agent, queued.id, {
      status: "succeeded",
      error: null,
      instance: null,
      backups: [],
      notes: [],
      targetOid: null,
      endpointRunId: sqlRun?.id,
    });
    const [done] = await fixture.db
      .select()
      .from(databaseRuns)
      .where(eq(databaseRuns.id, queued.id));
    expect(done?.status).toBe("succeeded");
    const linked = await fixture.db
      .select()
      .from(endpointSqlBackups)
      .where(eq(endpointSqlBackups.databaseRunId, queued.id));
    expect(linked).toHaveLength(1);

    // Its health check: an agent from 0.6.0 signs in with the SQL login over shared memory.
    const health = await import("./health.js");
    const task = await tenantTx(appDb, fixture.tenantId, (tx) =>
      health.planAgentHealthTask(tx, agent, ["db_runner_v1", "db_sqlserver_v1"], new Date()),
    );
    const plan = await health.agentFetchHealth(appDb, agent, task?.id as string);
    const check = plan.checks.find((candidate) => candidate.connectionId === id);
    expect(check?.intervalSeconds).toBeGreaterThanOrEqual(15 * 60);
    expect(check?.spec).toMatchObject({
      engine: "sqlserver",
      instance: "SQLEXPRESS",
      authMethod: "password",
      user: "restow_backup",
      password: "s3cret-login",
      purpose: "health",
    });
    const reported = await health.agentReportHealth(appDb, agent, task?.id as string, {
      samples: [
        {
          connectionId: id,
          at: new Date().toISOString(),
          result: {
            engine: "sqlserver",
            port: null,
            serverVersion: "16.0.4135.4",
            tls: {
              offered: null,
              used: false,
              fingerprintSha256: null,
              subject: null,
              issuer: null,
              notAfter: null,
            },
            login: "ok",
            error: null,
            health: {
              latencyMs: 840,
              startedAt: null,
              connectionsUsed: null,
              connectionsMax: null,
              systemIdentifier: null,
              serverUuid: null,
              serverId: null,
              datadir: null,
              databases: null,
            },
            durationMs: 840,
          },
        },
      ],
    });
    expect(reported.accepted).toBe(1);
    const [checked] = await fixture.db
      .select()
      .from(databaseHealthSamples)
      .where(eq(databaseHealthSamples.connectionId, id))
      .orderBy(databaseHealthSamples.at);
    expect(checked).toBeDefined();
    const last = (
      await fixture.db
        .select()
        .from(databaseHealthSamples)
        .where(eq(databaseHealthSamples.connectionId, id))
    ).at(-1);
    expect(last).toMatchObject({ okChecks: 1, latencyMs: 840 });

    // Restores stay on the machine's page; back to "with the job" there is no way.
    await expect(
      runs.requestRestore(appDb, fixture.tenantId, erp?.id as string, {} as never, ctx),
    ).rejects.toMatchObject({ status: 422 });

    // Signing in as the agent again forgets the login.
    await service.updateConnection(appDb, fixture.tenantId, id, { authMethod: "integrated" }, ctx);
    const [integrated] = await connectionsOf(box.id);
    expect(integrated?.authMethod).toBe("integrated");
    expect(integrated?.credentialSecretId).toBeNull();
  });

  it("moves the rest once at the api's start, per machine override too [DB-010]", async () => {
    const one = await machine(["SQLEXPRESS"]);
    const own = { ...SQL, databases: [{ name: "ERP" }], exclude: [] };
    const servers = await job([one.id], {});
    await fixture.db
      .update(backupJobMembers)
      .set({ overrides: { sql: own } as never })
      .where(eq(backupJobMembers.endpointId, one.id));
    const result = await sqlserver.convertSqlJobsAtStart(appDb, providerDb);
    expect(result.failed).toBe(0);
    expect(result.jobs).toBeGreaterThanOrEqual(1);
    const [row] = await connectionsOf(one.id);
    expect(row?.selection).toEqual({ mode: "selected", names: ["ERP"], exclude: [] });
    const [member] = await fixture.db
      .select()
      .from(backupJobMembers)
      .where(eq(backupJobMembers.endpointId, one.id));
    expect(member?.overrides.sql).toBeUndefined();
    expect((await machineRow(one.id))?.config.sql?.databases).toEqual([
      { instance: "SQLEXPRESS", name: "ERP" },
    ]);
    expect(servers.id).toBeTruthy();
    // Its connections are not probed: the inventory checks them.
    await expect(
      service.testStoredConnection(appDb, fixture.tenantId, row?.id as string, {
        actor,
        isProviderAdmin: false,
      }),
    ).rejects.toMatchObject({ status: 422 });
  });
});
