/**
 * SQL Server's native backup in the module "Databases" (docs/DATABASES.md 16 "D5 SQL Server").
 *
 * A backup job's `sql` settings (W2a) turn into connections, one per machine and instance of the
 * machine's SQL inventory, with the schedule "with the job". The machine's `config.sql`, which
 * the agent reads (agents 0.5.x too), is then made from these connections. A job keeps its `sql`
 * settings until every machine that has them on reported its instances; until then the machines
 * without an inventory keep backing up with the job's settings as before. The step runs at every
 * configuration sync of a job (saving it, adding machines), after a machine's SQL inventory and
 * once at the api's start.
 */
import {
  type SqlSettings,
  sqlServerConnectionName,
  sqlServerConnectionsOf,
  sqlSettingsOfConnections,
} from "@restow/core";
import {
  type BackupJob,
  backupJobMembers,
  backupJobs,
  databaseConnections,
  databases,
  endpointSqlDatabases,
  endpoints,
} from "@restow/db";
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { audit } from "../../lib/audit.js";
import type { DbExecutor, Transaction } from "../../lib/tenant-context.js";
import { DATABASE_AUDIT_ACTIONS } from "./constants.js";

export interface SqlJobConversion {
  /** Connections created now. */
  created: number;
  /** The job's and its members' `sql` settings are gone (every machine converted). */
  done: boolean;
  /** The job's settings after the step. */
  settings: BackupJob["settings"];
}

/** Turn a job's `sql` settings into connections, as far as its machines reported instances. */
export async function convertJobSqlTx(
  tx: Transaction,
  tenantId: string,
  job: Pick<BackupJob, "id" | "name" | "settings">,
  options: { now: Date; actor: string; keepJob?: boolean },
): Promise<SqlJobConversion> {
  const settings = job.settings ?? {};
  const members = await tx
    .select({
      id: backupJobMembers.id,
      endpointId: backupJobMembers.endpointId,
      overrides: backupJobMembers.overrides,
    })
    .from(backupJobMembers)
    .where(and(eq(backupJobMembers.tenantId, tenantId), eq(backupJobMembers.jobId, job.id)));
  const withSql = members.filter((member) => member.overrides?.sql !== undefined);
  if (settings.sql === undefined && withSql.length === 0) {
    return { created: 0, done: true, settings };
  }
  const ids = members.flatMap((member) => (member.endpointId ? [member.endpointId] : []));
  const machines =
    ids.length === 0
      ? []
      : await tx
          .select({
            id: endpoints.id,
            hostname: endpoints.hostname,
            os: endpoints.os,
            status: endpoints.status,
            settings: endpoints.settings,
          })
          .from(endpoints)
          .where(and(eq(endpoints.tenantId, tenantId), inArray(endpoints.id, ids)));
  const byId = new Map(machines.map((machine) => [machine.id, machine]));
  const taken = new Set(
    (
      await tx
        .select({ name: databaseConnections.name })
        .from(databaseConnections)
        .where(eq(databaseConnections.tenantId, tenantId))
    ).map((row) => row.name.toLowerCase()),
  );
  let created = 0;
  let done = true;
  const touched = new Set<string>();
  for (const member of members) {
    const machine = member.endpointId ? byId.get(member.endpointId) : undefined;
    if (machine?.os !== "windows" || machine.status !== "active") {
      continue;
    }
    // "Take over the instances" (keepJob) uses the given settings for every machine.
    const own = member.overrides?.sql !== undefined && !options.keepJob;
    const effective = (own ? member.overrides?.sql : settings.sql) as SqlSettings | undefined;
    if (!effective?.enabled) {
      continue;
    }
    const inventory = machine.settings.sqlInstances?.instances ?? [];
    if (inventory.length === 0) {
      // Nothing reported yet: the machine keeps the job's settings until it does.
      done = false;
      continue;
    }
    const drafts = sqlServerConnectionsOf(
      effective,
      inventory.map((instance) => instance.name),
    );
    for (const draft of drafts) {
      let name = sqlServerConnectionName(machine.hostname, draft.instance);
      for (let n = 2; taken.has(name.toLowerCase()); n++) {
        name = `${sqlServerConnectionName(machine.hostname, draft.instance)} (${n})`;
      }
      // A connection the machine has for this instance keeps its settings: they are edited in
      // the module from now on.
      const [row] = await tx
        .insert(databaseConnections)
        .values({
          tenantId,
          name,
          engine: "sqlserver",
          host: machine.hostname,
          instance: draft.instance,
          sqlOptions: draft.sqlOptions,
          executorKind: "agent",
          executorEndpointId: machine.id,
          authMethod: "integrated",
          mode: "backup",
          schedule: { kind: "job", jobId: job.id },
          selection: draft.selection,
          createdBy: options.actor,
          createdAt: options.now,
          updatedAt: options.now,
        })
        .onConflictDoNothing()
        .returning({ id: databaseConnections.id });
      if (!row) {
        // The machine has this instance's connection already.
        continue;
      }
      taken.add(name.toLowerCase());
      created++;
      touched.add(machine.id);
      await audit(tx, {
        tenantId,
        actor: options.actor,
        action: DATABASE_AUDIT_ACTIONS.connectionCreated,
        target: row.id,
        targetType: "database_connection",
        details: {
          engine: "sqlserver",
          instance: draft.instance,
          endpointId: machine.id,
          via: { job: { id: job.id, name: job.name } },
        },
      });
    }
  }
  for (const endpointId of touched) {
    await syncSqlServerDatabasesTx(tx, endpointId, options.now);
  }
  if (!done || options.keepJob) {
    return { created, done, settings };
  }
  const { sql: _moved, ...rest } = settings;
  if (settings.sql !== undefined) {
    await tx
      .update(backupJobs)
      .set({ settings: rest })
      .where(and(eq(backupJobs.tenantId, tenantId), eq(backupJobs.id, job.id)));
  }
  for (const member of withSql) {
    const { sql: _memberSql, ...overrides } = member.overrides ?? {};
    await tx.update(backupJobMembers).set({ overrides }).where(eq(backupJobMembers.id, member.id));
  }
  return { created, done, settings: rest };
}

/**
 * A machine's `config.sql` made from its connections "with the job" that are on; null when it
 * has none (the job's own settings then still apply).
 */
export async function sqlSettingsOfMachineTx(
  tx: DbExecutor,
  endpointId: string,
): Promise<SqlSettings | null> {
  const rows = await tx
    .select({
      instance: databaseConnections.instance,
      selection: databaseConnections.selection,
      sqlOptions: databaseConnections.sqlOptions,
    })
    .from(databaseConnections)
    .where(
      and(
        eq(databaseConnections.executorEndpointId, endpointId),
        isNotNull(databaseConnections.instance),
        eq(databaseConnections.enabled, true),
        // With the machine's job, whichever it is now: `jobId` names the job it came from.
        sql`${databaseConnections.schedule} ->> 'kind' = 'job'`,
      ),
    );
  if (rows.length === 0) {
    return null;
  }
  const known = new Map<string, string[]>();
  for (const row of await tx
    .select({ instance: endpointSqlDatabases.instance, name: endpointSqlDatabases.database })
    .from(endpointSqlDatabases)
    .where(
      and(eq(endpointSqlDatabases.endpointId, endpointId), isNull(endpointSqlDatabases.droppedAt)),
    )) {
    known.set(row.instance, [...(known.get(row.instance) ?? []), row.name]);
  }
  return sqlSettingsOfConnections(
    rows.map((row) => ({
      instance: row.instance as string,
      selection: row.selection,
      sqlOptions: row.sqlOptions ?? null,
    })),
    known,
  );
}

/** The job a machine is a member of, when its job has `sql` settings left to convert. */
export async function jobWithSqlOfMachineTx(
  tx: DbExecutor,
  tenantId: string,
  endpointId: string,
): Promise<Pick<BackupJob, "id" | "name" | "schedule" | "settings"> | null> {
  const [row] = await tx
    .select({
      id: backupJobs.id,
      name: backupJobs.name,
      schedule: backupJobs.schedule,
      settings: backupJobs.settings,
      overrides: backupJobMembers.overrides,
    })
    .from(backupJobMembers)
    .innerJoin(backupJobs, eq(backupJobs.id, backupJobMembers.jobId))
    .where(
      and(eq(backupJobMembers.tenantId, tenantId), eq(backupJobMembers.endpointId, endpointId)),
    )
    .limit(1);
  if (!row || (row.settings?.sql === undefined && row.overrides?.sql === undefined)) {
    return null;
  }
  return { id: row.id, name: row.name, schedule: row.schedule, settings: row.settings };
}

/**
 * Once at the api's start (D5): every job with `sql` settings left syncs its machines, which
 * turns the settings into connections as far as the machines reported their instances. A failure
 * leaves the job as it was; the step runs again at the next start, sync and inventory.
 */
export async function convertSqlJobsAtStart(
  db: DbExecutor,
  providerDb: DbExecutor,
  options: { now?: Date; onError?: (jobId: string, error: unknown) => void } = {},
): Promise<{ jobs: number; failed: number }> {
  const { withTenantTx } = await import("../../lib/tenant-context.js");
  const { syncEndpointConfigs } = await import("../backup-jobs/endpoint-sync.js");
  const { SYSTEM_ACTOR } = await import("../backup-jobs/service-types.js");
  const pending = await providerDb.execute(sql`
    SELECT DISTINCT j.id, j.tenant_id
      FROM backup_jobs j
      LEFT JOIN backup_job_members m ON m.job_id = j.id AND m.overrides ? 'sql'
     WHERE j.settings ? 'sql' OR m.id IS NOT NULL`);
  const rows = (pending as unknown as { rows?: { id: string; tenant_id: string }[] }).rows ?? [];
  let jobs = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      await withTenantTx(db, row.tenant_id, async (tx) => {
        const [job] = await tx
          .select({
            id: backupJobs.id,
            name: backupJobs.name,
            schedule: backupJobs.schedule,
            settings: backupJobs.settings,
          })
          .from(backupJobs)
          .where(eq(backupJobs.id, row.id))
          .limit(1);
        if (job) {
          await syncEndpointConfigs(tx, row.tenant_id, job, {
            actor: SYSTEM_ACTOR,
            now: options.now ?? new Date(),
          });
          jobs++;
        }
      });
    } catch (error) {
      failed++;
      options.onError?.(row.id, error);
    }
  }
  return { jobs, failed };
}

/**
 * After a connection "with the job" changed or went: the machine's `config.sql` is made again
 * from what is left (nothing left: the native backup stops on the machine).
 */
export async function resyncSqlMachineTx(
  tx: Transaction,
  tenantId: string,
  endpointId: string,
  options: { now: Date; actor: { userId: string | null; label: string; ip: string | null } },
): Promise<void> {
  const [row] = await tx
    .select({
      id: backupJobs.id,
      name: backupJobs.name,
      schedule: backupJobs.schedule,
      settings: backupJobs.settings,
    })
    .from(backupJobMembers)
    .innerJoin(backupJobs, eq(backupJobs.id, backupJobMembers.jobId))
    .where(
      and(eq(backupJobMembers.tenantId, tenantId), eq(backupJobMembers.endpointId, endpointId)),
    )
    .limit(1);
  if (!row) {
    return;
  }
  const { syncEndpointConfigs } = await import("../backup-jobs/endpoint-sync.js");
  await syncEndpointConfigs(tx, tenantId, row, {
    targetIds: [endpointId],
    actor: options.actor,
    now: options.now,
  });
}

/** The instance key of a native connection (3.3): the machine and the instance. */
export function sqlServerInstanceKey(endpointId: string, instance: string): string {
  return `sqlserver:${endpointId}:${instance.toLowerCase()}`;
}

/**
 * The databases of a machine's native connections as databases of the module (3.3): one per
 * database of the machine's SQL inventory (`endpoint_sql_databases`), known by its `family_guid`,
 * so a database dropped and created again under the same name is another one. tempdb never.
 */
export async function syncSqlServerDatabasesTx(
  tx: Transaction,
  endpointId: string,
  now: Date,
): Promise<void> {
  const { recordInstanceDatabasesTx } = await import("@restow/db");
  const connections = await tx
    .select({
      id: databaseConnections.id,
      tenantId: databaseConnections.tenantId,
      instance: databaseConnections.instance,
    })
    .from(databaseConnections)
    .where(
      and(
        eq(databaseConnections.executorEndpointId, endpointId),
        isNotNull(databaseConnections.instance),
      ),
    );
  if (connections.length === 0) {
    return;
  }
  const rows = await tx
    .select({
      instance: endpointSqlDatabases.instance,
      name: endpointSqlDatabases.database,
      familyGuid: endpointSqlDatabases.familyGuid,
      facts: endpointSqlDatabases.facts,
    })
    .from(endpointSqlDatabases)
    .where(
      and(eq(endpointSqlDatabases.endpointId, endpointId), isNull(endpointSqlDatabases.droppedAt)),
    );
  for (const connection of connections) {
    const instance = connection.instance as string;
    const key = sqlServerInstanceKey(endpointId, instance);
    const found = rows.filter(
      (row) =>
        row.instance.toLowerCase() === instance.toLowerCase() &&
        row.name.toLowerCase() !== "tempdb",
    );
    const ids = await recordInstanceDatabasesTx(
      tx,
      connection,
      key,
      found.map((row) => ({ name: row.name, oid: row.familyGuid })),
      now,
    );
    for (const row of found) {
      const id = ids.get(row.name);
      if (id && typeof row.facts.sizeBytes === "number") {
        await tx
          .update(databases)
          .set({ sizeBytes: row.facts.sizeBytes })
          .where(eq(databases.id, id));
      }
    }
    await tx
      .update(databaseConnections)
      .set({ instanceKey: key })
      .where(
        and(eq(databaseConnections.id, connection.id), isNull(databaseConnections.instanceKey)),
      );
  }
}

/** The staging folder is the machine's: every native connection of it takes the same one. */
export async function shareStagingDirTx(
  tx: Transaction,
  endpointId: string,
  stagingDir: string | null,
  now: Date,
): Promise<void> {
  const rows = await tx
    .select({ id: databaseConnections.id, sqlOptions: databaseConnections.sqlOptions })
    .from(databaseConnections)
    .where(
      and(
        eq(databaseConnections.executorEndpointId, endpointId),
        isNotNull(databaseConnections.instance),
      ),
    );
  for (const row of rows) {
    const next = { ...(row.sqlOptions ?? {}) };
    if (stagingDir === null) {
      delete next.stagingDir;
    } else {
      next.stagingDir = stagingDir;
    }
    await tx
      .update(databaseConnections)
      .set({ sqlOptions: Object.keys(next).length > 0 ? next : null, updatedAt: now })
      .where(eq(databaseConnections.id, row.id));
  }
}

/**
 * "Take over the instances" of a job's machines (D5): a connection "with the job" for every
 * instance a Windows member reported and has none for yet, with all its databases and the weekly
 * check of 0.5.0 (Sunday 03:00). The job itself keeps no SQL settings.
 */
export async function adoptJobInstancesTx(
  tx: Transaction,
  tenantId: string,
  job: Pick<BackupJob, "id" | "name" | "schedule" | "settings">,
  options: { now: Date; actor: { userId: string | null; label: string; ip: string | null } },
): Promise<number> {
  const { defaultSqlSettings } = await import("@restow/core");
  const result = await convertJobSqlTx(
    tx,
    tenantId,
    { ...job, settings: { ...job.settings, sql: { ...defaultSqlSettings(), enabled: true } } },
    { now: options.now, actor: options.actor.label, keepJob: true },
  );
  const { syncEndpointConfigs } = await import("../backup-jobs/endpoint-sync.js");
  await syncEndpointConfigs(tx, tenantId, job, { actor: options.actor, now: options.now });
  return result.created;
}
