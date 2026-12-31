// The emergency drills of storage nodes against a real Postgres (./storage-drills.ts):
//
//   - the delete attempt runs on a node that never had one, then not again within a week;
//   - an admin's request ("Drill now") runs at the next pass and fills the queued row;
//   - a failed drill is announced every time (`drill_failed`), a drill that could not be made once
//     per episode (`drill_error`).
//
// The drill's result is handed in (the drill itself is covered by packages/core node-drill.test.ts
// and, against the real service, node.store.test.ts). Runs when RESTOW_TEST_DATABASE_URL points at a
// Postgres server (a database named `restow_worker_drills_test` is recreated there).

import { type DrillResult, SILENCE_DRILL, silenceMs, startGuidedSteps } from "@restow/core";
import { createDb } from "@restow/db";
import { runMigrations } from "@restow/db/migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { EndpointJobDeps } from "./endpoints/common.js";
import {
  advanceGuidedDrills,
  DRILL_ALERT_EVENT,
  type DrillRunner,
  pickWholeObject,
  runReadingDrills,
  runStorageDrills,
} from "./storage-drills.js";
import { dropTestDatabase } from "./testing/database.js";

const adminUrl = process.env.RESTOW_TEST_DATABASE_URL;
const TEST_DB = "restow_worker_drills_test";
const DAY = 24 * 60 * 60 * 1000;
const T0 = new Date("2026-12-30T10:00:00.000Z");

function result(outcome: DrillResult["outcome"]): DrillResult {
  const ok = { result: "ok" as const, answer: "409 locked" };
  return {
    outcome,
    key: "restow-drills/t/delete-attempt/x",
    steps:
      outcome === "error"
        ? [{ step: "write", result: "error", answer: "the storage node does not answer" }]
        : [
            { step: "write", result: "ok", answer: "written" },
            {
              step: "delete",
              ...(outcome === "failed" ? { result: "failed", answer: "204" } : ok),
            },
            { step: "overwrite", ...ok },
            { step: "shorten", result: "ok", answer: "409 cannot_shorten" },
          ],
    durationMs: 120,
    removed: 0,
    ...(outcome === "error" ? { error: "the drill object could not be written" } : {}),
  };
}

describe.skipIf(!adminUrl)("storage drills against Postgres", () => {
  let db: ReturnType<typeof createDb>;
  let deps: EndpointJobDeps;
  let tenantId: string;
  let targetId: string;
  let primaryId: string;

  const q = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
    db.$client.query<T>(text, values).then((r) => r.rows);
  const alerts = () =>
    q<{ level: string; code: string }>(
      `SELECT level, details->>'code' AS code FROM notifications WHERE event = $1 ORDER BY created_at`,
      [DRILL_ALERT_EVENT],
    );
  const drills = () =>
    q<{ status: string; trigger: string; duration_ms: number }>(
      "SELECT status, trigger, duration_ms FROM storage_drills WHERE target_id = $1 ORDER BY created_at",
      [targetId],
    );

  beforeAll(async () => {
    const admin = createDb(adminUrl as string);
    await admin.$client.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
    await admin.$client.query(`CREATE DATABASE ${TEST_DB}`);
    await admin.$client.end();
    const url = new URL(adminUrl as string);
    url.pathname = `/${TEST_DB}`;
    await runMigrations(url.toString());
    db = createDb(url.toString());
    deps = {
      db,
      providerDb: db,
      runtime: {
        logger: { warn: () => {}, info: () => {} },
        keyrings: { get: async () => ({}) },
        shutdownSignal: { aborted: false },
      } as never,
    };
    const [provider] = await q<{ id: string }>(
      "INSERT INTO providers (name) VALUES ('p') RETURNING id",
    );
    const [tenant] = await q<{ id: string }>(
      "INSERT INTO tenants (provider_id, name, slug) VALUES ($1, 'Contoso', 'contoso') RETURNING id",
      [provider?.id],
    );
    tenantId = tenant?.id ?? "";
    const [target] = await q<{ id: string }>(
      `INSERT INTO storage_targets (tenant_id, name, kind, role, config)
       VALUES ($1, 'Offsite', 'node', 'copy', '{"url":"https://10.0.0.5:8443"}') RETURNING id`,
      [tenantId],
    );
    targetId = target?.id ?? "";
    const [primary] = await q<{ id: string }>(
      `INSERT INTO storage_targets (tenant_id, name, kind, role, config)
       VALUES ($1, 'Main', 'local', 'primary', '{"path":"/srv/backups"}') RETURNING id`,
      [tenantId],
    );
    primaryId = primary?.id ?? "";
  }, 120_000);

  afterAll(async () => {
    await db?.$client.end();
    await dropTestDatabase(adminUrl as string, TEST_DB);
  });

  it("drills weekly and when asked, and announces what failed [NODE-020]", async () => {
    let next: DrillResult["outcome"] = "passed";
    const asked: string[] = [];
    const run: DrillRunner = async (target, _secrets, tenant) => {
      asked.push(`${target.id}:${tenant}`);
      return result(next);
    };
    const at = (days: number) => new Date(T0.getTime() + days * DAY);

    expect(await runStorageDrills(deps, at(0), { run })).toMatchObject({ run: 1, alerts: 0 });
    expect(asked).toEqual([`${targetId}:${tenantId}`]);
    expect(await drills()).toEqual([{ status: "passed", trigger: "schedule", duration_ms: 120 }]);

    // Within the week: nothing, unless an admin asks.
    expect((await runStorageDrills(deps, at(3), { run })).run).toBe(0);
    await q(
      "INSERT INTO storage_drills (tenant_id, target_id, kind, trigger, status, requested_by) VALUES ($1, $2, 'delete_attempt', 'manual', 'queued', 'admin')",
      [tenantId, targetId],
    );
    next = "failed";
    expect(await runStorageDrills(deps, at(3), { run })).toMatchObject({ run: 1, alerts: 1 });
    expect((await drills()).map((d) => `${d.trigger}:${d.status}`)).toEqual([
      "schedule:passed",
      "manual:failed",
    ]);
    expect(await alerts()).toEqual([{ level: "error", code: "drill_failed" }]);

    // A week after the last run: again; a failure is announced every time.
    expect((await runStorageDrills(deps, at(11), { run })).alerts).toBe(1);
    // A drill that cannot be made: once per episode.
    next = "error";
    expect((await runStorageDrills(deps, at(19), { run })).alerts).toBe(1);
    expect((await runStorageDrills(deps, at(27), { run })).alerts).toBe(0);
    next = "passed";
    expect((await runStorageDrills(deps, at(35), { run })).alerts).toBe(0);
    expect((await alerts()).map((a) => `${a.level}:${a.code}`)).toEqual([
      "error:drill_failed",
      "error:drill_failed",
      "warning:drill_error",
    ]);
  });

  it("reads monthly from the primary and from the copy, and announces only what failed [VERIFY-010] [VERIFY-011]", async () => {
    const asked: string[] = [];
    let outcome: DrillResult["outcome"] = "passed";
    const run: DrillRunner = async (target, _secrets, _tenant, drill) => {
      asked.push(`${target.kind}:${drill}`);
      return { ...result(outcome === "skipped" ? "passed" : outcome), outcome, bytes: 4096 };
    };
    const at = (days: number) => new Date(T0.getTime() + days * DAY);
    const before = (await alerts()).length;

    // The node is a copy: "copy instead"; the local primary: "server lost".
    // "Whole object" is due on the primary too; without a restore point it is skipped unasked.
    expect(await runReadingDrills(deps, at(40), { run })).toMatchObject({ run: 3, alerts: 0 });
    expect(asked.sort()).toEqual(["local:server_lost", "node:copy_instead"]);
    const [read] = await q<{ bytes: string; status: string }>(
      "SELECT bytes::text, status FROM storage_drills WHERE target_id = $1 AND kind = 'server_lost'",
      [primaryId],
    );
    expect(read).toEqual({ bytes: "4096", status: "passed" });

    // Within the month: nothing; a month on, a failure is announced, nothing to read is not.
    expect((await runReadingDrills(deps, at(55), { run })).run).toBe(0);
    outcome = "failed";
    expect(await runReadingDrills(deps, at(71), { run })).toMatchObject({ run: 2, alerts: 2 });
    outcome = "skipped";
    expect(await runReadingDrills(deps, at(102), { run })).toMatchObject({ run: 2, alerts: 0 });
    const raised = await q<{ code: string; drill: string }>(
      `SELECT details->>'code' AS code, details->>'drill' AS drill FROM notifications
        WHERE event = $1 ORDER BY created_at, details->>'drill'`,
      [DRILL_ALERT_EVENT],
    );
    expect(
      raised
        .slice(before)
        .map((r) => `${r.drill}:${r.code}`)
        .sort(),
    ).toEqual(["copy_instead:drill_failed", "server_lost:drill_failed"]);
  });

  it("restores the largest object that fits, quarterly, and skips when none fits [VERIFY-012]", async () => {
    const [source] = await q<{ id: string }>(
      "INSERT INTO sources (tenant_id, kind, name, status) VALUES ($1, 'imap', 'IMAP', 'active') RETURNING id",
      [tenantId],
    );
    const object = async (name: string, sizes: number[]) => {
      const [row] = await q<{ id: string }>(
        `INSERT INTO protected_objects (tenant_id, source_id, kind, external_id, display_name, status)
         VALUES ($1, $2, 'imap', $3, $3, 'active') RETURNING id`,
        [tenantId, source?.id, name],
      );
      for (const [i, size] of sizes.entries()) {
        await q(
          `INSERT INTO snapshots (tenant_id, protected_object_id, sequence, manifest_path, item_count, byte_size, started_at, completed_at)
           VALUES ($1, $2, $3, $4, 1, $5, now(), now())`,
          [tenantId, row?.id, i + 1, `tenants/t/manifests/${name}-${i + 1}.json.zst`, size],
        );
      }
    };
    // Each object's latest restore point counts: "anna" was large once and is small now.
    await object("anna", [900, 100]);
    await object("bert", [400]);
    await object("carl", [5000]);
    expect((await pickWholeObject(deps, tenantId, 1000)).pick).toEqual({
      manifestKey: "tenants/t/manifests/bert-1.json.zst",
      name: "bert",
      byteSize: 400,
    });
    const none = await pickWholeObject(deps, tenantId, 50);
    expect(none.pick).toBeNull();
    expect(none.reason).toMatch(
      /above the limit of 50 bytes \(the smallest, anna, has 100 bytes\)/,
    );

    const picks: string[] = [];
    const run: DrillRunner = async (_target, _secrets, _tenant, drill, pick) => {
      if (pick) picks.push(`${drill}:${pick.name}`);
      return result("passed");
    };
    const at = (days: number) => new Date(T0.getTime() + days * DAY);
    process.env.RESTOW_DRILL_MAX_BYTES = "1000";
    try {
      await runReadingDrills(deps, at(200), { run });
      expect(picks).toEqual(["whole_object:bert"]);
      // A quarter later, not before.
      await runReadingDrills(deps, at(250), { run });
      expect(picks).toHaveLength(1);
      process.env.RESTOW_DRILL_MAX_BYTES = "50";
      await runReadingDrills(deps, at(300), { run });
      expect(picks).toHaveLength(1);
      const [skipped] = await q<{ status: string }>(
        "SELECT status FROM storage_drills WHERE kind = 'whole_object' ORDER BY started_at DESC LIMIT 1",
      );
      expect(skipped?.status).toBe("skipped");
    } finally {
      delete process.env.RESTOW_DRILL_MAX_BYTES;
    }
  });

  it('pauses a copy for the guided drill "silence" and ends the run from the node\'s mail [NODE-021]', async () => {
    const start = new Date(T0.getTime() + 60 * DAY);
    const pauseEnds = new Date(start.getTime() + silenceMs(null));
    await q("UPDATE storage_targets SET paused_until = $2 WHERE id = $1", [targetId, pauseEnds]);
    const [drill] = await q<{ id: string }>(
      `INSERT INTO storage_drills (tenant_id, target_id, kind, trigger, status, requested_by, started_at, steps)
       VALUES ($1, $2, $3, 'manual', 'running', 'admin', $4, $5) RETURNING id`,
      [
        tenantId,
        targetId,
        SILENCE_DRILL,
        start,
        JSON.stringify(startGuidedSteps(SILENCE_DRILL, pauseEnds)),
      ],
    );
    const status = () =>
      q<{ status: string; paused: Date | null }>(
        "SELECT d.status, t.paused_until AS paused FROM storage_drills d JOIN storage_targets t ON t.id = d.target_id WHERE d.id = $1",
        [drill?.id],
      ).then((rows) => rows[0]);

    // While paused, no drill touches the node, although the weekly one is due.
    const asked: string[] = [];
    const run: DrillRunner = async (target) => {
      asked.push(target.id);
      return result("passed");
    };
    await runStorageDrills(deps, new Date(start.getTime() + 3_600_000), { run });
    expect(asked).toEqual([]);
    expect((await status())?.status).toBe("running");

    // After the pause: the node's first status names the mail about the silence.
    const answered = new Date(pauseEnds.getTime() + 10 * 60_000);
    await q(
      `INSERT INTO storage_node_samples (tenant_id, target_id, sampled_at, ok, status)
       VALUES ($1, $2, $3, true, $4)`,
      [
        tenantId,
        targetId,
        answered,
        JSON.stringify({
          paired: { server: 1 },
          interface: { calls: {}, lastServerContact: start.toISOString() },
          mail: {
            configured: true,
            recipients: 1,
            sent: 1,
            failed: 0,
            lastSentByEvent: {
              silence_contact: new Date(start.getTime() + 24 * 3_600_000).toISOString(),
            },
          },
        }),
      ],
    );
    expect(await advanceGuidedDrills(deps, answered)).toEqual({ finished: 0, alerts: 0 });
    // The person confirms the mail arrived: the run passes and the pause is over.
    await q(
      `UPDATE storage_drills SET steps = (SELECT jsonb_agg(CASE WHEN s->>'step' = 'mail_received'
         THEN s || '{"result":"ok","answer":"arrived"}'::jsonb ELSE s END) FROM jsonb_array_elements(steps) s)
       WHERE id = $1`,
      [drill?.id],
    );
    expect(await advanceGuidedDrills(deps, answered)).toEqual({ finished: 1, alerts: 0 });
    expect(await status()).toEqual({ status: "passed", paused: null });
  });
});
