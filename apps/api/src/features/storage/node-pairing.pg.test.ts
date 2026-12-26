/**
 * Pairing a storage node against Postgres (docs/STORAGE-NODE.md, section 5): the code, the node's
 * two calls on the installation role, the check of the node (stubbed here; the real service is
 * covered by packages/core node.store.test.ts), and the target the admin saves from it.
 *
 * The client certificate is signed with openssl for the instance's public key, as
 * `restow-store pair` does with Go. Runs when RESTOW_TEST_DATABASE_URL points at a Postgres
 * server as a superuser and openssl is on the PATH; otherwise the suite is skipped.
 */
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateDek, kekFromBase64, parseNodeClientSecret, wrapDek } from "@restow/core";
import {
  auditLog,
  createDb,
  type Database,
  providers,
  secrets,
  storageNodePairings,
  storageTargets,
  tenantKeys,
  tenants,
  user,
} from "@restow/db";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { provisionTestRoles, type TestDatabaseRoles } from "../../testing/database-roles.js";
import {
  dropDatabase,
  recreateDatabase,
  testDatabaseAdminUrl,
} from "../snapshots/testing/explorer-fixture.js";

const DATABASE = "restow_api_storage_node_pairing_test";

function hasOpenssl(): boolean {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const env = { BETTER_AUTH_SECRET: "test-secret-for-the-pairing-token-hash-0123456789" };

describe.skipIf(!testDatabaseAdminUrl || !hasOpenssl())(
  "storage node pairing against Postgres",
  () => {
    let owner: Database;
    let appDb: Database;
    let installation: Database;
    let roles: TestDatabaseRoles | undefined;
    let tenantId: string;
    let otherTenantId: string;
    let dir: string;
    const adminId = randomUUID();
    const actor = { id: adminId, email: "admin@contoso.example", ip: "203.0.113.9" };
    let nodeCertificate: string;
    let otherNodeCertificate: string;

    beforeAll(async () => {
      const url = await recreateDatabase(testDatabaseAdminUrl as string, DATABASE);
      roles = await provisionTestRoles(url);
      process.env.DATABASE_URL = roles.appUrl;
      process.env.DATABASE_PROVIDER_URL = roles.providerUrl;
      const masterKey = randomBytes(32).toString("base64");
      process.env.RESTOW_MASTER_KEY = masterKey;
      owner = createDb(url);
      appDb = createDb(roles.appUrl);
      installation = createDb(roles.providerUrl);

      const [provider] = await owner.insert(providers).values({ name: "Provider" }).returning();
      const created = await owner
        .insert(tenants)
        .values([
          { providerId: provider?.id ?? "", name: "Contoso", slug: "contoso" },
          { providerId: provider?.id ?? "", name: "Fabrikam", slug: "fabrikam" },
        ])
        .returning();
      tenantId = created[0]?.id ?? "";
      otherTenantId = created[1]?.id ?? "";
      const kek = kekFromBase64(masterKey);
      for (const id of [tenantId, otherTenantId]) {
        await owner.insert(tenantKeys).values({
          tenantId: id,
          keyVersion: 1,
          encryptedDek: wrapDek(kek, generateDek(1)).toString("base64"),
          kekId: "env:RESTOW_MASTER_KEY",
        });
      }
      await owner
        .insert(user)
        .values({ id: adminId, name: "Admin", email: actor.email, emailVerified: true });

      dir = await mkdtemp(join(tmpdir(), "restow-node-pairing-"));
      for (const name of ["node", "other"]) {
        execFileSync(
          "openssl",
          [
            "req",
            "-x509",
            "-newkey",
            "ec",
            "-pkeyopt",
            "ec_paramgen_curve:P-256",
            "-nodes",
            "-keyout",
            join(dir, `${name}.key`),
            "-out",
            join(dir, `${name}.crt`),
            "-days",
            "3650",
            "-subj",
            `/CN=restow-store ${name}`,
          ],
          { stdio: "ignore" },
        );
      }
      nodeCertificate = await readFile(join(dir, "node.crt"), "utf8");
      otherNodeCertificate = await readFile(join(dir, "other.crt"), "utf8");
    }, 60_000);

    afterAll(async () => {
      const shared = await import("../../db.js");
      await Promise.all([
        shared.db.$client.end(),
        shared.providerDb.$client.end(),
        shared.authDb.$client.end(),
      ]);
      await appDb?.$client.end();
      await installation?.$client.end();
      await owner?.$client.end();
      await dropDatabase(testDatabaseAdminUrl as string, DATABASE);
      await roles?.drop(testDatabaseAdminUrl as string);
      if (dir) {
        await rm(dir, { recursive: true, force: true });
      }
    });

    /** What `restow-store pair` does: a client certificate for Restow's key, signed by the node. */
    async function signClientCertificate(publicKey: string, signer = "node"): Promise<string> {
      const pub = join(dir, `restow-${randomUUID()}.pub`);
      await writeFile(pub, publicKey);
      execFileSync(
        "openssl",
        [
          "req",
          "-new",
          "-newkey",
          "ec",
          "-pkeyopt",
          "ec_paramgen_curve:P-256",
          "-nodes",
          "-keyout",
          join(dir, "throwaway.key"),
          "-out",
          join(dir, "client.csr"),
          "-subj",
          "/CN=restow",
        ],
        { stdio: "ignore" },
      );
      execFileSync(
        "openssl",
        [
          "x509",
          "-req",
          "-in",
          join(dir, "client.csr"),
          "-force_pubkey",
          pub,
          "-CA",
          join(dir, `${signer}.crt`),
          "-CAkey",
          join(dir, `${signer}.key`),
          "-CAcreateserial",
          "-days",
          "3650",
          "-out",
          join(dir, "client.crt"),
        ],
        { stdio: "ignore" },
      );
      return readFile(join(dir, "client.crt"), "utf8");
    }

    const reachable = async () => ({
      protocol: 1,
      version: "0.7.0",
      minLockSeconds: 30 * 86_400,
      totalBytes: 4_000_000_000_000,
      freeBytes: 3_500_000_000_000,
    });

    it("pairs a node and makes a target of it; the code then is used up", async () => {
      const pairing = await import("./node-pairing.js");
      const { createTarget } = await import("./service.js");

      const started = await pairing.startPairing(
        appDb,
        tenantId,
        "https://restow.contoso.example",
        actor,
        { env },
      );
      expect(started.status).toBe("pending");
      const code = pairing.decodePairingCode(started.code);
      expect(code).toMatchObject({
        url: "https://restow.contoso.example",
        keyFingerprint: started.keyFingerprint,
      });
      const token = code?.token ?? "";

      // The token is stored as a keyed hash only.
      const [row] = await owner
        .select()
        .from(storageNodePairings)
        .where(eq(storageNodePairings.id, started.id));
      expect(row?.tokenHash).not.toContain(token);
      expect(JSON.stringify(row)).not.toContain(token);

      const key = await pairing.pairingKey(installation, token, env);
      expect(pairing.publicKeyFingerprint(key.publicKey)).toBe(started.keyFingerprint);

      const clientCertificate = await signClientCertificate(key.publicKey);
      let checkedWith: { url: string; fingerprint: string } | null = null;
      const paired = await pairing.completePairing(
        installation,
        appDb,
        {
          token,
          ip: "198.51.100.7",
          address: "https://10.0.0.5:8443",
          certificate: nodeCertificate,
          clientCertificate,
        },
        {
          env,
          check: async (location, credentials) => {
            checkedWith = { url: location.url, fingerprint: location.fingerprint };
            expect(credentials.privateKey).toContain("PRIVATE KEY");
            return reachable();
          },
        },
      );
      expect(checkedWith).toMatchObject({ url: "https://10.0.0.5:8443" });
      expect(paired).toMatchObject({
        status: "paired",
        node: { url: "https://10.0.0.5:8443", version: "0.7.0", minLockSeconds: 2_592_000 },
      });

      // The node calling again after a lost answer gets the same result.
      await expect(
        pairing.completePairing(
          installation,
          appDb,
          {
            token,
            ip: null,
            address: "https://10.0.0.5:8443",
            certificate: nodeCertificate,
            clientCertificate,
          },
          { env, check: reachable },
        ),
      ).resolves.toMatchObject({ status: "paired" });

      const target = await createTarget(
        appDb,
        tenantId,
        {
          kind: "node",
          name: "Offsite node",
          role: "copy",
          pairingId: started.id,
        },
        { ...actor, isProviderAdmin: false },
      );
      expect(target).toMatchObject({
        kind: "node",
        role: "copy",
        node: { url: "https://10.0.0.5:8443" },
      });
      expect(target.location).toMatch(/^node:\/\/10\.0\.0\.5:8443 /);

      const [stored] = await owner
        .select()
        .from(storageTargets)
        .where(eq(storageTargets.id, target.id));
      const [used] = await owner
        .select()
        .from(storageNodePairings)
        .where(eq(storageNodePairings.id, started.id));
      expect(used).toMatchObject({ targetId: target.id });
      expect(used?.usedAt).not.toBeNull();
      expect(stored?.secretRef).toBe(used?.clientSecretId);
      const [secret] = await owner
        .select()
        .from(secrets)
        .where(eq(secrets.id, stored?.secretRef ?? ""));
      expect(secret?.kind).toBe("node_client");
      const { readSecret } = await import("../../lib/secrets.js");
      const plaintext = await readSecret(appDb, { id: stored?.secretRef ?? "", tenantId });
      expect(parseNodeClientSecret(plaintext ?? "")).toMatchObject({
        certificate: expect.stringContaining("BEGIN CERTIFICATE"),
      });

      // Used up: no second key, no second target.
      await expect(pairing.pairingKey(installation, token, env)).rejects.toMatchObject({
        status: 401,
      });
      await expect(
        createTarget(
          appDb,
          tenantId,
          { kind: "node", name: "Again", role: "copy", pairingId: started.id },
          { ...actor, isProviderAdmin: false },
        ),
      ).rejects.toMatchObject({ status: 409 });

      const audits = await owner
        .select({ action: auditLog.action })
        .from(auditLog)
        .where(and(eq(auditLog.tenantId, tenantId), eq(auditLog.target, started.id)));
      expect(audits.map((entry) => entry.action).sort()).toEqual([
        "storage.node.paired",
        "storage.node.pairing_started",
      ]);
    });

    it("refuses a client certificate the node did not sign, a foreign key and a wrong token [NODE-005]", async () => {
      const pairing = await import("./node-pairing.js");
      const started = await pairing.startPairing(
        appDb,
        tenantId,
        "https://restow.contoso.example",
        actor,
        { env },
      );
      const token = pairing.decodePairingCode(started.code)?.token ?? "";
      const key = await pairing.pairingKey(installation, token, env);

      // Signed by another key than the node's own.
      const foreignSigner = await signClientCertificate(key.publicKey, "other");
      await expect(
        pairing.completePairing(
          installation,
          appDb,
          {
            token,
            ip: null,
            address: "https://10.0.0.5:8443",
            certificate: nodeCertificate,
            clientCertificate: foreignSigner,
          },
          { env, check: reachable },
        ),
      ).rejects.toMatchObject({ status: 400 });

      // For another key than this instance's.
      const other = await pairing.startPairing(
        appDb,
        otherTenantId,
        "https://restow.contoso.example",
        actor,
        { env },
      );
      const otherKey = await pairing.pairingKey(
        installation,
        pairing.decodePairingCode(other.code)?.token ?? "",
        env,
      );
      const wrongKey = await signClientCertificate(otherKey.publicKey);
      await expect(
        pairing.completePairing(
          installation,
          appDb,
          {
            token,
            ip: null,
            address: "https://10.0.0.5:8443",
            certificate: nodeCertificate,
            clientCertificate: wrongKey,
          },
          { env, check: reachable },
        ),
      ).rejects.toMatchObject({ status: 400 });

      // Plain HTTP to the node is never accepted.
      const good = await signClientCertificate(key.publicKey);
      await expect(
        pairing.completePairing(
          installation,
          appDb,
          {
            token,
            ip: null,
            address: "http://10.0.0.5:8443",
            certificate: nodeCertificate,
            clientCertificate: good,
          },
          { env, check: reachable },
        ),
      ).rejects.toMatchObject({ status: 400 });

      await expect(
        pairing.pairingKey(installation, `rsn_${"x".repeat(40)}`, env),
      ).rejects.toMatchObject({ status: 401 });
    });

    it("keeps the code usable when Restow cannot reach the node, and takes no second node", async () => {
      const pairing = await import("./node-pairing.js");
      const started = await pairing.startPairing(
        appDb,
        tenantId,
        "https://restow.contoso.example",
        actor,
        { env },
      );
      const token = pairing.decodePairingCode(started.code)?.token ?? "";
      const key = await pairing.pairingKey(installation, token, env);
      const clientCertificate = await signClientCertificate(key.publicKey);
      const input = {
        token,
        ip: null,
        address: "https://10.0.0.5:8443",
        certificate: nodeCertificate,
        clientCertificate,
      };

      await expect(
        pairing.completePairing(installation, appDb, input, {
          env,
          check: async () =>
            Promise.reject(Object.assign(new Error("refused"), { code: "ECONNREFUSED" })),
        }),
      ).rejects.toMatchObject({ status: 502 });
      expect((await pairing.getPairing(appDb, tenantId, started.id)).status).toBe("pending");

      await expect(
        pairing.completePairing(installation, appDb, input, { env, check: reachable }),
      ).resolves.toMatchObject({ status: "paired" });

      const otherClient = await signClientCertificate(key.publicKey, "other");
      await expect(
        pairing.completePairing(
          installation,
          appDb,
          { ...input, certificate: otherNodeCertificate, clientCertificate: otherClient },
          { env, check: reachable },
        ),
      ).rejects.toMatchObject({ status: 409 });

      // Withdrawn: the key is deleted and the pairing can no longer be saved.
      const revoked = await pairing.revokePairing(appDb, tenantId, started.id, actor);
      expect(revoked.status).toBe("revoked");
      const [row] = await owner
        .select()
        .from(storageNodePairings)
        .where(eq(storageNodePairings.id, started.id));
      expect(row?.clientSecretId).toBeNull();

      // Another tenant does not see it.
      await expect(pairing.getPairing(appDb, otherTenantId, started.id)).rejects.toMatchObject({
        status: 404,
      });
    });
  },
);
