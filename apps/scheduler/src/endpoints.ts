// Endpoint backup jobs (docs/AGENT.md): the scheduler decides which endpoints
// are due for server-side work and hands one job per endpoint and kind to the
// worker. It does not run restic itself.
//
//   endpoint-retention  every endpoint once a day: restic forget --prune
//   endpoint-check      every endpoint once a week: restic check, a slice of the data
//   endpoint-verify     every new good backup that has samples but no server-side restore test
//   endpoint-monitor    every five minutes: silent endpoints, failed runs, failed tests, alerts
//   endpoint-removal    every removed machine whose backups are due for deletion (#65)
//   endpoint-baremetal-check  the newest whole machine snapshot of a Linux machine without a
//                       stage 1 report (docs/BAREMETAL.md 12.1); the finish of the run queues it
//                       at once, this catches up the ones that did not get queued
//   endpoint-recovery-iso  every six hours, one for the installation: the recovery ISO of its
//                       release, its rebuilds and the download (docs/BAREMETAL.md 26.13); the
//                       first pass right after the start
//   endpoint-node-installer  not scheduled: the api queues it when an administrator asks for
//                       the storage node's installer ISO on this instance (docs/STORAGE-NODE.md 9.1)
//   endpoint-storage-drill  every hour, one for the installation: the reading emergency drills
//                       that are due (docs/STORAGE-NODE.md 13); the api queues it at once when an
//                       administrator asks for a drill
//
// What is due comes from the endpoint rows themselves (last_retention_at,
// last_check_at, the reports), so a restart or a second scheduler decides the
// same. pg-boss' own singleton keys keep a job from being queued twice, and
// `singletonSeconds` spaces the retries of an endpoint whose job keeps failing,
// so a broken repository is tried every hour, not on every tick.

import {
  ENDPOINT_JOB_INTERVALS_MS,
  ENDPOINT_QUEUE_SETTINGS,
  ENDPOINT_QUEUES,
  endpointSingletonKey,
} from "@restow/core";
import type { Pool } from "pg";
import type PgBoss from "pg-boss";
import { errorMessage, logger } from "./logger.js";

const HOUR_SECONDS = 60 * 60;
const REMOVAL_SPACING_SECONDS = 15 * 60;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface EndpointJobCounts {
  readonly retention: number;
  readonly check: number;
  readonly verify: number;
  readonly monitor: number;
  readonly removal: number;
  readonly baremetalCheck: number;
  readonly recoveryIso: number;
  readonly storageDrill: number;
}

/** The pg-boss options of an endpoint queue (settings shared with the worker, @restow/core). */
export const ENDPOINT_QUEUE_OPTIONS: Record<string, PgBoss.Queue> = Object.fromEntries(
  Object.values(ENDPOINT_QUEUE_SETTINGS).map((settings) => [settings.name, { ...settings }]),
);

interface DueRow {
  id: string;
  tenant_id: string;
}

export class EndpointJobPlanner {
  private lastPlanned = 0;

  constructor(
    private readonly pools: { readonly installation: Pool },
    private readonly boss: PgBoss,
    /** How often a planning pass runs; the tick loop is more frequent. */
    private readonly intervalMs = 60_000,
    private readonly retentionEveryMs = DAY_MS,
    private readonly checkEveryMs = 7 * DAY_MS,
  ) {}

  /** The endpoints whose retention, check or restore test is due. */
  async due(now: Date): Promise<{
    retention: DueRow[];
    check: DueRow[];
    verify: DueRow[];
    removal: DueRow[];
    baremetalCheck: DueRow[];
  }> {
    const retentionBefore = new Date(now.getTime() - this.retentionEveryMs);
    const checkBefore = new Date(now.getTime() - this.checkEveryMs);
    const base = `
      FROM endpoints e
      JOIN tenants t ON t.id = e.tenant_id
     WHERE t.status = 'active'
       AND e.last_snapshot_id IS NOT NULL`;
    const retention = await this.pools.installation.query<DueRow>(
      `SELECT e.id, e.tenant_id ${base}
          AND e.status = 'active'
          AND (e.last_retention_at IS NULL OR e.last_retention_at < $1)
        ORDER BY e.last_retention_at NULLS FIRST LIMIT 200`,
      [retentionBefore],
    );
    // A removed machine's repository is checked no more: it is on its way out.
    const check = await this.pools.installation.query<DueRow>(
      `SELECT e.id, e.tenant_id ${base}
          AND e.removed_at IS NULL
          AND (e.last_check_at IS NULL OR e.last_check_at < $1)
        ORDER BY e.last_check_at NULLS FIRST LIMIT 200`,
      [checkBefore],
    );
    const verify = await this.pools.installation.query<DueRow>(
      `SELECT e.id, e.tenant_id ${base}
          AND e.status = 'active'
          AND EXISTS (SELECT 1 FROM endpoint_samples s
                       WHERE s.endpoint_id = e.id AND s.snapshot_id = e.last_snapshot_id)
          AND NOT EXISTS (SELECT 1 FROM endpoint_reports r
                           WHERE r.endpoint_id = e.id AND r.kind = 'restore_test'
                             AND r.origin = 'server' AND r.snapshot_id = e.last_snapshot_id)
        ORDER BY e.last_success_at LIMIT 200`,
    );
    // Through endpoints_removal_due_idx: only the removals that are due.
    const removal = await this.pools.installation.query<DueRow>(
      `SELECT e.id, e.tenant_id
         FROM endpoints e
         JOIN tenants t ON t.id = e.tenant_id
        WHERE t.status = 'active'
          AND e.removal_due_at IS NOT NULL AND e.removal_due_at <= $1
        ORDER BY e.removal_due_at LIMIT 200`,
      [now],
    );
    // The newest run with a layout (by start) must have a stage 1 report for its snapshot.
    const baremetalCheck = await this.pools.installation.query<DueRow>(
      `SELECT e.id, e.tenant_id ${base}
          AND e.status = 'active'
          AND e.os = 'linux'
          AND EXISTS (
            SELECT 1
              FROM LATERAL (SELECT r.snapshot_id FROM endpoint_runs r
                             WHERE r.endpoint_id = e.id AND r.layout_id IS NOT NULL
                             ORDER BY r.started_at DESC LIMIT 1) latest
             WHERE latest.snapshot_id IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM endpoint_reports rep
                                WHERE rep.endpoint_id = e.id AND rep.kind = 'baremetal_check'
                                  AND rep.snapshot_id = latest.snapshot_id))
        ORDER BY e.last_success_at LIMIT 200`,
    );
    return {
      retention: retention.rows,
      check: check.rows,
      verify: verify.rows,
      removal: removal.rows,
      baremetalCheck: baremetalCheck.rows,
    };
  }

  private async send(
    queue: (typeof ENDPOINT_QUEUES)[keyof typeof ENDPOINT_QUEUES],
    row: DueRow,
    spacingSeconds: number,
  ): Promise<boolean> {
    const id = await this.boss.send(
      queue,
      { tenantId: row.tenant_id, endpointId: row.id },
      { singletonKey: endpointSingletonKey(queue, row.id), singletonSeconds: spacingSeconds },
    );
    return id !== null;
  }

  /** One planning pass; it does nothing if the last one was less than `intervalMs` ago. */
  async plan(now: Date): Promise<EndpointJobCounts | null> {
    if (now.getTime() - this.lastPlanned < this.intervalMs) {
      return null;
    }
    this.lastPlanned = now.getTime();
    const counts = {
      retention: 0,
      check: 0,
      verify: 0,
      monitor: 0,
      removal: 0,
      baremetalCheck: 0,
      recoveryIso: 0,
      storageDrill: 0,
    };
    try {
      const due = await this.due(now);
      for (const row of due.retention) {
        if (await this.send(ENDPOINT_QUEUES.retention, row, HOUR_SECONDS)) counts.retention++;
      }
      for (const row of due.check) {
        if (await this.send(ENDPOINT_QUEUES.check, row, HOUR_SECONDS)) counts.check++;
      }
      for (const row of due.verify) {
        if (await this.send(ENDPOINT_QUEUES.verify, row, HOUR_SECONDS)) counts.verify++;
      }
      for (const row of due.baremetalCheck) {
        if (await this.send(ENDPOINT_QUEUES.baremetalCheck, row, HOUR_SECONDS))
          counts.baremetalCheck++;
      }
      for (const row of due.removal) {
        // A failing deletion is retried every quarter of an hour, not on every pass.
        if (await this.send(ENDPOINT_QUEUES.removal, row, REMOVAL_SPACING_SECONDS))
          counts.removal++;
      }
      const monitor = await this.boss.send(
        ENDPOINT_QUEUES.monitor,
        {},
        { singletonKey: ENDPOINT_QUEUES.monitor, singletonSeconds: 4 * 60 },
      );
      if (monitor !== null) counts.monitor++;
      // One pass for the installation every six hours (singletonSeconds spaces them; a failed
      // download is retried by the queue itself, a cut-off one continues where it stopped).
      const recoveryIso = await this.boss.send(
        ENDPOINT_QUEUES.recoveryIso,
        {},
        {
          singletonKey: ENDPOINT_QUEUES.recoveryIso,
          singletonSeconds: ENDPOINT_JOB_INTERVALS_MS.recoveryIso / 1000,
        },
      );
      if (recoveryIso !== null) counts.recoveryIso++;
      // The reading emergency drills: one pass an hour runs those that are due.
      const storageDrill = await this.boss.send(
        ENDPOINT_QUEUES.storageDrill,
        {},
        {
          singletonKey: ENDPOINT_QUEUES.storageDrill,
          singletonSeconds: ENDPOINT_JOB_INTERVALS_MS.storageDrill / 1000,
        },
      );
      if (storageDrill !== null) counts.storageDrill++;
    } catch (error) {
      logger.error("planning endpoint jobs failed", { err: errorMessage(error) });
    }
    return counts;
  }
}
