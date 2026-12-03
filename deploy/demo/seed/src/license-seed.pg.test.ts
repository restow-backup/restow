/**
 * The demo seed gives a fresh installation the installation id of its licence
 * key (license-seed.ts) against a real Postgres with the full Restow schema.
 * Runs when RESTOW_TEST_DATABASE_URL points at a Postgres server as a superuser;
 * skipped otherwise.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { createDb } from "@restow/db";
import { runMigrations } from "@restow/db/migrate";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { pinInstallationId } from "./license-seed.js";

const adminUrl = process.env.RESTOW_TEST_DATABASE_URL;
const DATABASE = `restow_demo_license_test_${randomBytes(4).toString("hex")}`;

function urlFor(base: string, database: string): string {
  const url = new URL(base);
  url.pathname = `/${database}`;
  return url.toString();
}

describe.skipIf(!adminUrl)("pinning the demo's installation id against Postgres", () => {
  let url: string;
  let pool: ReturnType<typeof createDb>["$client"];

  const ids = async () =>
    (await pool.query<{ id: string }>("select id from settings")).rows.map((row) => row.id);

  beforeAll(async () => {
    const admin = createDb(adminUrl as string).$client;
    try {
      await admin.query(`CREATE DATABASE ${DATABASE}`);
    } finally {
      await admin.end();
    }
    url = urlFor(adminUrl as string, DATABASE);
    await runMigrations(url);
    pool = createDb(url).$client;
  }, 120_000);

  beforeEach(async () => {
    await pool.query("delete from settings");
  });

  afterAll(async () => {
    await pool?.end();
    if (adminUrl) {
      const admin = createDb(adminUrl).$client;
      try {
        await admin.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
      } finally {
        await admin.end();
      }
    }
  });

  it("gives an installation without settings the key's id", async () => {
    const id = randomUUID();
    await pinInstallationId(url, id);
    expect(await ids()).toEqual([id]);
  });

  it("replaces the id of an installation that has not been set up", async () => {
    await pool.query("insert into settings (id) values ($1)", [randomUUID()]);
    const id = randomUUID();
    await pinInstallationId(url, id);
    expect(await ids()).toEqual([id]);
  });

  it("never changes the id of an installation that went through the setup", async () => {
    const existing = randomUUID();
    await pool.query("insert into settings (id, setup_completed_at) values ($1, now())", [
      existing,
    ]);
    await pinInstallationId(url, randomUUID());
    expect(await ids()).toEqual([existing]);
  });
});
