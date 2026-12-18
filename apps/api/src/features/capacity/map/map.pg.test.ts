/**
 * Postgres-backed test of the capacity map (0.6.1): the reads of read.ts on the installation
 * role, put together by `loadCapacityMap`.
 *
 *   - the runs of every kind going on now are found with their subject, the target they name and
 *     their newest rate; a rate older than a minute is not shown;
 *   - finished and queued work is not drawn, queued jobs count as waiting;
 *   - sources are counted per kind, the tenant's own targets and copies are read with the state
 *     of the copies;
 *   - a run that names no target goes to the tenant's primary, and a tenant without a target of
 *     its own to the installation default;
 *   - the workers' heartbeats give the server's load and its places;
 *   - a member limited to some tenants sees theirs only, and a tenant outside them is not found.
 *
 * Runs when RESTOW_TEST_DATABASE_URL points at a Postgres server; without it the suite is skipped.
 */
import { randomBytes, randomUUID } from "node:crypto";
import {
  createDb,
  type Database,
  endpointRuns,
  endpoints,
  fileShareRuns,
  fileShares,
  jobs,
  protectedObjects,
  providers,
  repositoryCopies,
  runSamples,
  serviceHeartbeats,
  sources,
  storageTargets,
  tenants,
} from "@restow/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerApiExtension, resetExtensionsForTesting } from "../../../extensions.js";
import type { ProviderAccess } from "../../../lib/provider-access.js";
import { provisionTestRoles, type TestDatabaseRoles } from "../../../testing/database-roles.js";
import {
  dropDatabase,
  recreateDatabase,
  testDatabaseAdminUrl,
} from "../../snapshots/testing/explorer-fixture.js";
import type { CapacityDeps } from "../service.js";
import type { CapacityMapDto } from "./dto.js";

const DATABASE = "restow_api_capacity_map_test";

function one<T>(rows: readonly T[]): T {
  const [first] = rows;
  if (first === undefined) throw new Error("insert returned no row");
  return first;
}

describe.skipIf(!testDatabaseAdminUrl)("the capacity map", () => {
  let owner: Database;
  let appDb: Database;
  let installationDb: Database;
  let roles: TestDatabaseRoles | undefined;
  let service: typeof import("./service.js");
  let read: typeof import("./read.js");

  let alpha: string;
  let beta: string;
  let alphaPrimary: string;
  let alphaCopy: string;
  let mailbox: string;
  let web01: string;
  let office: string;
  /** The clock of the service: the database's now, so that rates and waits are fresh. */
  let now: Date;

  const deps = (): CapacityDeps => ({
    db: appDb,
    providerDb: installationDb,
    env: { STORAGE_TARGET: "local", STORAGE_LOCAL_PATH: "/data/chunks" },
    filesystemSpace: async () => null,
    now: () => now,
  });

  const limitedTo = (...tenantIds: string[]): ProviderAccess => ({
    role: "administrator",
    allTenants: false,
    tenantIds: new Set(tenantIds),
  });

  let providerId: string;
  const tenant = async (name: string) =>
    one(
      await owner
        .insert(tenants)
        .values({ providerId, name, slug: name.toLowerCase() })
        .returning({ id: tenants.id }),
    ).id;

  /** Cumulative points ending `endsAgoMs` before now: 10 MB a second. */
  const points = (endsAgoMs: number) => {
    const end = now.getTime() - endsAgoMs;
    return [
      [end - 10_000, 0, 0],
      [end, 100e6, 50e6],
    ] as [number, number, number][];
  };

  beforeAll(async () => {
    const url = await recreateDatabase(testDatabaseAdminUrl as string, DATABASE);
    roles = await provisionTestRoles(url);
    process.env.DATABASE_URL = roles.appUrl;
    process.env.DATABASE_PROVIDER_URL = roles.providerUrl;
    process.env.RESTOW_MASTER_KEY = randomBytes(32).toString("base64");
    process.env.BETTER_AUTH_SECRET = randomBytes(32).toString("base64");
    registerApiExtension({ name: "test-gate", featureGate: { isEnabled: async () => true } });
    owner = createDb(url);
    appDb = createDb(roles.appUrl);
    installationDb = createDb(roles.providerUrl);
    service = await import("./service.js");
    read = await import("./read.js");
    now = new Date();
    providerId = one(
      await owner.insert(providers).values({ name: "Provider" }).returning({ id: providers.id }),
    ).id;

    alpha = await tenant("Alpha");
    beta = await tenant("Beta");

    // Alpha: a primary and a copy of its own; two repositories are current there, one behind.
    alphaPrimary = one(
      await owner
        .insert(storageTargets)
        .values({
          tenantId: alpha,
          kind: "local",
          role: "primary",
          name: "NAS",
          config: { basePath: "/mnt/alpha" } as never,
          status: "ok",
          bytesUsed: 5e9,
        })
        .returning({ id: storageTargets.id }),
    ).id;
    alphaCopy = one(
      await owner
        .insert(storageTargets)
        .values({
          tenantId: alpha,
          kind: "s3",
          role: "copy",
          name: "Offsite",
          config: { bucket: "b" } as never,
          status: "ok",
          bytesUsed: 4e9,
        })
        .returning({ id: storageTargets.id }),
    ).id;
    for (const state of ["current", "current", "behind"] as const) {
      await owner.insert(repositoryCopies).values({
        tenantId: alpha,
        prefix: `p/${randomUUID()}`,
        kind: "machine",
        ownerId: randomUUID(),
        targetId: alphaCopy,
        state,
      } as never);
    }

    // Alpha's mailbox is backed up now, at 10 MB/s.
    const source = one(
      await owner
        .insert(sources)
        .values({ tenantId: alpha, kind: "m365", name: "Tenant" } as never)
        .returning({ id: sources.id }),
    ).id;
    mailbox = one(
      await owner
        .insert(protectedObjects)
        .values({
          tenantId: alpha,
          sourceId: source,
          kind: "mailbox",
          externalId: "ext-1",
          displayName: "Anna",
          status: "active",
        } as never)
        .returning({ id: protectedObjects.id }),
    ).id;
    const mailJob = one(
      await owner
        .insert(jobs)
        .values({ tenantId: alpha, queue: "backup", status: "active", protectedObjectId: mailbox })
        .returning({ id: jobs.id }),
    ).id;
    await owner
      .insert(runSamples)
      .values({ tenantId: alpha, jobId: mailJob, points: points(1_000) });
    // A finished job is not drawn; a queued one waits.
    await owner.insert(jobs).values({
      tenantId: alpha,
      queue: "backup",
      status: "completed",
      protectedObjectId: mailbox,
    });
    await owner
      .insert(jobs)
      .values({ tenantId: alpha, queue: "restore", status: "queued", protectedObjectId: mailbox });

    // Alpha's file share writes to the copy target it names; its last point is stale.
    office = one(
      await owner
        .insert(fileShares)
        .values({
          tenantId: alpha,
          name: "Office",
          protocol: "smb",
          server: "nas.example",
        } as never)
        .returning({ id: fileShares.id }),
    ).id;
    const shareRun = one(
      await owner
        .insert(fileShareRuns)
        .values({
          tenantId: alpha,
          fileShareId: office,
          lockShareId: office,
          kind: "backup",
          status: "running",
          storageTarget: alphaCopy,
        } as never)
        .returning({ id: fileShareRuns.id }),
    ).id;
    await owner
      .insert(runSamples)
      .values({ tenantId: alpha, fileShareRunId: shareRun, points: points(5 * 60_000) });

    // Beta, on the installation default: a server restores now, without measurements yet.
    web01 = one(
      await owner
        .insert(endpoints)
        .values({
          tenantId: beta,
          hostname: "web01",
          os: "linux",
          arch: "amd64",
          profile: "server",
          secretHash: randomUUID(),
          config: {} as never,
        })
        .returning({ id: endpoints.id }),
    ).id;
    await owner.insert(endpointRuns).values({
      tenantId: beta,
      endpointId: web01,
      kind: "restore",
      status: "running",
      startedAt: now,
    } as never);
    // web01's latest backup failed an hour ago; db01's failure was followed by a success.
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);
    await owner.insert(endpointRuns).values({
      tenantId: beta,
      endpointId: web01,
      kind: "backup",
      status: "failed",
      startedAt: hoursAgo(1),
      createdAt: hoursAgo(1),
    } as never);
    const db01 = one(
      await owner
        .insert(endpoints)
        .values({
          tenantId: beta,
          hostname: "db01",
          os: "linux",
          arch: "amd64",
          profile: "server",
          secretHash: randomUUID(),
          config: {} as never,
        })
        .returning({ id: endpoints.id }),
    ).id;
    for (const [status, hours] of [
      ["failed", 3],
      ["succeeded", 2],
    ] as const) {
      await owner.insert(endpointRuns).values({
        tenantId: beta,
        endpointId: db01,
        kind: "backup",
        status,
        startedAt: hoursAgo(hours),
        createdAt: hoursAgo(hours),
      } as never);
    }
    // A failure older than two days no longer counts.
    await owner.insert(endpointRuns).values({
      tenantId: alpha,
      endpointId: one(
        await owner
          .insert(endpoints)
          .values({
            tenantId: alpha,
            hostname: "old01",
            os: "linux",
            arch: "amd64",
            profile: "server",
            secretHash: randomUUID(),
            config: {} as never,
          })
          .returning({ id: endpoints.id }),
      ).id,
      kind: "backup",
      status: "failed",
      startedAt: hoursAgo(72),
      createdAt: hoursAgo(72),
    } as never);

    // One worker: 4 CPUs at a load of 3, 16 GiB with 4 GiB available, 6 places.
    await owner.insert(serviceHeartbeats).values({
      role: "worker",
      instanceId: "w1",
      version: "0.6.1",
      startedAt: now,
      details: {
        state: "running",
        host: { cpus: 4, load1: 3, memTotal: 16 * 2 ** 30, memAvailable: 4 * 2 ** 30 },
        concurrency: 6,
      },
    } as never);
  }, 120_000);

  afterAll(async () => {
    resetExtensionsForTesting();
    const shared = await import("../../../db.js");
    await Promise.all([
      shared.db.$client.end(),
      shared.providerDb.$client.end(),
      shared.authDb.$client.end(),
    ]);
    await Promise.all([owner?.$client.end(), appDb?.$client.end(), installationDb?.$client.end()]);
    await dropDatabase(testDatabaseAdminUrl as string, DATABASE);
    await roles?.drop(testDatabaseAdminUrl as string);
  }, 30_000);

  it("finds every run going on now, with its subject, target and fresh rate", async () => {
    const runs = await read.readMapRuns(installationDb, [alpha, beta], now.getTime());
    const byKey = Object.fromEntries(runs.map((run) => [run.subject.key, run]));
    expect(Object.keys(byKey).sort()).toEqual(
      [`endpoint:${web01}`, `file_share:${office}`, `mail:${mailbox}`].sort(),
    );
    expect(byKey[`mail:${mailbox}`]).toMatchObject({
      tenantId: alpha,
      category: "backup",
      sourceKind: "m365",
      subject: { name: "Anna" },
      targetId: null,
      bps: 10e6,
    });
    expect(byKey[`file_share:${office}`]).toMatchObject({
      category: "backup",
      sourceKind: "file_share",
      targetId: alphaCopy,
      bps: null,
    });
    expect(byKey[`endpoint:${web01}`]).toMatchObject({
      tenantId: beta,
      category: "restore",
      sourceKind: "server",
      subject: { name: "web01" },
      bps: null,
    });
  });

  it("counts the sources, reads the targets and the state of the copies", async () => {
    const counted = await read.readMapSources(installationDb, [alpha, beta]);
    expect(counted).toEqual(
      expect.arrayContaining([
        { tenantId: alpha, kind: "m365", count: 1 },
        { tenantId: alpha, kind: "file_share", count: 1 },
        { tenantId: alpha, kind: "server", count: 1 },
        { tenantId: beta, kind: "server", count: 2 },
      ]),
    );
    const targets = await read.readMapTargets(installationDb, [alpha, beta]);
    expect(targets.map((row) => [row.id, row.role, row.bytesUsed]).sort()).toEqual(
      [
        [alphaPrimary, "primary", 5e9],
        [alphaCopy, "copy", 4e9],
      ].sort(),
    );
    const copies = await read.readMapCopies(installationDb, [alpha, beta]);
    expect(copies.get(alphaCopy)).toEqual({ current: 2, behind: 1, failed: 0, pending: 0 });
  });

  it("reads the server's load, its places and the waiting jobs", async () => {
    const server = await read.readMapServer(installationDb, [alpha, beta]);
    expect(server).toMatchObject({
      cpuPercent: 75,
      memoryPercent: 75,
      slots: 6,
      workers: 1,
      waiting: 1,
    });
    expect(server.oldestWaitMs).not.toBeNull();
    expect((await read.readMapServer(installationDb, [beta])).waiting).toBe(0);
  });

  it("takes the CPUs' busy share over the load, which counts waiting for I/O as well", async () => {
    // The same worker on 0.6.3: a load of 9 on 4 CPUs (backups waiting on the disk), 20 % busy.
    await owner
      .update(serviceHeartbeats)
      .set({
        details: {
          state: "running",
          host: {
            cpus: 4,
            cpuBusy: 20,
            load1: 9,
            memTotal: 16 * 2 ** 30,
            memAvailable: 4 * 2 ** 30,
          },
          concurrency: 6,
        },
      } as never)
      .where(eq(serviceHeartbeats.instanceId, "w1"));
    try {
      expect((await read.readMapServer(installationDb, [alpha])).cpuPercent).toBe(20);
    } finally {
      await owner
        .update(serviceHeartbeats)
        .set({
          details: {
            state: "running",
            host: { cpus: 4, load1: 3, memTotal: 16 * 2 ** 30, memAvailable: 4 * 2 ** 30 },
            concurrency: 6,
          },
        } as never)
        .where(eq(serviceHeartbeats.instanceId, "w1"));
    }
  });

  it("draws every tenant's work on its target, the default for a tenant without one", async () => {
    service.clearCapacityMapCache();
    const map: CapacityMapDto = await service.loadCapacityMap(deps(), null, null);
    expect(map.scope).toBe("all");
    expect(map.tenants.map((entry) => entry.name)).toEqual(["Alpha", "Beta"]);
    const ids = map.nodes.map((node) => node.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        "server",
        `target:${alphaPrimary}`,
        "target:installation_default",
        `copy:${alphaCopy}`,
      ]),
    );
    const flow = (from: string, to: string) =>
      map.flows.find((entry) => entry.from === from && entry.to === to);
    // The mailbox names no target: Alpha's primary.
    expect(flow("server", `target:${alphaPrimary}`)).toMatchObject({ category: "backup", runs: 1 });
    // Beta has no target of its own: the restore reads the installation default.
    expect(flow("target:installation_default", "server")).toMatchObject({
      category: "restore",
      runs: 1,
    });
    // The copy is behind on one repository.
    expect(flow(`target:${alphaPrimary}`, `copy:${alphaCopy}`)).toMatchObject({
      category: "copy",
      state: "behind",
    });
    expect(map.totals).toMatchObject({ running: 3, waiting: 1 });
  });

  it("counts per tenant the objects whose latest backup failed, and how each tenant stands", async () => {
    const failing = await read.readMapFailing(installationDb, [alpha, beta]);
    expect(Object.fromEntries(failing)).toEqual({ [beta]: 1 });

    service.clearCapacityMapCache();
    const map = await service.loadCapacityMap(deps(), null, null);
    expect(map.tenantStates).toEqual([
      // Alpha runs two things, but its copy is behind.
      { id: alpha, state: "attention", running: 2, failing: 0 },
      // Beta restores web01, whose latest backup failed.
      { id: beta, state: "error", running: 1, failing: 1 },
    ]);
    // In focus the picker still lists every tenant with its state.
    const focused = await service.loadCapacityMap(deps(), null, beta);
    expect(focused.tenantStates.map((entry) => entry.id)).toEqual([alpha, beta]);
  });

  it("shows a limited member their tenants only and finds no other", async () => {
    service.clearCapacityMapCache();
    const map = await service.loadCapacityMap(deps(), limitedTo(beta), null);
    expect(map.tenants.map((entry) => entry.id)).toEqual([beta]);
    expect(map.nodes.some((node) => node.id === `target:${alphaPrimary}`)).toBe(false);
    const focused = await service.loadCapacityMap(deps(), limitedTo(beta), beta);
    expect(focused.focus).toEqual({ id: beta, name: "Beta" });
    await expect(service.loadCapacityMap(deps(), limitedTo(beta), alpha)).rejects.toMatchObject({
      status: 404,
    });
  });
});
