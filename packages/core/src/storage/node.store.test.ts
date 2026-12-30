/**
 * The storage node backend (node.ts) against the real service `restow-store` (agent/cmd/restow-store):
 * the node's rules as Restow sees them (an overwrite or deletion under lock is ObjectLockedError,
 * a lock date only grows, backup data gets the minimum lock unasked), reading with ranges, listing
 * with sizes, the pinned certificate on both sides.
 *
 * Runs when RESTOW_STORE_BIN names a built restow-store (`go build -o … ./cmd/restow-store` in
 * agent/) and openssl is on the PATH; otherwise the suite is skipped.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ObjectLockedError } from "./backend.js";
import { certificateFingerprint, NodeStorageBackend } from "./node.js";
import { runDeleteAttemptDrill } from "./node-drill.js";

const bin = process.env.RESTOW_STORE_BIN;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        typeof address === "object" && address ? resolve(address.port) : reject(),
      );
    });
  });
}

function clientIdentity(dir: string, name: string) {
  const key = join(dir, `${name}.key`);
  const cert = join(dir, `${name}.crt`);
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "1",
      "-subj",
      `/CN=${name}`,
    ],
    { stdio: "ignore" },
  );
  const certificate = readFileSync(cert, "utf8");
  return {
    certificate,
    privateKey: readFileSync(key, "utf8"),
    fingerprint: certificateFingerprint(certificate),
  };
}

describe.skipIf(!bin)("the storage node as a storage target", () => {
  let dir: string;
  let child: ChildProcess;
  let backend: NodeStorageBackend;
  let stranger: NodeStorageBackend;
  let wrongPin: NodeStorageBackend;
  const pack = "tenants/t1/packs/ab/abcdef";

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "restow-store-"));
    const root = join(dir, "node");
    const restow = clientIdentity(dir, "restow");
    const other = clientIdentity(dir, "stranger");
    const fingerprint = execFileSync(bin as string, ["fingerprint", "--root", root], {
      encoding: "utf8",
    }).trim();
    const nodeCertificate = readFileSync(join(root, "node.crt"), "utf8");
    expect(certificateFingerprint(nodeCertificate)).toBe(fingerprint);
    const otherNode = clientIdentity(dir, "impostor");
    writeFileSync(
      join(root, "clients.json"),
      JSON.stringify([{ fingerprint: restow.fingerprint, role: "server" }]),
    );
    const port = await freePort();
    child = spawn(bin as string, ["serve", "--root", root, "--listen", `127.0.0.1:${port}`], {
      stdio: "ignore",
    });
    const url = `https://127.0.0.1:${port}`;
    backend = new NodeStorageBackend({ url, certificate: nodeCertificate }, restow);
    stranger = new NodeStorageBackend({ url, certificate: nodeCertificate }, other);
    wrongPin = new NodeStorageBackend({ url, certificate: otherNode.certificate }, restow);
    for (let attempt = 0; attempt < 50; attempt++) {
      try {
        await backend.state();
        return;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    throw new Error("restow-store did not start");
  }, 30_000);

  afterAll(() => {
    for (const b of [backend, stranger, wrongPin]) b?.close();
    child?.kill();
    rmSync(dir, { recursive: true, force: true });
  });

  it("writes, reads whole and in ranges, heads, lists with sizes", async () => {
    await backend.put(pack, Buffer.from("0123456789"));
    await backend.put(
      "tenants/t1/staging/run/s1",
      Readable.from([Buffer.from("stream"), Buffer.from("ed")]),
    );
    expect((await backend.get(pack)).toString()).toBe("0123456789");
    const range = await backend.getRange(pack, 2, 4);
    const chunks: Buffer[] = [];
    for await (const chunk of range) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe("234");
    expect(await backend.head(pack)).toMatchObject({ size: 10 });
    expect(await backend.head("tenants/t1/packs/zz/none")).toBeNull();
    await expect(backend.get("tenants/t1/packs/zz/none")).rejects.toMatchObject({
      name: "NotFound",
    });
    expect(await backend.listWithSizes("tenants/t1/")).toEqual([
      { key: pack, size: 10 },
      { key: "tenants/t1/staging/run/s1", size: 8 },
    ]);
    expect(await backend.list("tenants/t1/staging/")).toEqual(["tenants/t1/staging/run/s1"]);
    expect(await backend.rootState()).toBe("present");
    expect((await backend.state()).minLockSeconds).toBe(30 * 86_400);
  });

  it("refuses to overwrite or delete backup data under its lock, and a lock only grows [NODE-001]", async () => {
    await expect(backend.put(pack, Buffer.from("changed"))).rejects.toBeInstanceOf(
      ObjectLockedError,
    );
    // The same bytes again succeed: a repeated upload after an interruption.
    await backend.put(pack, Buffer.from("0123456789"));
    await expect(backend.delete(pack)).rejects.toBeInstanceOf(ObjectLockedError);
    const retention = await backend.retention(pack);
    expect(retention?.mode).toBe("COMPLIANCE");
    const until = retention?.retainUntil as Date;
    // Locked for the minimum though no date was sent.
    expect(until.getTime()).toBeGreaterThan(Date.now() + 29 * 86_400_000);
    const later = new Date(until.getTime() + 86_400_000);
    await backend.setRetention(pack, later, "COMPLIANCE");
    expect((await backend.retention(pack))?.retainUntil?.getTime()).toBe(
      Math.floor(later.getTime() / 1000) * 1000,
    );
    await expect(backend.setRetention(pack, until, "COMPLIANCE")).rejects.toMatchObject({
      status: 409,
      code: "cannot_shorten",
    });
    // Transient data is the server's to remove; a missing key is no error.
    await backend.delete("tenants/t1/staging/run/s1");
    await backend.delete("tenants/t1/staging/run/s1");
    expect(await backend.retention("tenants/t1/staging/none")).toBeNull();
  });

  it("talks to the paired node only, and only with a paired certificate [NODE-005]", async () => {
    // A node whose certificate is not the one kept at pairing is refused before any request.
    await expect(wrongPin.state()).rejects.toThrow();
    await expect(stranger.state()).rejects.toThrow();
  });

  it("returns its status signed with the certificate kept at pairing [NODE-007]", async () => {
    const status = await backend.status();
    expect(status).toMatchObject({ protocol: 1, delivery: "binary", minLockSeconds: 30 * 86_400 });
    expect(status.paired.server).toBe(1);
    expect(status.clock.pendingSeconds).toBe(0);
    expect(status.space?.totalBytes).toBeGreaterThan(0);
  });

  it("refuses the delete attempt of the emergency drill, and the drill reaches drill objects only [NODE-020]", async () => {
    const result = await runDeleteAttemptDrill(backend, "t1");
    expect(result.steps.map((s) => `${s.step}:${s.result}:${s.answer}`)).toEqual([
      "write:ok:written",
      expect.stringMatching(/^locked:ok:locked until /),
      "delete:ok:409 locked",
      "overwrite:ok:409 locked",
      "shorten:ok:409 cannot_shorten",
      "unchanged:ok:unchanged",
    ]);
    expect(result.outcome).toBe("passed");
    await expect(backend.drillAttempt("delete", pack, Buffer.alloc(0))).rejects.toThrow(
      /drill objects only/,
    );
  });
});
