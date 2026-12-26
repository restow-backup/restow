/**
 * The storage node's installer ISO of the image's release (docs/STORAGE-NODE.md 9.1): taken only
 * from checksums signed with the release key, and only for the release's own version.
 */
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  nodeInstallerChecksum,
  nodeInstallerFileName,
  verifiedNodeInstaller,
} from "./node-installer.js";
import { recoveryIsoFileName } from "./recovery-iso.js";
import { releaseKeyLineForTests, signReleaseForTests } from "./sshsig.js";

const { privateKey } = generateKeyPairSync("ed25519");
const KEY = releaseKeyLineForTests(privateKey);
const OTHER = generateKeyPairSync("ed25519").privateKey;
const NODE_SHA = "b".repeat(64);

const temps: string[] = [];
afterAll(async () => {
  await Promise.all(temps.map((dir) => rm(dir, { recursive: true, force: true })));
});

function sums(version: string, node: boolean): string {
  const lines = [
    `${"a".repeat(64)}  linux-amd64/restow-agent`,
    `${"c".repeat(64)}  recovery/${recoveryIsoFileName(version)}`,
  ];
  if (node) lines.push(`${NODE_SHA}  node/${nodeInstallerFileName(version)}`);
  return `${lines.join("\n")}\n`;
}

/** An agent folder with one release per entry; `signer: null` leaves the signature out. */
async function root(
  releases: { version: string; node: boolean; signer?: KeyObject | null }[],
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "restow-node-installer-"));
  temps.push(dir);
  for (const { version, node, signer = privateKey } of releases) {
    await mkdir(join(dir, version), { recursive: true });
    const text = sums(version, node);
    await writeFile(join(dir, version, "SHA256SUMS"), text);
    if (signer) {
      await writeFile(join(dir, version, "SHA256SUMS.sig"), signReleaseForTests(signer, text));
    }
  }
  return dir;
}

describe("nodeInstallerChecksum", () => {
  it("reads only the node/ line of the named file", () => {
    const text = sums("0.7.0", true);
    expect(nodeInstallerChecksum(text, nodeInstallerFileName("0.7.0"))).toBe(NODE_SHA);
    expect(nodeInstallerChecksum(text, nodeInstallerFileName("0.6.0"))).toBeNull();
    expect(nodeInstallerChecksum(text, recoveryIsoFileName("0.7.0"))).toBeNull();
  });
});

describe("verifiedNodeInstaller", () => {
  it("names the ISO of the signed release with its checksum and tag", async () => {
    const result = await verifiedNodeInstaller(await root([{ version: "0.7.0", node: true }]), KEY);
    expect(result).toEqual({
      ok: true,
      candidate: {
        version: "0.7.0",
        fileName: "restow-node-installer_0.7.0_amd64.iso",
        sha256: NODE_SHA,
        tag: "v0.7.0",
        sumsName: "agent-SHA256SUMS",
      },
    });
  });

  it("says when the release has no installer ISO", async () => {
    const result = await verifiedNodeInstaller(
      await root([{ version: "0.7.0", node: false }]),
      KEY,
    );
    expect(result).toEqual({ ok: false, problem: "no_iso_line", version: "0.7.0" });
  });

  it("refuses checksums signed with another key [NODE-016]", async () => {
    const result = await verifiedNodeInstaller(
      await root([{ version: "0.7.0", node: true, signer: OTHER }]),
      KEY,
    );
    expect(result).toEqual({ ok: false, problem: "signature_invalid", version: "0.7.0" });
  });

  it("skips an unsigned build and finds nothing without a signed release [NODE-016]", async () => {
    expect(
      await verifiedNodeInstaller(
        await root([{ version: "0.7.0", node: true, signer: null }]),
        KEY,
      ),
    ).toEqual({ ok: false, problem: "no_signed_release", version: null });
  });
});
