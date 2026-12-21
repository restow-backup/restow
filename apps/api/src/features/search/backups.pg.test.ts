/**
 * Postgres-backed test of the search by name across backups (backups.ts) on the real roles:
 *
 *   - mails, files and folders of Microsoft 365 objects and files of file shares are found by
 *     name, each as the newest version of its path with the newest restore point holding it;
 *   - a pruned restore point is never offered, and a version only pruned restore points hold is
 *     not found;
 *   - a member limited to some tenants finds in those only;
 *   - in a tenant, an end user finds in their own mailbox only and no file shares;
 *   - every search with hits is audited in each tenant with hits (`snapshot.searched`,
 *     `view: global_search`), a search without hits nowhere;
 *   - fewer than three characters find nothing.
 *
 * Runs when RESTOW_TEST_DATABASE_URL points at a Postgres server; without it the suite is skipped.
 */
import { randomBytes } from "node:crypto";
import { createDb, type Database, providers, tenants } from "@restow/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ProviderAccess } from "../../lib/provider-access.js";
import { provisionTestRoles, type TestDatabaseRoles } from "../../testing/database-roles.js";
import {
  dropDatabase,
  recreateDatabase,
  testDatabaseAdminUrl,
} from "../snapshots/testing/explorer-fixture.js";

const DATABASE = "restow_api_backup_search_test";
const OPEN = 2_147_483_647;

function one<T>(rows: readonly T[]): T {
  const [first] = rows;
  if (first === undefined) throw new Error("insert returned no row");
  return first;
}

describe.skipIf(!testDatabaseAdminUrl)("the search by name across backups", () => {
  let owner: Database;
  let appDb: Database;
  let installationDb: Database;
  let roles: TestDatabaseRoles | undefined;
  let backups: typeof import("./backups.js");
  let service: typeof import("./service.js");
  let alpha: string;
  let beta: string;
  let annaMailbox: string;
  let bossMailbox: string;
  let betaDrive: string;
  let share: string;
  const snapshotIds: Record<string, string> = {};

  const reader = { email: "tech@provider.example", userId: null, ip: "198.51.100.7" };
  const q = async <R extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
    (await owner.$client.query<R>(text, values)).rows;

  const limitedTo = (...tenantIds: string[]): ProviderAccess => ({
    role: "technician",
    allTenants: false,
    tenantIds: new Set(tenantIds),
  });

  const acrossTenants = async (text: string, access: ProviderAccess | null = null) =>
    backups.searchBackupsAcrossTenants(
      { db: appDb, providerDb: installationDb },
      await service.searchableTenants(installationDb, access),
      text,
      reader,
    );

  beforeAll(async () => {
    const url = await recreateDatabase(testDatabaseAdminUrl as string, DATABASE);
    roles = await provisionTestRoles(url);
    process.env.DATABASE_URL = roles.appUrl;
    process.env.DATABASE_PROVIDER_URL = roles.providerUrl;
    process.env.RESTOW_MASTER_KEY = randomBytes(32).toString("base64");
    process.env.BETTER_AUTH_SECRET = randomBytes(32).toString("base64");
    owner = createDb(url);
    appDb = createDb(roles.appUrl);
    installationDb = createDb(roles.providerUrl);
    backups = await import("./backups.js");
    service = await import("./service.js");
    const providerId = one(
      await owner.insert(providers).values({ name: "Provider" }).returning({ id: providers.id }),
    ).id;
    const tenant = async (name: string) =>
      one(
        await owner
          .insert(tenants)
          .values({ providerId, name, slug: name.toLowerCase() })
          .returning({ id: tenants.id }),
      ).id;
    alpha = await tenant("Alpha");
    beta = await tenant("Beta");

    const source = async (tenantId: string) =>
      one(
        await q<{ id: string }>(
          "INSERT INTO sources (tenant_id, kind, name) VALUES ($1, 'm365', 'M365') RETURNING id",
          [tenantId],
        ),
      ).id;
    const object = async (tenantId: string, sourceId: string, kind: string, externalId: string) =>
      one(
        await q<{ id: string }>(
          `INSERT INTO protected_objects (tenant_id, source_id, kind, external_id, display_name, status)
           VALUES ($1, $2, $3, $4, $4, 'active') RETURNING id`,
          [tenantId, sourceId, kind, externalId],
        ),
      ).id;
    const snapshot = async (
      key: string,
      tenantId: string,
      objectId: string,
      sequence: number,
      status = "active",
    ) => {
      snapshotIds[key] = one(
        await q<{ id: string }>(
          `INSERT INTO snapshots (tenant_id, protected_object_id, sequence, status, started_at, completed_at)
           VALUES ($1, $2, $3::int, $4, now() - make_interval(days => 10 - $3::int), now() - make_interval(days => 10 - $3::int))
           RETURNING id`,
          [tenantId, objectId, sequence, status],
        ),
      ).id;
    };
    const version = async (
      tenantId: string,
      objectId: string,
      path: string,
      kind: string,
      first: number,
      last: number,
      deleted = false,
    ) => {
      const name = path.split("/").pop() ?? path;
      const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
      await q(
        `INSERT INTO manifest_versions (tenant_id, protected_object_id, first_sequence, last_sequence,
           content_hash, kind, path, name, parent_path, size, deleted)
         VALUES ($1, $2, $3::int, $4::int, decode(md5($5::text || $3::text), 'hex'), $6, $5::text, $7, $8, 42, $9)`,
        [tenantId, objectId, first, last, path, kind, name, parent, deleted],
      );
    };

    const alphaSource = await source(alpha);
    const betaSource = await source(beta);
    annaMailbox = await object(alpha, alphaSource, "mailbox", "anna@alpha.example");
    bossMailbox = await object(alpha, alphaSource, "mailbox", "boss@alpha.example");
    betaDrive = await object(beta, betaSource, "onedrive", "carl@beta.example");

    for (const sequence of [1, 2, 3])
      await snapshot(`anna${sequence}`, alpha, annaMailbox, sequence);
    await snapshot("boss1", alpha, bossMailbox, 1);
    await snapshot("beta1", beta, betaDrive, 1, "pruned");
    await snapshot("beta2", beta, betaDrive, 2);

    // Anna's offer: an older version (restore points 1–2) and the current one (3 onward).
    await version(alpha, annaMailbox, "Inbox/Angebot Müller.eml", "mail", 1, 2);
    await version(alpha, annaMailbox, "Inbox/Angebot Müller.eml", "mail", 3, OPEN);
    // Deleted at restore point 3: the newest restore point holding it is that one.
    await version(alpha, annaMailbox, "Inbox/Altes Angebot.eml", "mail", 3, 3, true);
    await version(alpha, bossMailbox, "Inbox/Angebot Chef.eml", "mail", 1, OPEN);
    // Only the pruned restore point 1 holds this one: not found.
    await version(beta, betaDrive, "Documents/Angebot alt.docx", "file", 1, 1);
    await version(beta, betaDrive, "Documents/Angebote", "folder", 1, OPEN);

    share = one(
      await q<{ id: string }>(
        `INSERT INTO file_shares (tenant_id, name, protocol, server, export_path)
         VALUES ($1, 'Projekte', 'nfs', 'nas.local', '/srv/projekte') RETURNING id`,
        [alpha],
      ),
    ).id;
    for (const sequence of [1, 2]) {
      snapshotIds[`share${sequence}`] = one(
        await q<{ id: string }>(
          `INSERT INTO file_share_snapshots (tenant_id, file_share_id, sequence, restic_snapshot_id, snapshot_time)
           VALUES ($1, $2, $3::int, $4, now() - make_interval(days => 5 - $3::int)) RETURNING id`,
          [alpha, share, sequence, `r${sequence}`],
        ),
      ).id;
    }
    await q(
      `INSERT INTO file_share_catalog (tenant_id, file_share_id, path, name, size, first_seq, end_seq)
       VALUES ($1, $2, 'Kunden/Angebot Meier.pdf', 'Angebot Meier.pdf', 7, 1, 2)`,
      [alpha, share],
    );
  }, 120_000);

  // The audit log is append-only: each test reads the entries written after its start.
  let seen = new Set<string>();
  beforeEach(async () => {
    seen = new Set(
      (await q<{ id: string }>("SELECT id::text AS id FROM audit_log")).map((r) => r.id),
    );
  });
  const newEntries = async () =>
    (
      await q<{ id: string; tenant_id: string; action: string; details: Record<string, unknown> }>(
        "SELECT id::text AS id, tenant_id::text AS tenant_id, action, details FROM audit_log",
      )
    ).filter((entry) => !seen.has(entry.id));

  afterAll(async () => {
    const shared = await import("../../db.js");
    await Promise.all([
      shared.db.$client.end(),
      shared.providerDb.$client.end(),
      shared.authDb.$client.end(),
    ]);
    await Promise.all([owner?.$client.end(), appDb?.$client.end(), installationDb?.$client.end()]);
    await dropDatabase(testDatabaseAdminUrl as string, DATABASE);
    await roles?.drop(testDatabaseAdminUrl as string);
  }, 30_000);

  it("finds the newest version of each path with the newest restore point holding it", async () => {
    const result = await acrossTenants("angebot");
    const byPath = new Map(result.hits.map((hit) => [`${hit.containerName}:${hit.path}`, hit]));
    expect([...byPath.keys()].sort()).toEqual(
      [
        "anna@alpha.example:Inbox/Altes Angebot.eml",
        "anna@alpha.example:Inbox/Angebot Müller.eml",
        "boss@alpha.example:Inbox/Angebot Chef.eml",
        "carl@beta.example:Documents/Angebote",
        "Projekte:Kunden/Angebot Meier.pdf",
      ].sort(),
    );
    expect(byPath.get("anna@alpha.example:Inbox/Angebot Müller.eml")).toMatchObject({
      tenantName: "Alpha",
      source: "object",
      containerId: annaMailbox,
      containerKind: "mailbox",
      kind: "mail",
      name: "Angebot Müller.eml",
      parentPath: "Inbox",
      deleted: false,
      snapshotId: snapshotIds.anna3,
    });
    expect(byPath.get("anna@alpha.example:Inbox/Altes Angebot.eml")).toMatchObject({
      deleted: true,
      snapshotId: snapshotIds.anna3,
    });
    expect(byPath.get("carl@beta.example:Documents/Angebote")).toMatchObject({
      tenantName: "Beta",
      kind: "folder",
      snapshotId: snapshotIds.beta2,
    });
    // The share's file is in restore point 1 only (it ends before 2).
    expect(byPath.get("Projekte:Kunden/Angebot Meier.pdf")).toMatchObject({
      source: "file_share",
      containerId: share,
      snapshotId: snapshotIds.share1,
    });
    expect(result).toMatchObject({ truncated: false, timedOut: false });
    // Names that start with the search come first.
    expect(result.hits[0]?.name.toLowerCase().startsWith("angebot")).toBe(true);
  });

  it("audits the search in every tenant with hits, and nowhere without hits", async () => {
    await acrossTenants("angebot");
    const entries = await newEntries();
    expect(entries.map((entry) => entry.tenant_id).sort()).toEqual([alpha, beta].sort());
    const alphaEntry = entries.find((entry) => entry.tenant_id === alpha);
    expect(alphaEntry).toMatchObject({
      action: "snapshot.searched",
      details: {
        view: "global_search",
        scope: "provider",
        query: "angebot",
        hits: 4,
        matchedObjectIds: [annaMailbox, bossMailbox].sort(),
        matchedFileShareIds: [share],
      },
    });
    seen = new Set([...seen, ...entries.map((entry) => entry.id)]);
    expect((await acrossTenants("nichts-dergleichen")).hits).toEqual([]);
    expect(await newEntries()).toEqual([]);
  });

  it("finds in the tenants a limited member may enter only", async () => {
    const hits = (await acrossTenants("angebot", limitedTo(beta))).hits;
    expect(hits.map((hit) => hit.tenantId)).toEqual([beta]);
  });

  it("lets an end user find in their own mailbox only, and no file shares", async () => {
    const own = await backups.searchBackupsInTenant(
      appDb,
      { id: alpha, name: "Alpha" },
      { ownObjectsOnly: true, sharesVisible: false },
      "angebot",
      { email: "Anna@Alpha.example", userId: null, ip: null },
    );
    expect(own.hits.map((hit) => hit.containerId)).toEqual([annaMailbox, annaMailbox]);
    const admin = await backups.searchBackupsInTenant(
      appDb,
      { id: alpha, name: "Alpha" },
      { ownObjectsOnly: false, sharesVisible: true },
      "angebot",
      reader,
    );
    expect(new Set(admin.hits.map((hit) => hit.containerId))).toEqual(
      new Set([annaMailbox, bossMailbox, share]),
    );
    // Row Level Security keeps the other tenant out even without a filter of its own.
    expect(admin.hits.every((hit) => hit.tenantId === alpha)).toBe(true);
  });

  it("needs three characters", async () => {
    expect((await acrossTenants("an")).hits).toEqual([]);
    expect(await newEntries()).toEqual([]);
  });
});
