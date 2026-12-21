/**
 * Postgres-backed test of the command palette's search across tenants (service.ts) on the
 * installation role:
 *
 *   - objects are found by display name, address, UPN and external id, machines by host name and
 *     display name, each with its tenant;
 *   - a name that starts with the search comes before one that only contains it;
 *   - a member limited to some tenants finds in those only, and a tenant being deleted is skipped;
 *   - `%` and `_` in the search are plain characters, not wildcards;
 *   - fewer than two characters find nothing.
 *
 * Runs when RESTOW_TEST_DATABASE_URL points at a Postgres server; without it the suite is skipped.
 */
import { randomBytes, randomUUID } from "node:crypto";
import {
  createDb,
  type Database,
  endpoints,
  protectedObjects,
  providers,
  sources,
  tenants,
  users,
} from "@restow/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ProviderAccess } from "../../lib/provider-access.js";
import { provisionTestRoles, type TestDatabaseRoles } from "../../testing/database-roles.js";
import {
  dropDatabase,
  recreateDatabase,
  testDatabaseAdminUrl,
} from "../snapshots/testing/explorer-fixture.js";

const DATABASE = "restow_api_palette_search_test";

function one<T>(rows: readonly T[]): T {
  const [first] = rows;
  if (first === undefined) throw new Error("insert returned no row");
  return first;
}

describe.skipIf(!testDatabaseAdminUrl)("the command palette's search across tenants", () => {
  let owner: Database;
  let installationDb: Database;
  let roles: TestDatabaseRoles | undefined;
  let service: typeof import("./service.js");
  let alpha: string;
  let beta: string;
  let gamma: string;

  const limitedTo = (...tenantIds: string[]): ProviderAccess => ({
    role: "technician",
    allTenants: false,
    tenantIds: new Set(tenantIds),
  });

  const search = async (text: string, access: ProviderAccess | null = null) =>
    service.searchPalette(
      installationDb,
      await service.searchableTenants(installationDb, access),
      text,
    );

  beforeAll(async () => {
    const url = await recreateDatabase(testDatabaseAdminUrl as string, DATABASE);
    roles = await provisionTestRoles(url);
    process.env.DATABASE_URL = roles.appUrl;
    process.env.DATABASE_PROVIDER_URL = roles.providerUrl;
    process.env.RESTOW_MASTER_KEY = randomBytes(32).toString("base64");
    process.env.BETTER_AUTH_SECRET = randomBytes(32).toString("base64");
    owner = createDb(url);
    installationDb = createDb(roles.providerUrl);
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
    gamma = await tenant("Gamma");

    const source = async (tenantId: string) =>
      one(
        await owner
          .insert(sources)
          .values({ tenantId, kind: "m365", name: `M365 ${tenantId.slice(0, 4)}` } as never)
          .returning({ id: sources.id }),
      ).id;
    const object = async (
      tenantId: string,
      sourceId: string,
      values: { displayName: string | null; externalId: string; email?: string; upn?: string },
    ) => {
      let userId: string | undefined;
      if (values.email) {
        userId = one(
          await owner
            .insert(users)
            .values({ tenantId, email: values.email, upn: values.upn ?? null } as never)
            .returning({ id: users.id }),
        ).id;
      }
      await owner.insert(protectedObjects).values({
        tenantId,
        sourceId,
        kind: "mailbox",
        externalId: values.externalId,
        displayName: values.displayName,
        status: "active",
        ...(userId ? { userId } : {}),
      } as never);
    };
    const machine = async (tenantId: string, hostname: string, displayName: string | null) => {
      await owner.insert(endpoints).values({
        tenantId,
        hostname,
        displayName,
        os: "linux",
        arch: "amd64",
        profile: "server",
        secretHash: randomUUID(),
        config: {} as never,
      });
    };

    const alphaSource = await source(alpha);
    const betaSource = await source(beta);
    const gammaSource = await source(gamma);
    await object(alpha, alphaSource, {
      displayName: "Anna Müller",
      externalId: "ext-anna",
      email: "anna.mueller@alpha.example",
    });
    await object(alpha, alphaSource, {
      displayName: "Buchhaltung Müller",
      externalId: "ext-buha",
    });
    await object(beta, betaSource, {
      displayName: null,
      externalId: "ext-mail",
      email: "service@beta.example",
      upn: "svc_100%@beta.example",
    });
    await object(gamma, gammaSource, { displayName: "Müller Gamma", externalId: "ext-gamma" });
    await machine(alpha, "web01", "Webserver Alpha");
    await machine(beta, "srv-muell", null);
    // Gamma is being deleted: nothing of it is found any more.
    await owner
      .update(tenants)
      .set({ status: "deleting" } as never)
      .where(eq(tenants.id, gamma));
  }, 120_000);

  afterAll(async () => {
    await Promise.all([owner?.$client.end(), installationDb?.$client.end()]);
    await dropDatabase(testDatabaseAdminUrl as string, DATABASE);
    await roles?.drop(testDatabaseAdminUrl as string);
  }, 30_000);

  it("finds objects by name, address and UPN, and machines by host and display name", async () => {
    const byName = await search("müller");
    expect(byName.objects.map((hit) => [hit.tenantName, hit.displayName])).toEqual([
      ["Alpha", "Anna Müller"],
      ["Alpha", "Buchhaltung Müller"],
    ]);
    expect((await search("anna.mueller@")).objects.map((hit) => hit.email)).toEqual([
      "anna.mueller@alpha.example",
    ]);
    expect((await search("svc_100")).objects.map((hit) => hit.externalId)).toEqual(["ext-mail"]);
    expect((await search("ext-buha")).objects).toHaveLength(1);
    const machines = await search("web");
    expect(machines.machines).toEqual([
      {
        tenantId: alpha,
        tenantName: "Alpha",
        id: expect.any(String),
        hostname: "web01",
        displayName: "Webserver Alpha",
        revoked: false,
      },
    ]);
    expect((await search("muell")).machines.map((hit) => hit.hostname)).toEqual(["srv-muell"]);
  });

  it("puts a name that starts with the search before one that contains it", async () => {
    expect((await search("buch")).objects.map((hit) => hit.displayName)).toEqual([
      "Buchhaltung Müller",
    ]);
    // "Müller" starts nothing in Alpha but is contained twice; the order is then by name.
    const hits = (await search("ller")).objects.map((hit) => hit.displayName);
    expect(hits).toEqual(["Anna Müller", "Buchhaltung Müller"]);
  });

  it("finds in the tenants a limited member may enter only", async () => {
    expect((await search("example", limitedTo(beta))).objects.map((hit) => hit.tenantId)).toEqual([
      beta,
    ]);
    expect((await search("web", limitedTo(beta))).machines).toEqual([]);
    expect(await search("müller", limitedTo())).toEqual({ objects: [], machines: [] });
  });

  it("reads % and _ as plain characters and needs two characters", async () => {
    expect((await search("100%")).objects.map((hit) => hit.externalId)).toEqual(["ext-mail"]);
    expect((await search("%")).objects).toEqual([]);
    expect((await search("__")).objects).toEqual([]);
    expect((await search("a")).objects).toEqual([]);
  });
});
