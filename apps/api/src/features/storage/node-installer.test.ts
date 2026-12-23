/**
 * What the storage node page offers (docs/STORAGE-NODE.md 9.1): the installer ISO only from
 * checksums signed with the release key and only with the appliance licensed, the image pinned to
 * the digest the release notes publish.
 */
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeInstallerFileName, releaseKeyLineForTests, signReleaseForTests } from "@restow/core";
import type { StoredUpdateRelease } from "@restow/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  nodeInstallerState,
  resetStoreDigestCache,
  STORE_IMAGE_REPOSITORY,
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
