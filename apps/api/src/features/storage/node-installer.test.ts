/**
 * What the storage node page offers (docs/STORAGE-NODE.md 9.1): the installer ISO only from
 * checksums signed with the release key and only with the appliance licensed, the image pinned to
 * the digest the release notes publish.
 */
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  markNodeInstallerQueued,
  nodeInstallerFileName,
  releaseKeyLineForTests,
  signReleaseForTests,
  writeNodeInstallerFetchState,
} from "@restow/core";
import type { StoredUpdateRelease } from "@restow/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  NODE_INSTALLER_FILE_PATH,
  nodeInstallerState,
  resetStoreDigestCache,
  STORE_IMAGE_REPOSITORY,
  servableNodeInstaller,
  storeImageDigest,
} from "./node-installer.js";

const { privateKey } = generateKeyPairSync("ed25519");
const KEY = releaseKeyLineForTests(privateKey);
const ISO_SHA = "b".repeat(64);
const DIGEST = `sha256:${"d".repeat(64)}`;
const BASE = "https://github.com/restow-backup/restow";

const temps: string[] = [];
afterAll(async () => {
  await Promise.all(temps.map((dir) => rm(dir, { recursive: true, force: true })));
});
beforeEach(() => resetStoreDigestCache());

async function agentRoot(withNode: boolean, version = "0.7.0"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "restow-node-page-"));
  temps.push(dir);
  await mkdir(join(dir, version), { recursive: true });
  const lines = [`${"a".repeat(64)}  linux-amd64/restow-agent`];
  if (withNode) lines.push(`${ISO_SHA}  node/${nodeInstallerFileName(version)}`);
  const sums = `${lines.join("\n")}\n`;
  await writeFile(join(dir, version, "SHA256SUMS"), sums);
  await writeFile(join(dir, version, "SHA256SUMS.sig"), signReleaseForTests(privateKey, sums));
  return dir;
}

function release(version: string, store?: string): StoredUpdateRelease {
  return {
    version,
    tag: `v${version}`,
    name: null,
    publishedAt: null,
    url: null,
    prerelease: false,
    notes: null,
    notesTruncated: false,
    digests: store ? { store } : {},
    releasedAt: null,
  } as StoredUpdateRelease;
}

const noFetch = { checked: () => [], fetchReleaseList: async () => null };

describe("nodeInstallerState", () => {
  it("offers the ISO of the signed release with its links and commands", async () => {
    const state = await nodeInstallerState({
      root: await agentRoot(true),
      key: KEY,
      applianceEnabled: true,
      running: "0.7.0",
      githubBase: BASE,
      digest: { checked: () => [release("0.7.0", DIGEST)] },
    });
    expect(state.version).toBe("0.7.0");
    expect(state.releaseKeyFingerprint).toMatch(/^SHA256:/);
    expect(state.iso).toMatchObject({
      enabled: true,
      verified: true,
      problem: null,
      fileName: "restow-node-installer_0.7.0_amd64.iso",
      sha256: ISO_SHA,
      githubUrl: `${BASE}/releases/download/v0.7.0/restow-node-installer_0.7.0_amd64.iso`,
      releaseUrl: `${BASE}/releases/tag/v0.7.0`,
      sumsUrl: `${BASE}/releases/download/v0.7.0/agent-SHA256SUMS`,
      signatureUrl: `${BASE}/releases/download/v0.7.0/agent-SHA256SUMS.sig`,
    });
    expect(state.iso.commands.linux[1]).toContain("node/restow-node-installer_0.7.0_amd64.iso");
    expect(state.image).toEqual({
      repository: STORE_IMAGE_REPOSITORY,
      tag: "0.7.0",
      digest: DIGEST,
      reference: `${STORE_IMAGE_REPOSITORY}:0.7.0@${DIGEST}`,
    });
  });

  it("offers no ISO without the appliance in the licence, but the image", async () => {
    const state = await nodeInstallerState({
      root: await agentRoot(true),
      key: KEY,
      applianceEnabled: false,
      running: "0.7.0",
      digest: noFetch,
    });
    expect(state.iso).toMatchObject({ enabled: false, verified: false, fileName: null });
    expect(state.iso.githubUrl).toBeNull();
    expect(state.image.reference).toBe(`${STORE_IMAGE_REPOSITORY}:0.7.0`);
  });

  it("says when the release has no installer ISO", async () => {
    const state = await nodeInstallerState({
      root: await agentRoot(false),
      key: KEY,
      applianceEnabled: true,
      running: "0.7.0",
      digest: noFetch,
    });
    expect(state.iso).toMatchObject({ verified: false, problem: "no_iso_line", githubUrl: null });
  });

  it("names no image tag for a development build without a release", async () => {
    const empty = await mkdtemp(join(tmpdir(), "restow-node-page-"));
    temps.push(empty);
    const state = await nodeInstallerState({
      root: empty,
      key: KEY,
      applianceEnabled: true,
      running: null,
      digest: noFetch,
    });
    expect(state.iso.problem).toBe("no_signed_release");
    expect(state.image).toMatchObject({ tag: null, digest: null, reference: null });
  });
});

describe("the copy on this instance", () => {
  const FILE = "restow-node-installer_0.7.0_amd64.iso";
  const ISO = Buffer.alloc(1000, 3);
  const ISO_HASH = createHash("sha256").update(ISO).digest("hex");

  async function rootWith(bytes: Buffer): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "restow-node-page-"));
    temps.push(dir);
    await mkdir(join(dir, "0.7.0"), { recursive: true });
    const sums = `${createHash("sha256").update(bytes).digest("hex")}  node/${FILE}\n`;
    await writeFile(join(dir, "0.7.0", "SHA256SUMS"), sums);
    await writeFile(join(dir, "0.7.0", "SHA256SUMS.sig"), signReleaseForTests(privateKey, sums));
    return dir;
  }

  async function store(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "restow-node-store-"));
    temps.push(dir);
    return dir;
  }

  const base = { key: KEY, applianceEnabled: true, running: "0.7.0", digest: noFetch };

  it("is not fetched until asked for, then queued, then served once it is here", async () => {
    const root = await rootWith(ISO);
    const storeDir = await store();
    let state = await nodeInstallerState({ ...base, root, storeDir });
    expect(state.iso.local).toMatchObject({
      status: "not_fetched",
      importDir: join(storeDir, "import"),
    });
    expect(state.iso.url).toBeNull();

    await markNodeInstallerQueued(storeDir, { version: "0.7.0", fileName: FILE, sha256: ISO_HASH });
    state = await nodeInstallerState({ ...base, root, storeDir });
    expect(state.iso.local?.status).toBe("queued");

    await mkdir(join(storeDir, "0.7.0"), { recursive: true });
    await writeFile(join(storeDir, "0.7.0", FILE), ISO);
    state = await nodeInstallerState({ ...base, root, storeDir });
    expect(state.iso.local).toMatchObject({ status: "verified", origin: "store", bytesDone: 1000 });
    expect(state.iso.url).toBe(`${NODE_INSTALLER_FILE_PATH}/${FILE}`);
    expect((await servableNodeInstaller(FILE, { root, key: KEY, storeDir }))?.size).toBe(1000);
  });

  it("serves nothing whose hash differs from the signed line, and no other name [NODE-016]", async () => {
    const root = await rootWith(ISO);
    const storeDir = await store();
    await mkdir(join(storeDir, "import"), { recursive: true });
    await writeFile(join(storeDir, "import", FILE), Buffer.alloc(1000, 4));
    expect(await servableNodeInstaller(FILE, { root, key: KEY, storeDir })).toBeNull();
    expect(await servableNodeInstaller("../0.7.0/x.iso", { root, key: KEY, storeDir })).toBeNull();
    const state = await nodeInstallerState({ ...base, root, storeDir });
    expect(state.iso.url).toBeNull();
  });

  it("forgets a pass that went silent and a state about another release", async () => {
    const root = await rootWith(ISO);
    const storeDir = await store();
    const fetching = {
      status: "fetching" as const,
      version: "0.7.0",
      fileName: FILE,
      sha256: ISO_HASH,
      bytesDone: 10,
      bytesTotal: 1000,
      problem: null,
      detail: null,
      updatedAt: new Date(0).toISOString(),
    };
    await writeNodeInstallerFetchState(storeDir, fetching);
    const now = () => 20 * 60_000;
    expect((await nodeInstallerState({ ...base, root, storeDir, now })).iso.local?.status).toBe(
      "not_fetched",
    );
    await writeNodeInstallerFetchState(storeDir, {
      ...fetching,
      updatedAt: new Date(19 * 60_000).toISOString(),
    });
    expect((await nodeInstallerState({ ...base, root, storeDir, now })).iso.local).toMatchObject({
      status: "fetching",
      bytesDone: 10,
    });
    await writeNodeInstallerFetchState(storeDir, {
      ...fetching,
      status: "failed",
      problem: "network",
      version: "0.6.9",
    });
    expect((await nodeInstallerState({ ...base, root, storeDir, now })).iso.local?.status).toBe(
      "not_fetched",
    );
  });
});

describe("storeImageDigest", () => {
  it("reads the release list once and keeps the answer", async () => {
    let calls = 0;
    const deps = {
      checked: () => [],
      fetchReleaseList: async () => {
        calls += 1;
        return [release("0.7.0", DIGEST), release("0.6.4")];
      },
      now: () => 1_000,
    };
    expect(await storeImageDigest("0.7.0", deps)).toBe(DIGEST);
    expect(await storeImageDigest("0.7.0", deps)).toBe(DIGEST);
    expect(calls).toBe(1);
    expect(await storeImageDigest("0.6.4", deps)).toBeNull();
  });

  it("asks again after ten minutes when nothing answered", async () => {
    let now = 0;
    let answer: StoredUpdateRelease[] | null = null;
    const deps = { checked: () => [], fetchReleaseList: async () => answer, now: () => now };
    expect(await storeImageDigest("0.7.0", deps)).toBeNull();
    answer = [release("0.7.0", DIGEST)];
    now = 5 * 60_000;
    expect(await storeImageDigest("0.7.0", deps)).toBeNull();
    now = 11 * 60_000;
    expect(await storeImageDigest("0.7.0", deps)).toBe(DIGEST);
  });
});
