import {
  currentThroughput,
  type Database,
  HEARTBEAT_FRESH_MS,
  type RunSamplePoint,
} from "@restow/db";
import { sql } from "drizzle-orm";
import type { CapacityMapCategory, CapacityMapSourceKind } from "./dto.js";
import type { MapCopyState, MapRun, MapServer, MapSourceCount } from "./model.js";

/**
 * What the capacity map reads. Every query reads all the viewer's tenants at once on the
 * installation pool (`providerDb`, which reads across tenants), restricted to their ids: the
 * map refreshes every few seconds and has to stay one query per kind of figure for hundreds of
 * tenants, where a transaction per tenant would be hundreds. Nothing here writes.
 */

/** A rate older than this is no current rate: the run has not reported for a while. */
export const RATE_STALE_MS = 60_000;

const ids = (tenantIds: readonly string[]) =>
  sql`array[${sql.join(
    tenantIds.map((id) => sql`${id}`),
    sql`, `,
  )}]::uuid[]`;

interface RunRow {
  source: "mail" | "endpoint" | "file_share" | "pve";
  id: string;
  tenant_id: string;
  kind: string;
  source_kind: string | null;
  subject_id: string | null;
  subject_name: string | null;
  storage_target: string | null;
  points: RunSamplePoint[] | null;
  pve_bps: string | number | null;
  pve_at: string | null;
}

/** The category a run is shown in: a backup writes, a restore and a check read. */
export function categoryOf(source: RunRow["source"], kind: string): CapacityMapCategory | null {
  switch (source) {
    case "mail":
      return kind === "backup"
        ? "backup"
        : kind === "restore"
          ? "restore"
          : kind === "verify"
            ? "check"
            : null;
    case "endpoint":
      if (kind === "backup" || kind === "sql") return "backup";
      if (kind === "restore" || kind === "sql_restore") return "restore";
      if (kind === "verify_sample" || kind === "sql_verify") return "check";
      return null;
    case "file_share":
      return kind === "backup" ? "backup" : kind === "restore" ? "restore" : null;
    case "pve":
      if (kind === "backup") return "backup";
      if (kind === "restore") return "restore";
      if (kind === "restore_test" || kind === "verify" || kind === "boot_test") return "check";
      return null;
  }
}

/** The current rate of a run from its newest measurements; null while unknown or stale. */
export function rateOf(
  row: Pick<RunRow, "points" | "pve_bps" | "pve_at">,
  now: number,
): number | null {
  if (row.pve_bps !== null && row.pve_bps !== undefined) {
    const at = row.pve_at ? Date.parse(row.pve_at) : Number.NaN;
    if (Number.isFinite(at) && now - at > RATE_STALE_MS) return null;
    const bps = Number(row.pve_bps);
    return Number.isFinite(bps) && bps >= 0 ? bps : null;
  }
  const points = row.points ?? [];
  const last = points[points.length - 1];
  if (!last || now - last[0] > RATE_STALE_MS) return null;
  return currentThroughput(points)?.processedBps ?? null;
}

/**
 * Every run going on now in these tenants (backups, restores and checks of mail, machines,
 * file shares and Proxmox VE guests), with the target it uses where the run names one and its
 * newest measurements. The target of a run that names none is the tenant's primary (service.ts).
 */
export async function readMapRuns(
  db: Database,
  tenantIds: readonly string[],
  now: number,
): Promise<(Omit<MapRun, "targetId"> & { targetId: string | null })[]> {
  if (tenantIds.length === 0) return [];
  const result = await db.execute(sql`
    select 'mail'::text as source, j.id, j.tenant_id, j.queue::text as kind,
           case when s.kind = 'imap' or po.kind = 'imap' then 'imap' else 'm365' end as source_kind,
           po.id as subject_id, coalesce(po.display_name, po.external_id) as subject_name,
           null::text as storage_target,
           jsonb_path_query_array(rs.points, '$[last - 7 to last]') as points,
           null::text as pve_bps, null::text as pve_at
      from jobs j
      left join protected_objects po on po.id = j.protected_object_id
      left join sources s on s.id = po.source_id
      left join run_samples rs on rs.job_id = j.id
     where j.tenant_id = any(${ids(tenantIds)}) and j.status = 'active'
       and j.queue in ('backup', 'restore', 'verify')
    union all
    select 'endpoint', r.id, r.tenant_id, r.kind::text, e.profile::text,
           e.id, coalesce(e.display_name, e.hostname), null,
           jsonb_path_query_array(rs.points, '$[last - 7 to last]'), null, null
      from endpoint_runs r
      join endpoints e on e.id = r.endpoint_id
      left join run_samples rs on rs.endpoint_run_id = r.id
     where r.tenant_id = any(${ids(tenantIds)}) and r.status = 'running'
    union all
    select 'file_share', f.id, f.tenant_id, f.kind, 'file_share',
           sh.id, sh.name, f.storage_target,
           jsonb_path_query_array(rs.points, '$[last - 7 to last]'), null, null
      from file_share_runs f
      join file_shares sh on sh.id = f.file_share_id
      left join run_samples rs on rs.file_share_run_id = f.id
     where f.tenant_id = any(${ids(tenantIds)}) and f.status in ('starting', 'running')
    union all
    select 'pve', p.id, p.tenant_id, p.kind, 'pve',
           g.id, coalesce(g.name, 'VM ' || g.vmid::text), p.storage_target,
           null, p.progress->>'bytesPerSecond', p.progress->>'at'
      from pve_runs p
      join pve_guests g on g.id = p.guest_id
     where p.tenant_id = any(${ids(tenantIds)}) and p.status = 'running'`);
  const runs: (Omit<MapRun, "targetId"> & { targetId: string | null })[] = [];
  for (const row of result.rows as unknown as RunRow[]) {
    const category = categoryOf(row.source, row.kind);
    if (category === null) continue;
    const sourceKind = (row.source_kind ?? "m365") as CapacityMapSourceKind;
    runs.push({
      id: row.id,
      tenantId: row.tenant_id,
      category,
      sourceKind,
      subject: {
        key: `${row.source}:${row.subject_id ?? row.id}`,
        name: row.subject_name ?? "",
      },
      targetId: row.storage_target,
      bps: rateOf(row, now),
    });
  }
  return runs;
}

/** How many sources of each kind every tenant protects. */
export async function readMapSources(
  db: Database,
  tenantIds: readonly string[],
): Promise<MapSourceCount[]> {
  if (tenantIds.length === 0) return [];
  const result = await db.execute(sql`
    select po.tenant_id, case when s.kind = 'imap' or po.kind = 'imap' then 'imap' else 'm365' end as kind,
           count(*)::int as count
      from protected_objects po
      left join sources s on s.id = po.source_id
     where po.tenant_id = any(${ids(tenantIds)}) and po.status = 'active'
     group by 1, 2
    union all
    select e.tenant_id, e.profile::text, count(*)::int
      from endpoints e
     where e.tenant_id = any(${ids(tenantIds)}) and e.status = 'active'
     group by 1, 2
    union all
    select f.tenant_id, 'file_share', count(*)::int
      from file_shares f
     where f.tenant_id = any(${ids(tenantIds)})
     group by 1
    union all
    select g.tenant_id, 'pve', count(*)::int
      from pve_guests g
     where g.tenant_id = any(${ids(tenantIds)}) and g.job_id is not null
     group by 1`);
  return (result.rows as unknown as { tenant_id: string; kind: string; count: number }[]).map(
    (row) => ({
      tenantId: row.tenant_id,
      kind: row.kind as CapacityMapSourceKind,
      count: Number(row.count),
    }),
  );
}

export interface MapTargetRow {
  id: string;
  tenantId: string;
  name: string;
  kind: "local" | "s3" | "node" | "installation_default";
  role: "primary" | "copy";
  status: "unverified" | "ok" | "error";
  bytesUsed: number;
}

/** The tenants' own storage targets (their primary and copies; never a previous one). */
export async function readMapTargets(
  db: Database,
  tenantIds: readonly string[],
): Promise<MapTargetRow[]> {
  if (tenantIds.length === 0) return [];
  const result = await db.execute(sql`
    select id, tenant_id, name, kind::text, role::text, status::text, coalesce(bytes_used, 0) as bytes_used
      from storage_targets
     where tenant_id = any(${ids(tenantIds)}) and role in ('primary', 'copy')`);
  return (
    result.rows as unknown as {
      id: string;
      tenant_id: string;
      name: string;
      kind: MapTargetRow["kind"];
      role: MapTargetRow["role"];
      status: MapTargetRow["status"];
      bytes_used: string | number;
    }[]
  ).map((row) => ({
    id: row.id,
    tenantId: row.tenant_id,
    name: row.name,
    kind: row.kind,
    role: row.role,
    status: row.status,
    bytesUsed: Number(row.bytes_used),
  }));
}

/** The state of the repository copies, per copy target. */
export async function readMapCopies(
  db: Database,
  tenantIds: readonly string[],
): Promise<Map<string, MapCopyState>> {
  const copies = new Map<string, MapCopyState>();
  if (tenantIds.length === 0) return copies;
  const result = await db.execute(sql`
    select target_id, state, count(*)::int as count
      from repository_copies
     where tenant_id = any(${ids(tenantIds)})
     group by 1, 2`);
  for (const row of result.rows as unknown as {
    target_id: string;
    state: string;
    count: number;
  }[]) {
    const entry = copies.get(row.target_id) ?? { current: 0, behind: 0, failed: 0, pending: 0 };
    if (
      row.state === "current" ||
      row.state === "behind" ||
      row.state === "failed" ||
      row.state === "pending"
    ) {
      entry[row.state] += Number(row.count);
    }
    copies.set(row.target_id, entry);
  }
  return copies;
}

/** What the host reports with a worker's heartbeat (apps/worker host-metrics.ts). */
interface HostDetails {
  host?: {
    cpus?: number;
    cpuBusy?: number;
    load1?: number;
    memTotal?: number;
    memAvailable?: number;
  };
  concurrency?: number;
}

/**
 * The server column: the workers that answered within the heartbeat's freshness, the load of
 * their hosts (the highest), the places they offer and the jobs of these tenants waiting for one.
 */
export async function readMapServer(
  db: Database,
  tenantIds: readonly string[],
): Promise<MapServer> {
  const beats = await db.execute(sql`
    select details from service_heartbeats
     where role = 'worker' and beat_at > now() - (${HEARTBEAT_FRESH_MS}::int * interval '1 millisecond')`);
  let cpu: number | null = null;
  let memory: number | null = null;
  let slots: number | null = null;
  const rows = beats.rows as unknown as { details: HostDetails | null }[];
  for (const { details } of rows) {
    const host = details?.host;
    // How busy the CPUs were (0.6.3). A worker before 0.6.3, or one that just started, reports
    // only the load average, which counts the processes waiting for a disk or the network too:
    // it stands in until the busy share arrives.
    if (typeof host?.cpuBusy === "number") {
      cpu = Math.max(cpu ?? 0, Math.min(100, host.cpuBusy));
    } else if (host?.cpus && host.load1 !== undefined) {
      cpu = Math.max(cpu ?? 0, Math.min(100, (host.load1 / host.cpus) * 100));
    }
    if (host?.memTotal && host.memAvailable !== undefined) {
      memory = Math.max(memory ?? 0, ((host.memTotal - host.memAvailable) / host.memTotal) * 100);
    }
    if (typeof details?.concurrency === "number") {
      slots = (slots ?? 0) + details.concurrency;
    }
  }
  let waiting = 0;
  let oldestWaitMs: number | null = null;
  if (tenantIds.length > 0) {
    const queued = await db.execute(sql`
      select count(*)::int as count,
             extract(epoch from now() - min(created_at)) * 1000 as oldest_ms
        from jobs
       where tenant_id = any(${ids(tenantIds)}) and status = 'queued'
         and queue in ('backup', 'restore', 'verify')`);
    const row = (
      queued.rows as unknown as { count: number; oldest_ms: string | number | null }[]
    )[0];
    waiting = Number(row?.count ?? 0);
    oldestWaitMs =
      row?.oldest_ms === null || row?.oldest_ms === undefined ? null : Number(row.oldest_ms);
  }
  return {
    cpuPercent: cpu === null ? null : Math.round(cpu),
    memoryPercent: memory === null ? null : Math.round(memory),
    slots,
    workers: rows.length,
    waiting,
    oldestWaitMs,
  };
}

/** How far back the tenant picker looks for failed backups. */
export const FAILING_WINDOW_HOURS = 48;

/**
 * Per tenant, the backed-up objects (mailboxes and sites, machines, shares, Proxmox VE guests)
 * whose latest finished backup in the last {@link FAILING_WINDOW_HOURS} hours failed: a later
 * success clears it. Read with the structure, at most once a minute.
 */
export async function readMapFailing(
  db: Database,
  tenantIds: readonly string[],
): Promise<Map<string, number>> {
  const failing = new Map<string, number>();
  if (tenantIds.length === 0) return failing;
  const since = sql`now() - (${FAILING_WINDOW_HOURS}::int * interval '1 hour')`;
  const result = await db.execute(sql`
    select tenant_id::text as tenant_id, count(*)::int as failing from (
      (select distinct on (protected_object_id) tenant_id, status::text = 'failed' as failed
         from jobs
        where tenant_id = any(${ids(tenantIds)}) and queue = 'backup'
          and status in ('completed', 'failed') and created_at > ${since}
          and protected_object_id is not null
        order by protected_object_id, created_at desc)
      union all
      (select distinct on (endpoint_id) tenant_id, status::text = 'failed'
         from endpoint_runs
        where tenant_id = any(${ids(tenantIds)}) and kind = 'backup'
          and status in ('succeeded', 'partial', 'failed') and created_at > ${since}
        order by endpoint_id, created_at desc)
      union all
      (select distinct on (file_share_id) tenant_id, status = 'failed'
         from file_share_runs
        where tenant_id = any(${ids(tenantIds)}) and kind = 'backup'
          and status in ('succeeded', 'warning', 'failed') and created_at > ${since}
        order by file_share_id, created_at desc)
      union all
      (select distinct on (guest_id) tenant_id, status = 'failed'
         from pve_runs
        where tenant_id = any(${ids(tenantIds)}) and kind = 'backup'
          and status in ('succeeded', 'failed') and created_at > ${since}
        order by guest_id, created_at desc)
    ) latest
     where failed
     group by tenant_id`);
  for (const row of result.rows as unknown as { tenant_id: string; failing: number }[]) {
    failing.set(row.tenant_id, Number(row.failing));
  }
  return failing;
}
