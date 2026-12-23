/**
 * The storage node's installer ISO of this release (docs/STORAGE-NODE.md 9.1).
 *
 * The release lists it in its signed `SHA256SUMS` as `node/restow-node-installer_<v>_amd64.iso`
 * (release.yml, agent-sums), next to the recovery ISO's `recovery/` line. The image ships those
 * checksums and their signature with the agent (agent-files.ts), so the server can say which file
 * belongs to its release and what its SHA-256 is without asking anyone: the same key and check as
 * the agent and the recovery ISO. A release built without the storage node's Secure Boot
 * certificate lists no such line.
 */
import {
  agentRoot,
  isAgentVersion,
  listAgentVersions,
  readReleaseFile,
  readReleaseKey,
} from "./agent-files.js";
import { RELEASE_SUMS_ASSET, type RecoveryIsoProblem, recoveryIsoTag } from "./recovery-iso.js";
import { verifyReleaseSignature } from "./sshsig.js";

/** The folder of the line in the signed checksums. */
export const NODE_INSTALLER_SUMS_DIR = "node";

/** The installer ISO's file name in the release `version`. */
export function nodeInstallerFileName(version: string): string {
  return `restow-node-installer_${version}_amd64.iso`;
}

/** The SHA-256 of `node/<fileName>` in a checksum list, or null. */
export function nodeInstallerChecksum(text: string, fileName: string): string | null {
  for (const line of text.split("\n")) {
    const match = /^([0-9a-fA-F]{64})\s+\*?node\/(\S+)\s*$/.exec(line.trim());
    if (match && match[2] === fileName) {
      return (match[1] as string).toLowerCase();
    }
  }
  return null;
}

export interface NodeInstallerCandidate {
  version: string;
  fileName: string;
  sha256: string;
  /** The GitHub release that carries it. */
  tag: string;
  /** The checksum file of that release (on GitHub). */
  sumsName: string;
}

/** The same reasons as the recovery ISO's; "no_iso_line": this release has no installer ISO. */
export type NodeInstallerProblem = RecoveryIsoProblem;

export type NodeInstallerResult =
  | { ok: true; candidate: NodeInstallerCandidate }
  | { ok: false; problem: NodeInstallerProblem; version: string | null };

/**
 * The installer ISO of the newest signed release the image ships: its `SHA256SUMS` must carry a
 * signature of the release key and list the ISO of that very version. An older release does not
 * stand in for a newer one without the ISO.
 */
export async function verifiedNodeInstaller(
  root = agentRoot(),
  key: string | null = null,
): Promise<NodeInstallerResult> {
  for (const version of await listAgentVersions(root)) {
    if (!isAgentVersion(version)) {
      continue;
    }
    const signature = await readReleaseFile(version, "SHA256SUMS.sig", root);
    if (!signature) {
      continue;
    }
    const sums = await readReleaseFile(version, "SHA256SUMS", root);
    if (!sums) {
      return { ok: false, problem: "no_iso_line", version };
    }
    const verified = verifyReleaseSignature(sums, signature, key ?? (await readReleaseKey()));
    if (!verified.ok) {
      return {
        ok: false,
        problem: verified.problem === "no_key" ? "no_key" : "signature_invalid",
        version,
      };
    }
    const fileName = nodeInstallerFileName(version);
    const sha256 = nodeInstallerChecksum(sums.toString("utf8"), fileName);
    if (!sha256) {
      return { ok: false, problem: "no_iso_line", version };
    }
    return {
      ok: true,
      candidate: {
        version,
        fileName,
        sha256,
        tag: recoveryIsoTag(version),
        sumsName: RELEASE_SUMS_ASSET,
      },
    };
  }
  return { ok: false, problem: "no_signed_release", version: null };
}
