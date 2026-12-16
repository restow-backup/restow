/**
 * The licence's mailbox limit in the directory sync (docs/LICENSING.md "Limits"), against
 * Postgres: a run protects new mailboxes only as far as the key leaves room, writes the rest as
 * excluded and notes how many on the source; what is protected stays; a later run with room
 * protects the waiting ones. Shared and resource mailboxes (sign-in disabled) never count.
 *
 * Runs when RESTOW_TEST_DATABASE_URL points at a Postgres server (a database named
 * `restow_worker_directory_limit_test` is dropped and recreated there, then migrated).
 */
import { randomUUID } from "node:crypto";
import {
  DEFAULT_PROTECTION_RULES,
  type DirectoryUserRecord,
  noopLogger,
  planDirectory,
  readDirectoryState,
} from "@restow/core";
import {
  createDb,
  type Database,
  license,
  protectedObjects,
  providers,
  sources,
  tenants,
} from "@restow/db";
import { runMigrations } from "@restow/db/migrate";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { installationMailboxRoom, PgDirectoryRepository } from "./directory.js";
import { tenantRunner } from "./framework.js";

const adminUrl = process.env.RESTOW_TEST_DATABASE_URL;
const TEST_DB = "restow_worker_directory_limit_test";

/** The roles the worker runs on in production (packages/db roles.ts): tenant and installation. */
const SUFFIX = randomUUID().replaceAll("-", "").slice(0, 8);
const TENANT_ROLE = { name: `restow_test_dirlimit_app_${SUFFIX}`, password: randomUUID() };
const INSTALLATION_ROLE = { name: `restow_test_dirlimit_inst_${SUFFIX}`, password: randomUUID() };

function withLogin(url: string, login: { name: string; password: string }): string {
  const parsed = new URL(url);
  parsed.username = login.name;
  parsed.password = login.password;
  return parsed.toString();
}

async function recreateTestDatabase(base: string): Promise<string> {
  const admin = createDb(base);
  try {
    await admin.$client.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
    await admin.$client.query(`CREATE DATABASE ${TEST_DB}`);
  } finally {
    await admin.$client.end();
  }
  const url = new URL(base);
  url.pathname = `/${TEST_DB}`;
  await runMigrations(url.toString(), {
    roles: { tenant: TENANT_ROLE, installation: INSTALLATION_ROLE },
  });
  return url.toString();
}

function person(id: string, name: string, enabled = true): DirectoryUserRecord {
  return {
    entraObjectId: id,
    email: `${name.toLowerCase()}@contoso.example`,
    upn: `${name.toLowerCase()}@contoso.example`,
    mail: `${name.toLowerCase()}@contoso.example`,
    displayName: name,
    accountEnabled: enabled,
    userType: "Member",
    mailAddresses: null,
  };
}

describe.skipIf(!adminUrl)(
  "the licence's mailbox limit in the directory sync [LICENSE-014]",
  () => {
    let db: Database;
    /** The pools the worker uses: the tenant role (Row Level Security) and the installation role. */
    let appDb: Database;
    let installationDb: Database;

    beforeAll(async () => {
      const url = await recreateTestDatabase(adminUrl as string);
      db = createDb(url);
      appDb = createDb(withLogin(url, TENANT_ROLE));
      installationDb = createDb(withLogin(url, INSTALLATION_ROLE));
    }, 60_000);

    afterAll(async () => {
      await Promise.all([db?.$client.end(), appDb?.$client.end(), installationDb?.$client.end()]);
      const admin = createDb(adminUrl as string);
      try {
        await admin.$client.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
        for (const role of [TENANT_ROLE, INSTALLATION_ROLE]) {
          await admin.$client.query(`DROP ROLE IF EXISTS ${role.name}`);
        }
      } finally {
        await admin.$client.end();
      }
    });

    async function tenantWithSource() {
      const [provider] = await db.insert(providers).values({ name: "Limit provider" }).returning();
      const [tenant] = await db
        .insert(tenants)
        .values({
          providerId: provider?.id as string,
          name: "Limit",
          slug: `limit-${randomUUID().slice(0, 8)}`,
        })
        .returning();
      const tenantId = tenant?.id as string;
      const [source] = await db
        .insert(sources)
        .values({ tenantId, kind: "m365", name: "Contoso 365", status: "active" })
        .returning();
      return { tenantId, sourceId: source?.id as string };
    }

    async function sync(repository: PgDirectoryRepository, users: DirectoryUserRecord[]) {
      const snapshot = await repository.load();
      const plan = planDirectory({
        mode: "incremental",
        users,
        removedUserIds: [],
        known: snapshot.known,
        sharedOrBlockedIds: snapshot.sharedOrBlockedIds,
        probes: new Map(users.map((user) => [user.entraObjectId, { mailbox: true }])),
        rules: DEFAULT_PROTECTION_RULES,
        overrides: {},
        groupMemberIds: null,
      });
      await repository.commit(
        { plan, deltaLink: "https://graph/users/delta?x", fullSyncAt: null },
        snapshot.version,
      );
    }

    async function statuses(sourceId: string) {
      const rows = await db
        .select({
          externalId: protectedObjects.externalId,
          status: protectedObjects.status,
          kind: protectedObjects.kind,
        })
        .from(protectedObjects)
        .where(eq(protectedObjects.sourceId, sourceId));
      return Object.fromEntries(
        rows.filter((row) => row.kind === "mailbox").map((row) => [row.externalId, row.status]),
      );
    }

    async function note(sourceId: string) {
      const [row] = await db
        .select({ config: sources.config })
        .from(sources)
        .where(eq(sources.id, sourceId));
      return readDirectoryState(row?.config).mailboxLimit;
    }

    it("protects new mailboxes only as far as the key leaves room, and the rest later [LICENSE-011]", async () => {
      const { tenantId, sourceId } = await tenantWithSource();
      let room: number | null = 1;
      const repository = new PgDirectoryRepository(
        tenantRunner(db, tenantId),
        tenantId,
        sourceId,
        noopLogger,
        async () => room,
      );
      const people = [person("u-c", "Carol"), person("u-a", "Alice"), person("u-b", "Bob")];
      await sync(repository, people);
      // By name: Alice gets the one place, Bob and Carol wait.
      expect(await statuses(sourceId)).toEqual({
        "u-a": "active",
        "u-b": "excluded",
        "u-c": "excluded",
      });
      expect((await note(sourceId))?.skipped).toBe(2);

      // A run without room keeps Alice protected and changes nothing else.
      room = 0;
      await sync(repository, people);
      expect((await statuses(sourceId))["u-a"]).toBe("active");

      // A larger key: the waiting mailboxes are protected, the note is gone.
      room = 10;
      await sync(repository, people);
      expect(await statuses(sourceId)).toEqual({
        "u-a": "active",
        "u-b": "active",
        "u-c": "active",
      });
      expect(await note(sourceId)).toBeNull();
    });

    it("counts the room across the installation, without shared and resource mailboxes", async () => {
      const { tenantId, sourceId } = await tenantWithSource();
      const unlimited = new PgDirectoryRepository(
        tenantRunner(db, tenantId),
        tenantId,
        sourceId,
        noopLogger,
      );
      // A person and a shared mailbox (sign-in disabled) are protected.
      await sync(unlimited, [person("s-1", "Person"), person("s-2", "Shared", false)]);
      // On the pools of a running worker: the licence is closed to the tenant role, so it is
      // read on the installation role (0.6.0 read it on the tenant role and every sync failed).
      const refused = await appDb
        .select({ id: license.id })
        .from(license)
        .then(
          () => null,
          (error: unknown) => error as { cause?: { code?: string } },
        );
      // insufficient_privilege: "permission denied for table license".
      expect(refused?.cause?.code).toBe("42501");
      await expect(installationMailboxRoom(appDb, null)).rejects.toThrow(/installation pool/);
      expect(await installationMailboxRoom(appDb, installationDb)).toBeNull();
      const counted = (
        await db
          .select({ id: protectedObjects.id })
          .from(protectedObjects)
          .where(eq(protectedObjects.status, "active"))
      ).length;
      await db.insert(license).values({
        edition: "business",
        installationId: randomUUID(),
        mailboxLimit: counted + 5,
        active: true,
      });
      // Every active row of the earlier test counts but the shared mailbox: one place more.
      expect(await installationMailboxRoom(appDb, installationDb)).toBe(6);
    });
  },
);
