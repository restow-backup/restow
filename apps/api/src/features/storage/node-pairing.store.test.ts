/**
 * Pairing across both real sides: `restow-store pair` (agent/internal/store/pair.go) redeems a code
 * made like Restow's, and Restow's own check (`checkNode`, node-pairing.ts) connects to the running
 * `restow-store serve` with the client certificate the node signed. Proves that the code, the key
 * fingerprint, the certificates and the pinning agree between Go and Node.
 *
 * Runs when RESTOW_STORE_BIN names a built restow-store (see packages/core node.store.test.ts);
 * otherwise the suite is skipped. No database: the HTTP side of Restow is played here.
 */
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateStorageLocation } from "@restow/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkNode, encodePairingCode, publicKeyFingerprint } from "./node-pairing.js";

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

/** Wait until something accepts connections on the port (the started service). */
async function waitForPort(port: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const open = await new Promise<boolean>((resolve) => {
      const socket = connect(port, "127.0.0.1");
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => resolve(false));
    });
    if (open) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`nothing listens on port ${port}`);
}

describe.skipIf(!bin)("pairing with the real restow-store", () => {
  let dir: string;
  let root: string;
  let node: ChildProcess | undefined;
  let restow: Server | undefined;
  let nodeUrl: string;
  let restowUrl: string;
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const privatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const token = `rsn_${"a".repeat(40)}`;
  let checked: Awaited<ReturnType<typeof checkNode>> | null = null;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "restow-pair-"));
    root = join(dir, "node");
    const nodePort = await freePort();
    nodeUrl = `https://127.0.0.1:${nodePort}`;
    node = spawn(bin as string, ["serve", "--root", root, "--listen", `127.0.0.1:${nodePort}`], {
      stdio: "ignore",
    });
    // The service listens a moment after it starts; pairing before that finds nobody.
    await waitForPort(nodePort);

    // Restow's two routes as node-pairing-routes.ts answers them.
    restow = createHttpServer((request, response) => {
      if (request.headers.authorization !== `Bearer ${token}`) {
        response.writeHead(401).end();
        return;
      }
      if (request.method === "GET") {
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ publicKey: publicPem, protocol: 1 }));
        return;
      }
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", async () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          address: string;
          certificate: string;
          clientCertificate: string;
        };
        const validation = validateStorageLocation("node", {
          url: body.address,
          certificate: body.certificate,
        });
        if (!validation.ok || validation.location.kind !== "node") {
          response.writeHead(400).end();
          return;
        }
        try {
          checked = await checkNode(validation.location, {
            certificate: body.clientCertificate,
            privateKey: privatePem,
          });
          response
            .writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify({ status: "paired" }));
        } catch (error) {
          response
            .writeHead(502, { "content-type": "application/json" })
            .end(JSON.stringify({ title: "Node not reachable", detail: String(error) }));
        }
      });
    });
    const restowPort = await freePort();
    await new Promise<void>((resolve) => restow?.listen(restowPort, "127.0.0.1", resolve));
    restowUrl = `http://127.0.0.1:${restowPort}`;
  }, 30_000);

  afterAll(() => {
    node?.kill();
    restow?.close();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function pair(code: string): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      execFile(
        bin as string,
        ["pair", "--root", root, "--code", code, "--address", nodeUrl],
        { timeout: 60_000 },
        (error, stdout, stderr) =>
          resolve({ code: error ? Number(error.code ?? 1) : 0, stdout, stderr }),
      );
    });
  }

  it("refuses a code that names another key, and pairs with the right one [NODE-005]", async () => {
    const wrong = await pair(
      encodePairingCode({ url: restowUrl, token, keyFingerprint: "0".repeat(64) }),
    );
    expect(wrong.code).not.toBe(0);
    expect(wrong.stderr).toContain("not the one named in the code");

    const keyFingerprint = publicKeyFingerprint(publicPem);
    const result = await pair(encodePairingCode({ url: restowUrl, token, keyFingerprint }));
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(keyFingerprint);
    expect(checked).toMatchObject({ protocol: 1, minLockSeconds: 30 * 86_400 });

    const clients = JSON.parse(readFileSync(join(root, "clients.json"), "utf8")) as unknown[];
    expect(clients).toHaveLength(1);
  }, 90_000);
});
