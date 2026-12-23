/**
 * The worker's job around the copy of the storage node's installer ISO (docs/STORAGE-NODE.md 9.1):
 * where it writes, and that only a pass worth another try soon (the network) makes the queue retry
 * it. The download itself is tested in @restow/core (node-installer-fetch.test.ts).
 */
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type NodeInstallerFetchOptions,
  noopLogger,
  releaseKeyLineForTests,
  signReleaseForTests,
} from "@restow/core";
import { afterAll, describe, expect, it } from "vitest";
import {
  endpointNodeInstaller,
  NodeInstallerRetryError,
  nodeInstallerOptionsFromEnv,
} from "./node-installer.js";

const { privateKey } = generateKeyPairSync("ed25519");
const KEY = releaseKeyLineForTests(privateKey);
const FILE = "restow-node-installer_0.7.0_amd64.iso";
const deps = { runtime: { logger: noopLogger } } as unknown as Parameters<
  typeof endpointNodeInstaller
>[0];
const temps: string[] = [];

async function temp(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterAll(async () => {
  for (const dir of temps) await rm(dir, { recursive: true, force: true });
});

async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function options(dropped?: Buffer): Promise<NodeInstallerFetchOptions> {
  const root = await temp("restow-worker-node-agent-");
  await mkdir(join(root, "0.7.0"), { recursive: true });
  const hash = dropped ? createHash("sha256").update(dropped).digest("hex") : "c".repeat(64);
  const sums = `${hash}  node/${FILE}\n`;
  await writeFile(join(root, "0.7.0", "SHA256SUMS"), sums);
  await writeFile(join(root, "0.7.0", "SHA256SUMS.sig"), signReleaseForTests(privateKey, sums));
  const storeDir = await temp("restow-worker-node-store-");
  if (dropped) {
    await mkdir(join(storeDir, "import"), { recursive: true });
    await writeFile(join(storeDir, "import", FILE), dropped);
  }
  return {
    root,
    key: KEY,
    storeDir,
    bases: [`http://127.0.0.1:${await closedPort()}/restow-backup/restow`],
    freeBytes: async () => null,
    http: {
      allowInsecureHttp: true,
      allowPrivateNetworks: true,
      proxy: { https: null, http: null, noProxy: [] },
    },
  };
}

describe("endpointNodeInstaller", () => {
  it("reads its store from the environment", () => {
    expect(nodeInstallerOptionsFromEnv({ RESTOW_NODE_ISO_STORE_DIR: "/srv/node-iso" })).toEqual({
      storeDir: "/srv/node-iso",
    });
  });

  it("takes the copy from the import folder", async () => {
    const result = await endpointNodeInstaller(deps, await options(Buffer.alloc(500, 1)));
    expect(result.state).toMatchObject({ status: "verified", fileName: FILE });
  });

  it("makes the queue retry when the release page cannot be reached", async () => {
    await expect(endpointNodeInstaller(deps, await options())).rejects.toBeInstanceOf(
      NodeInstallerRetryError,
    );
  });
});
