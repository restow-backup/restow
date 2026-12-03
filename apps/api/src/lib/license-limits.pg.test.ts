/**
 * The limits of a licence key (docs/LICENSING.md "Limits"), against Postgres: a further customer
 * tenant is refused at the key's tenant limit (the own organisation never counts), and an
 * imported list of IMAP accounts that would go beyond the mailbox limit is refused as a whole,
 * with nothing of it stored; shared mailboxes do not count, and nothing that is protected changes.
 *
 * Needs RESTOW_TEST_DATABASE_URL (a superuser); skipped otherwise.
 */
import { protectedObjects, sources, tenants } from "@restow/db";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type EndpointFixture,
  startFixture,
  testDatabaseAdminUrl,
} from "../features/endpoints/testing/fixture.js";

const DATABASE = "restow_api_license_limits_test";

describe.skipIf(!testDatabaseAdminUrl)("the limits of a licence key [LICENSE-011]", () => {
  let fixture: EndpointFixture;
  let limits = { mailboxes: null as number | null, tenants: null as number | null };
  const actor = { userId: null, label: "admin@contoso.example", ip: "192.0.2.1" };

  beforeAll(async () => {
    fixture = await startFixture(DATABASE);
    const { registerApiExtension } = await import("../extensions.js");
    registerApiExtension({
      name: "licence-limits-test",
      featureGate: {
        isEnabled: async () => true,
        limits: async () => limits,
      },
    });
  }, 90_000);

  afterAll(async () => {
    const { resetExtensionsForTesting } = await import("../extensions.js");
    resetExtensionsForTesting();
    await fixture?.cleanup();
  });

  it("refuses a further customer tenant at the tenant limit, never the own organisation", async () => {
    const { assertTenantRoom, customerTenantsInUse, LICENSE_LIMIT_PROBLEM } = await import(
      "./license-limits.js"
    );
    const { providerDb } = await import("../db.js");
    const inUse = await customerTenantsInUse(providerDb);
    limits = { mailboxes: null, tenants: inUse + 1 };
    await expect(assertTenantRoom()).resolves.toBeUndefined();
    limits = { mailboxes: null, tenants: inUse };
    await expect(assertTenantRoom()).rejects.toMatchObject({
      status: 409,
      type: LICENSE_LIMIT_PROBLEM,
      extensions: { kind: "tenants", limit: inUse, inUse },
    });
    // A tenant being deleted does not count.
    await fixture.db
      .update(tenants)
      .set({ status: "deleting" })
      .where(eq(tenants.id, fixture.otherTenantId));
    await expect(assertTenantRoom()).resolves.toBeUndefined();
    await fixture.db
      .update(tenants)
      .set({ status: "active" })
      .where(eq(tenants.id, fixture.otherTenantId));
    limits = { mailboxes: null, tenants: null };
  });

  it("refuses an IMAP list beyond the mailbox limit as a whole, and takes one that fits", async () => {
    const { mailboxRoom, LICENSE_LIMIT_PROBLEM } = await import("./license-limits.js");
    const { importAccounts } = await import("../features/directory/service.js");
    const { db: appDb } = await import("../db.js");
    const [source] = await fixture.db
      .insert(sources)
      .values({ tenantId: fixture.tenantId, kind: "imap", name: "Mail host", status: "active" })
      .returning();
    const sourceId = source?.id as string;
    const accounts = (names: string[]) =>
      names.map((name) => ({ line: null, login: `${name}@contoso.example` }));

    limits = { mailboxes: 2, tenants: null };
    expect(await mailboxRoom()).toMatchObject({ limit: 2, room: 2 });
    await expect(
      importAccounts(appDb, fixture.tenantId, sourceId, accounts(["a", "b", "c"]), actor, {
        dryRun: false,
      }),
    ).rejects.toMatchObject({
      status: 409,
      type: LICENSE_LIMIT_PROBLEM,
      extensions: { kind: "mailboxes", limit: 2 },
    });
    // Nothing of the refused list was stored.
    expect(
      await fixture.db
        .select()
        .from(protectedObjects)
        .where(eq(protectedObjects.sourceId, sourceId)),
    ).toEqual([]);

    await importAccounts(appDb, fixture.tenantId, sourceId, accounts(["a", "b"]), actor, {
      dryRun: false,
    });
    expect(await mailboxRoom()).toMatchObject({ inUse: 2, room: 0 });
    // A lower limit later stops nothing: the protected accounts stay active.
    limits = { mailboxes: 1, tenants: null };
    const active = await fixture.db
      .select()
      .from(protectedObjects)
      .where(and(eq(protectedObjects.sourceId, sourceId), eq(protectedObjects.status, "active")));
    expect(active).toHaveLength(2);
    limits = { mailboxes: null, tenants: null };
  });
});
