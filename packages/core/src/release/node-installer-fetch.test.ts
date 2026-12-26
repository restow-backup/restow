/**
 * The copy of the storage node's installer ISO on this instance (docs/STORAGE-NODE.md 9.1): taken
 * only with the SHA-256 of the release's signed checksums, from the first repository that has the
 * release, continued after a cut-off, and from the drop folder without any download.
 */
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { nodeInstallerFileName } from "./node-installer.js";
import {
  fetchNodeInstaller,
  localNodeInstaller,
  markNodeInstallerQueued,
  type NodeInstallerFetchOptions,
  readNodeInstallerFetchState,
} from "./node-installer-fetch.js";
import { releaseKeyLineForTests, signReleaseForTests } from "./sshsig.js";

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const VERSION = "0.7.0";
const FILE = nodeInstallerFileName(VERSION);
const ISO = Buffer.alloc(200_000, 5);
const { privateKey } = generateKeyPairSync("ed25519");
const KEY = releaseKeyLineForTests(privateKey);

const temps: string[] = [];
async function temp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

async function agentRoot(iso: Buffer = ISO): Promise<string> {
  const root = await temp("restow-node-fetch-agent-");
  await mkdir(join(root, VERSION), { recursive: true });
  const sums = `${"a".repeat(64)}  linux-amd64/restow-agent\n${sha(iso)}  node/${FILE}\n`;
  await writeFile(join(root, VERSION, "SHA256SUMS"), sums);
  await writeFile(join(root, VERSION, "SHA256SUMS.sig"), signReleaseForTests(privateKey, sums));
  return root;
}

/** A release host: `/<repo>/releases/download/<tag>/<name>`, Range requests, one cut-off. */
class Releases {
  readonly assets = new Map<string, { bytes: Buffer; cutAfter?: number }>();
  readonly requests: string[] = [];
  private cut = new Set<string>();
  private server = http.createServer((request, response) => this.handle(request, response));
  port = 0;

  async start() {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.port = (this.server.address() as AddressInfo).port;
  }

  async stop() {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  base(repository: string): string {
    return `http://127.0.0.1:${this.port}/${repository}`;
  }

  put(repository: string, bytes: Buffer, cutAfter?: number) {
    this.assets.set(`/${repository}/releases/download/v${VERSION}/${FILE}`, { bytes, cutAfter });
  }

  private handle(request: IncomingMessage, response: ServerResponse) {
    const path = new URL(request.url ?? "/", "http://x").pathname;
    this.requests.push(path);
    const asset = this.assets.get(path);
    if (!asset) {
      response.writeHead(404).end();
      return;
    }
    const range = /^bytes=(\d+)-$/.exec(request.headers.range ?? "");
    const start = range ? Number(range[1]) : 0;
    const body = asset.bytes.subarray(start);
    const headers: Record<string, string> = { "content-length": String(body.length) };
    if (range)
      headers["content-range"] = `bytes ${start}-${asset.bytes.length - 1}/${asset.bytes.length}`;
    response.writeHead(range ? 206 : 200, headers);
    if (asset.cutAfter !== undefined && !this.cut.has(path)) {
      this.cut.add(path);
      response.write(body.subarray(0, asset.cutAfter), () => {
        setTimeout(() => response.destroy(), 50);
      });
      return;
    }
    response.end(body);
  }
}

const releases = new Releases();
beforeAll(() => releases.start());
afterAll(async () => {
  await releases.stop();
  await Promise.all(temps.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function options(
  extra: Partial<NodeInstallerFetchOptions> = {},
): Promise<NodeInstallerFetchOptions> {
  return {
    root: await agentRoot(),
    key: KEY,
    storeDir: await temp("restow-node-fetch-store-"),
    bases: [releases.base("restow-backup/restow")],
    freeBytes: async () => null,
    http: {
      allowInsecureHttp: true,
      allowPrivateNetworks: true,
      proxy: { https: null, http: null, noProxy: [] },
    },
    ...extra,
  };
}

describe("fetchNodeInstaller", () => {
  it("downloads the release's ISO and keeps it with its hash", async () => {
    releases.put("restow-backup/restow", ISO);
    const opts = await options();
    await markNodeInstallerQueued(opts.storeDir as string, {
      version: VERSION,
      fileName: FILE,
      sha256: sha(ISO),
    });
    expect((await readNodeInstallerFetchState(opts.storeDir))?.status).toBe("queued");
    const result = await fetchNodeInstaller(opts);
    expect(result.transient).toBe(false);
    expect(result.state).toMatchObject({
      status: "verified",
      version: VERSION,
      fileName: FILE,
      sha256: sha(ISO),
      bytesDone: ISO.length,
      problem: null,
    });
    const path = join(opts.storeDir as string, VERSION, FILE);
    expect(await readFile(path)).toEqual(ISO);
    expect(await readNodeInstallerFetchState(opts.storeDir)).toMatchObject({ status: "verified" });
  });

  it("looks in the next repository when the release is not on the first", async () => {
    releases.put("restow-backup/restow-alpha", ISO);
    const opts = await options({
      bases: [releases.base("nobody/empty"), releases.base("restow-backup/restow-alpha")],
    });
    const result = await fetchNodeInstaller(opts);
    expect(result.state.status).toBe("verified");
  });

  it("refuses a file with another hash and keeps nothing [NODE-016]", async () => {
    releases.put("evil/repo", Buffer.alloc(200_000, 6));
    const opts = await options({ bases: [releases.base("evil/repo")] });
    const result = await fetchNodeInstaller(opts);
    expect(result.state).toMatchObject({ status: "failed", problem: "hash_mismatch" });
    expect(existsSync(join(opts.storeDir as string, VERSION, FILE))).toBe(false);
    expect(
      await localNodeInstaller(
        { version: VERSION, fileName: FILE, sha256: sha(ISO) },
        opts.storeDir,
      ),
    ).toBeNull();
  });

  it("says when no repository has the release", async () => {
    const opts = await options({ bases: [releases.base("nobody/empty")] });
    const result = await fetchNodeInstaller(opts);
    expect(result).toMatchObject({
      transient: false,
      state: { status: "failed", problem: "not_published" },
    });
  });

  it("continues a cut-off download in the next attempt", async () => {
    releases.put("cut/repo", ISO, 70_000);
    const opts = await options({ bases: [releases.base("cut/repo")] });
    const first = await fetchNodeInstaller(opts);
    expect(first).toMatchObject({
      transient: true,
      state: { status: "failed", problem: "truncated" },
    });
    const second = await fetchNodeInstaller(opts);
    expect(second.state.status).toBe("verified");
    expect(await readFile(join(opts.storeDir as string, VERSION, FILE))).toEqual(ISO);
  });

  it("takes a copy from the drop folder without downloading", async () => {
    const opts = await options({ bases: [releases.base("nobody/empty")] });
    await mkdir(join(opts.storeDir as string, "import"), { recursive: true });
    await writeFile(join(opts.storeDir as string, "import", FILE), ISO);
    const before = releases.requests.length;
    const result = await fetchNodeInstaller(opts);
    expect(result.state.status).toBe("verified");
    expect(releases.requests.length).toBe(before);
    expect(
      (
        await localNodeInstaller(
          { version: VERSION, fileName: FILE, sha256: sha(ISO) },
          opts.storeDir,
        )
      )?.origin,
    ).toBe("import");
  });

  it("downloads nothing without a signed line for the ISO [NODE-016]", async () => {
    const opts = await options({
      key: releaseKeyLineForTests(generateKeyPairSync("ed25519").privateKey),
    });
    const result = await fetchNodeInstaller(opts);
    expect(result.state).toMatchObject({ status: "failed", problem: "signature_invalid" });
  });
});
