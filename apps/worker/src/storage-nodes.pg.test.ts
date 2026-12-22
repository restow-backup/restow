// Storage nodes watched against a real Postgres (./storage-nodes.ts):
//
//   - a node that is due is asked, its status stored without the bytes per area, and a node asked
//     less than ten minutes ago is left alone;
//   - a finding is announced once per episode (`storage.node_alert`, `details.code`), again only
//     after it was gone;
//   - a node that does not answer once is noted, twice in a row announced;
//   - samples past their retention are removed.
//
// The status is handed in (the real fetch and its signature check are covered by
// packages/core node.store.test.ts). Runs when RESTOW_TEST_DATABASE_URL points at a Postgres
// server (a database named `restow_worker_nodes_test` is recreated there); skipped otherwise.

import type { NodeStatus } from "@restow/core";
import { createDb } from "@restow/db";
import { runMigrations } from "@restow/db/migrate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { EndpointJobDeps } from "./endpoints/common.js";
import { NODE_ALERT_EVENT, type NodeStatusFetcher, sampleStorageNodes } from "./storage-nodes.js";
import { dropTestDatabase } from "./testing/database.js";

const adminUrl = process.env.RESTOW_TEST_DATABASE_URL;
const TEST_DB = "restow_worker_nodes_test";
const MINUTE = 60_000;
const T0 = new Date("2026-12-22T10:00:00.000Z");

function status(over: Partial<NodeStatus> = {}, at: Date = T0): NodeStatus {
  return {
    protocol: 1,
    version: "0.7.0",
    delivery: "image",
    fingerprint: "ab",
    startedAt: "2026-12-20T00:00:00Z",
    time: at.toISOString(),
    minLockSeconds: 2_592_000,
    clock: {
      trusted: at.toISOString(),
      system: at.toISOString(),
      pendingSeconds: 0,
      behindSeconds: 0,
    },
    space: { freeBytes: 600, totalBytes: 1000 },
    occupancy: {
      scannedAt: at.toISOString(),
      objects: 3,
      bytes: 400,
      lockedObjects: 3,
      lockedBytes: 400,
      byPrefix: { "tenants/other-tenant/": 300, "tenants/this-tenant/": 100 },
    },
    interface: { calls: {}, refusedLocked: 0, refusedCertificates: 0, bytesIn: 0, bytesOut: 0 },
    paired: { server: 1, reader: 0 },
    ...over,
  };
}

describe.skipIf(!adminUrl)("storage nodes watched against Postgres", () => {
  let db: ReturnType<typeof createDb>;
  let deps: EndpointJobDeps;
  let tenantId: string;
  let targetId: string;

  const q = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
    db.$client.query<T>(text, values).then((result) => result.rows);
  const alerts = () =>
    q<{ level: string; code: string }>(
      `SELECT level, details->>'code' AS code FROM notifications WHERE event = $1 ORDER BY created_at, details->>'code'`,
      [NODE_ALERT_EVENT],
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
  }, 120_000);

  afterAll(async () => {
    await db?.$client.end();
    await dropTestDatabase(adminUrl as string, TEST_DB);
  });

  it("samples, announces once per episode, and waits for a second miss", async () => {
    // The node's time is the time of each sample: only the findings under test differ.
    let clock = T0;
    let next: Partial<NodeStatus> | Error = {};
    const fetch: NodeStatusFetcher = async () => {
      if (next instanceof Error) throw next;
      return status(next, clock);
    };
    const at = (minutes: number) => {
      clock = new Date(T0.getTime() + minutes * MINUTE);
      return clock;
    };

    expect(await sampleStorageNodes(deps, at(0), { fetch })).toMatchObject({
      sampled: 1,
      alerts: 0,
    });
    const [stored] = await q<{
      ok: boolean;
      status: { occupancy: Record<string, unknown> };
      used_bytes: string;
    }>("SELECT ok, status, used_bytes::text FROM storage_node_samples WHERE target_id = $1", [
      targetId,
    ]);
    expect(stored?.ok).toBe(true);
    expect(stored?.used_bytes).toBe("400");
    expect(stored?.status.occupancy.byPrefix).toBeUndefined();
    expect(JSON.stringify(stored?.status)).not.toContain("other-tenant");

    // Asked again within ten minutes: left alone.
    expect((await sampleStorageNodes(deps, at(5), { fetch })).sampled).toBe(0);

    // 85 % full: announced once, not again ten minutes later.
    next = { space: { freeBytes: 150, totalBytes: 1000 } };
    await sampleStorageNodes(deps, at(10), { fetch });
    await sampleStorageNodes(deps, at(20), { fetch });
    expect(await alerts()).toEqual([{ level: "warning", code: "space_high" }]);

    // The node does not answer: the first miss is noted, the second announced as an error.
    next = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    await sampleStorageNodes(deps, at(30), { fetch });
    expect(await alerts()).toHaveLength(1);
    await sampleStorageNodes(deps, at(40), { fetch });
    expect((await alerts()).at(-1)).toEqual({ level: "error", code: "unreachable" });

    // Back and still full: the episode of the space ended with the miss, so it is announced again.
    next = { space: { freeBytes: 150, totalBytes: 1000 } };
    await sampleStorageNodes(deps, at(50), { fetch });
    expect((await alerts()).map((alert) => alert.code)).toEqual([
      "space_high",
      "unreachable",
      "space_high",
    ]);
  });

  it("removes samples past their retention", async () => {
    const later = new Date(T0.getTime() + 31 * 24 * 60 * MINUTE);
    const summary = await sampleStorageNodes(deps, later, { fetch: async () => status({}, later) });
    expect(summary.removed).toBeGreaterThan(0);
    const [left] = await q<{ n: string }>("SELECT count(*)::text AS n FROM storage_node_samples");
    expect(left?.n).toBe("1");
  });
});
