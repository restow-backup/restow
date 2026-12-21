/**
 * Jobs a killed worker left active (reconcile.ts, #46), against the real schema and
 * pg-boss: an orphan goes back to its queue with its attempt given back and its row
 * queued; a row pg-boss no longer has active takes pg-boss' state; a job a live worker
 * may be running is left alone. In restore mode a job of the restored dump is cancelled instead,
 * an archive backfill and a restore with their cursor entries too. Runs when
 * RESTOW_TEST_DATABASE_URL is set.
 */
import { createDb } from "@restow/db";
import { runMigrations } from "@restow/db/migrate";
import PgBoss from "pg-boss";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PgStreamStore } from "./archive-capture/streams.js";
import type { CaptureStream } from "./archive-capture/ways.js";
import { reconcileJobs, reconcileJobsOnce } from "./reconcile.js";
import { RestoreModeJobHold } from "./restore-mode.js";
import { dropTestDatabase, ignoreTerminatedConnection } from "./testing/database.js";

const adminUrl = process.env.RESTOW_TEST_DATABASE_URL;
const TEST_DB = "restow_worker_reconcile_test";

const noopLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child() {
    return this;
  },
};

describe.skipIf(!adminUrl)("reconciling jobs a stopped worker left behind", () => {
  let boss: PgBoss;
  let db: ReturnType<typeof createDb>;
  let tenantId: string;

  const q = async <R extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
    (await db.$client.query<R>(text, values)).rows;

  beforeAll(async () => {
    const admin = createDb(adminUrl as string);
    await admin.$client.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
    await admin.$client.query(`CREATE DATABASE ${TEST_DB}`);
    await admin.$client.end();
    const url = new URL(adminUrl as string);
    url.pathname = `/${TEST_DB}`;
    await runMigrations(url.toString());
    db = createDb(url.toString());
    db.$client.on("error", ignoreTerminatedConnection);
    boss = new PgBoss({ connectionString: url.toString(), schedule: false, supervise: false });
    boss.on("error", ignoreTerminatedConnection);
    await boss.start();
    await boss.createQueue("backup", { name: "backup", retryLimit: 5, retryDelay: 60 });
    await boss.createQueue("archive", { name: "archive", retryLimit: 5, retryDelay: 60 });
    await boss.createQueue("restore", { name: "restore", retryLimit: 5, retryDelay: 60 });
    const [provider] = await q<{ id: string }>(
      "INSERT INTO providers (name) VALUES ('p') RETURNING id",
    );
    const [tenant] = await q<{ id: string }>(
      "INSERT INTO tenants (provider_id, name, slug) VALUES ($1, 'Contoso', 'contoso') RETURNING id",
      [provider?.id],
    );
    tenantId = tenant?.id ?? "";
  }, 60_000);

  afterAll(async () => {
    await boss?.stop({ graceful: false, wait: true });
    await db?.$client.end();
    await dropTestDatabase(adminUrl as string, TEST_DB);
  });

  beforeEach(async () => {
    await q("DELETE FROM jobs");
    await q("DELETE FROM service_heartbeats");
    await q("DELETE FROM pgboss.job");
  });

  /** A backup the way a worker runs it: pg-boss active, its row active, started `minutesAgo`. */
  async function running(minutesAgo: number, retryCount = 0) {
    const bossId = await boss.send("backup", { n: minutesAgo });
    const [job] = await boss.fetch("backup");
    expect(job?.id).toBe(bossId);
    await q(
      "UPDATE pgboss.job SET started_on = now() - make_interval(mins => $2), retry_count = $3 WHERE id = $1",
      [bossId, minutesAgo, retryCount],
    );
    const [row] = await q<{ id: string }>(
      `INSERT INTO jobs (tenant_id, queue, status, pg_boss_job_id, started_at, updated_at)
       VALUES ($1, 'backup', 'active', $2, now() - make_interval(mins => $3), now() - make_interval(mins => $3))
       RETURNING id`,
      [tenantId, bossId, minutesAgo],
    );
    return { bossId: bossId as string, jobId: row?.id ?? "" };
  }

  async function liveWorker(startedMinutesAgo: number) {
    await q(
      `INSERT INTO service_heartbeats (role, instance_id, version, started_at, beat_at)
       VALUES ('worker', gen_random_uuid()::text, '0.4.0', now() - make_interval(mins => $1), now())`,
      [startedMinutesAgo],
    );
  }

  const bossJob = async (id: string) =>
    (
      await q<{ state: string; retry_count: number; retry_limit: number }>(
        "SELECT state::text AS state, retry_count, retry_limit FROM pgboss.job WHERE id = $1",
        [id],
      )
    )[0];
  const jobRow = async (id: string) =>
    (
      await q<{ status: string; failure: Record<string, unknown> | null; cursor: unknown }>(
        "SELECT status::text AS status, failure, cursor FROM jobs WHERE id = $1",
        [id],
      )
    )[0];

  it("puts an orphan back into its queue with its attempt, and leaves a live worker's job alone", async () => {
    const orphan = await running(30, 2);
    const fresh = await running(1);
    // This worker started 5 minutes ago and is the only live one.
    await liveWorker(5);
    const summary = await reconcileJobs(db, {
      now: new Date(),
      selfStartedAt: new Date(),
      logger: noopLogger as never,
    });
    expect(summary).toEqual({ requeued: 1, settled: 0 });
    expect(await bossJob(orphan.bossId)).toMatchObject({
      state: "retry",
      retry_count: 1,
      retry_limit: 5,
    });
    expect(await jobRow(orphan.jobId)).toMatchObject({
      status: "queued",
      failure: {
        code: "job.interrupted",
        params: expect.objectContaining({ reason: "shutdown", final: "no" }),
      },
    });
    expect((await bossJob(fresh.bossId))?.state).toBe("active");
    expect((await jobRow(fresh.jobId))?.status).toBe("active");
    // The orphan is handed out again at once.
    const [again] = await boss.fetch("backup");
    expect(again?.id).toBe(orphan.bossId);
  });

  it("leaves everything alone while a worker that started before the job is alive", async () => {
    const job = await running(30);
    await liveWorker(60);
    const summary = await reconcileJobs(db, {
      now: new Date(),
      selfStartedAt: new Date(),
      logger: noopLogger as never,
    });
    expect(summary).toEqual({ requeued: 0, settled: 0 });
    expect((await bossJob(job.bossId))?.state).toBe("active");
  });

  it("gives a row pg-boss no longer has active the state pg-boss has", async () => {
    const retrying = await running(30);
    const lost = await running(30);
    // pg-boss expired one into a retry and failed the other for good.
    await q("UPDATE pgboss.job SET state = 'retry' WHERE id = $1", [retrying.bossId]);
    await q("UPDATE pgboss.job SET state = 'failed' WHERE id = $1", [lost.bossId]);
    await q("UPDATE jobs SET cursor = '{\"page\": 4}'::jsonb WHERE id IN ($1, $2)", [
      retrying.jobId,
      lost.jobId,
    ]);
    await liveWorker(60);
    const finished: { tenantId: string; id: string; status: string; completedAt: Date | null }[] =
      [];
    const summary = await reconcileJobs(db, {
      now: new Date(),
      selfStartedAt: new Date(),
      logger: noopLogger as never,
      onJobFinished: async (tenant, job) => {
        finished.push({ tenantId: tenant, ...job });
      },
    });
    expect(summary).toEqual({ requeued: 0, settled: 2 });
    expect(await jobRow(retrying.jobId)).toMatchObject({
      status: "queued",
      failure: { code: "job.interrupted", params: expect.objectContaining({ final: "no" }) },
      cursor: { page: 4 },
    });
    expect(await jobRow(lost.jobId)).toMatchObject({
      status: "failed",
      failure: { code: "job.interrupted", params: expect.objectContaining({ final: "yes" }) },
      cursor: null,
    });
    // Only the job that ended is announced (job.failed webhook, bell), like a worker's own.
    expect(finished).toEqual([
      expect.objectContaining({
        tenantId,
        id: lost.jobId,
        status: "failed",
        completedAt: expect.any(Date),
      }),
    ]);
  });

  /** A backup waiting in its queue: pg-boss `created`, its row `queued`, last touched `minutesAgo`. */
  async function waiting(minutesAgo: number) {
    const bossId = await boss.send("backup", { waiting: minutesAgo });
    const [row] = await q<{ id: string }>(
      `INSERT INTO jobs (tenant_id, queue, status, pg_boss_job_id, updated_at)
       VALUES ($1, 'backup', 'queued', $2, now() - make_interval(mins => $3))
       RETURNING id`,
      [tenantId, bossId, minutesAgo],
    );
    return { bossId: bossId as string, jobId: row?.id ?? "" };
  }

  it("ends a waiting row whose pg-boss job is gone, and leaves the ones that can still run", async () => {
    const gone = await waiting(30);
    const failed = await waiting(30);
    const stillWaiting = await waiting(30);
    const retrying = await waiting(30);
    const justQueued = await waiting(0);
    // pg-boss dropped one at the end of its retention and failed another; one waits for a retry.
    await q("DELETE FROM pgboss.job WHERE id = $1", [gone.bossId]);
    await q("UPDATE pgboss.job SET state = 'failed' WHERE id = $1", [failed.bossId]);
    await q("UPDATE pgboss.job SET state = 'retry' WHERE id = $1", [retrying.bossId]);
    // A row whose job vanished a moment ago is left to the next pass.
    await q("DELETE FROM pgboss.job WHERE id = $1", [justQueued.bossId]);
    await q("UPDATE jobs SET cursor = '{\"page\": 2}'::jsonb WHERE id = $1", [gone.jobId]);
    await liveWorker(60);
    const finished: { tenantId: string; id: string; status: string }[] = [];
    const summary = await reconcileJobs(db, {
      now: new Date(),
      selfStartedAt: new Date(),
      logger: noopLogger as never,
      onJobFinished: async (tenant, job) => {
        finished.push({ tenantId: tenant, ...job });
      },
    });
    expect(summary).toEqual({ requeued: 0, settled: 0, dropped: 2 });
    for (const id of [gone.jobId, failed.jobId]) {
      expect(await jobRow(id)).toMatchObject({
        status: "failed",
        failure: { code: "job.dropped", params: expect.objectContaining({ queue: "backup" }) },
        cursor: null,
      });
    }
    expect((await jobRow(stillWaiting.jobId))?.status).toBe("queued");
    expect((await jobRow(retrying.jobId))?.status).toBe("queued");
    expect((await jobRow(justQueued.jobId))?.status).toBe("queued");
    // Announced like a job a worker ended (job.failed webhook, bell, notification rules).
    expect(finished.map((job) => job.id).sort()).toEqual([gone.jobId, failed.jobId].sort());
    expect(finished.every((job) => job.tenantId === tenantId && job.status === "failed")).toBe(
      true,
    );
    // The next pass finds nothing more.
    expect(
      await reconcileJobs(db, {
        now: new Date(),
        selfStartedAt: new Date(),
        logger: noopLogger as never,
      }),
    ).toEqual({ requeued: 0, settled: 0 });
  });

  it("runs the pass in one worker at a time", async () => {
    const orphan = await running(30);
    await liveWorker(5);
    const options = { now: new Date(), selfStartedAt: new Date(), logger: noopLogger as never };
    // Another worker holds the pass: this one skips it and changes nothing.
    const other = await db.$client.connect();
    try {
      const lock = "SELECT pg_try_advisory_lock(x'72636e31'::int) AS locked";
      expect((await other.query<{ locked: boolean }>(lock)).rows[0]?.locked).toBe(true);
      expect(await reconcileJobsOnce(db, options)).toBeNull();
      expect((await bossJob(orphan.bossId))?.state).toBe("active");
      await other.query("SELECT pg_advisory_unlock(x'72636e31'::int)");
    } finally {
      other.release();
    }
    expect(await reconcileJobsOnce(db, options)).toEqual({ requeued: 1, settled: 0 });
    // Released again: the next pass may run.
    expect(await reconcileJobsOnce(db, options)).toEqual({ requeued: 0, settled: 0 });
  });

  it("finds the active and the waiting rows through their partial indexes, not by reading every job", async () => {
    const plan = async (query: string) => {
      const client = await db.$client.connect();
      try {
        await client.query("BEGIN");
        // The table is tiny here: make the planner show which index it can use.
        await client.query("SET LOCAL enable_seqscan = off");
        const { rows } = await client.query<{ "QUERY PLAN": string }>(`EXPLAIN ${query}`);
        await client.query("ROLLBACK");
        return rows.map((row) => row["QUERY PLAN"]).join("\n");
      } finally {
        client.release();
      }
    };
    expect(
      await plan(
        "UPDATE jobs SET status = 'queued' WHERE pg_boss_job_id = 'x' AND status = 'active'",
      ),
    ).toContain("jobs_active_boss_idx");
    expect(
      await plan(
        "SELECT id FROM jobs j WHERE j.status = 'active' AND j.pg_boss_job_id IS NOT NULL AND j.updated_at < now()",
      ),
    ).toContain("jobs_active_boss_idx");
    expect(
      await plan(
        "SELECT id FROM jobs j WHERE j.status = 'queued' AND j.pg_boss_job_id IS NOT NULL AND j.updated_at < now()",
      ),
    ).toContain("jobs_queued_boss_idx");
  });

  it("cancels an orphan from before restore mode instead of putting it back (a restored dump)", async () => {
    const orphan = await running(30, 0);
    await liveWorker(5);
    const activatedAt = new Date();
    const hold = new RestoreModeJobHold(
      db,
      async () => ({
        active: true,
        id: "rm",
        activatedAt,
        holdJobsBefore: activatedAt,
        keepUnknownBefore: null,
      }),
      noopLogger as never,
    );
    const summary = await reconcileJobs(db, {
      now: new Date(),
      selfStartedAt: new Date(),
      logger: noopLogger as never,
      hold,
    });
    expect(summary).toEqual({ requeued: 0, settled: 0, held: 1 });
    expect((await bossJob(orphan.bossId))?.state).toBe("cancelled");
    expect(await jobRow(orphan.jobId)).toMatchObject({
      status: "cancelled",
      failure: { code: "job.restore_mode_hold" },
    });
    // A job created after restore mode began is not held.
    expect(await hold.holds(new Date(activatedAt.getTime() + 1000))).toBeNull();
  });

  it("holds an archive backfill and a restore of the dump: their cursor entries go, a fresh backfill may be queued", async () => {
    const [object] = await q<{ id: string }>(
      `WITH s AS (INSERT INTO sources (tenant_id, kind, name, config) VALUES ($1, 'imap', 'IMAP', '{}') RETURNING id)
       INSERT INTO protected_objects (tenant_id, source_id, kind, external_id, display_name)
       SELECT $1, id, 'mailbox', 'alice@example.test', 'Alice' FROM s RETURNING id`,
      [tenantId],
    );
    const objectId = object?.id ?? "";
    const createdOn = new Date(Date.now() - 60 * 60_000);
    const activatedAt = new Date();
    const hold = new RestoreModeJobHold(
      db,
      async () => ({
        active: true,
        id: "rm",
        activatedAt,
        holdJobsBefore: activatedAt,
        keepUnknownBefore: null,
      }),
      noopLogger as never,
    );
    const jobsOfTheDump: { queue: string; bossId: string; jobId: string }[] = [];
    for (const [queue, payload] of [
      ["archive", { mode: "backfill", capture: "imap_sync" }],
      ["restore", { kind: "mail" }],
    ] as const) {
      const bossId = (await boss.send(queue, payload)) as string;
      const [row] = await q<{ id: string }>(
        `INSERT INTO jobs (tenant_id, queue, status, pg_boss_job_id, protected_object_id, payload)
         VALUES ($1, $2, 'active', $3, $4, $5::jsonb) RETURNING id`,
        [tenantId, queue, bossId, objectId, JSON.stringify(payload)],
      );
      const jobId = row?.id ?? "";
      // Where the job was when the dump was taken (the restore's record of what it restored).
      await q(
        `INSERT INTO job_cursor_entries (tenant_id, job_id, key, value)
         VALUES ($1, $2, 'a', '1'), ($1, $2, 'b', '2')`,
        [tenantId, jobId],
      );
      jobsOfTheDump.push({ queue, bossId, jobId });
    }

    for (const job of jobsOfTheDump) {
      // pg-boss hands it to the worker again (its expiry, a retry): the gate holds it.
      expect(await hold.holdIfBeforeRestore(job.queue, { id: job.bossId, createdOn })).toBe(true);
      expect((await bossJob(job.bossId))?.state).toBe("cancelled");
      expect(await jobRow(job.jobId)).toMatchObject({
        status: "cancelled",
        failure: { code: "job.restore_mode_hold" },
      });
      // The job's cursor entries are gone with it (the jobs trigger of migration 0079): nothing
      // resumes from a position the restored index does not know.
      expect(await q("SELECT key FROM job_cursor_entries WHERE job_id = $1", [job.jobId])).toEqual(
        [],
      );
    }
    // The held backfill counts neither as queued nor as failed: the capture pass queues a fresh
    // one at once, created after restore mode began, which runs from the stream's own cursor.
    const backfill = await new PgStreamStore(db).backfillJobs({
      tenantId,
      protectedObjectId: objectId,
      way: "imap_sync",
    } as CaptureStream);
    expect(backfill).toEqual({ live: false, lastFailedAt: null, lastRetryLaterAt: null });
    expect(await hold.holds(new Date(activatedAt.getTime() + 1000))).toBeNull();
  });
});
