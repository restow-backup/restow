import {
  type LocalRecoveryIso,
  localNodeInstaller,
  type NodeInstallerCandidate,
  type NodeInstallerFetchProblem,
  type NodeInstallerFetchStatus,
  type NodeInstallerProblem,
  nodeInstallerImportDir,
  nodeInstallerStoreDir,
  readNodeInstallerFetchState,
  readReleaseKey,
  verifiedNodeInstaller,
} from "@restow/core";
import type { StoredUpdateRelease } from "@restow/db";
import { featureEnabled } from "../../lib/features.js";
import { releaseKeyFingerprint } from "../endpoints/commands.js";
import { agentRoot } from "../endpoints/distribution.js";
import { type RecoveryIsoCommands, recoveryIsoGithubBase } from "../endpoints/recovery-iso.js";
import { fetchReleases } from "../updates/feed.js";
import { updateState } from "../updates/state-instance.js";

/**
 * What a storage node is set up from (docs/STORAGE-NODE.md 9.1), for the page that offers it:
 *
 *   - the appliance's installer ISO of this release (Business and up): the file name and SHA-256
 *     from the release's checksums, which the server checks against the release key the image
 *     ships (the same check as the agent's and the recovery ISO's), the links to it on the GitHub
 *     release and the commands to check it there;
 *   - the node's container image of this release, pinned by its digest where the release notes
 *     name it (`restow-store: sha256:...`), for the compose file.
 *
 * The page also says what neither check can: a server that is taken over can show other links and
 * other checksums. The release key's fingerprint has to be compared outside this instance (README,
 * release notes on GitHub), and the installer shows the fingerprint of its own Secure Boot key at
 * the node's console before it touches a disk.
 *
 * With the appliance, the ISO can also be kept on this instance: an administrator asks for it,
 * the worker downloads it from the release and keeps it only with the checksum's hash
 * (`endpoint-node-installer`, @restow/core node-installer-fetch.ts), and the page offers it from
 * here as well. An operator without internet puts it into the store's `import/` folder.
 *
 *   GET  /api/v1/storage-node-installer             the state above (tenant admins)
 *   POST /api/v1/storage-node-installer/fetch       keep the ISO on this instance (202)
 *   GET  /api/v1/storage-node-installer/file/<file> the verified copy here (a plain navigation,
 *                                                   so the tenant may come as `?tenant=`)
 */

/** The node's image (deploy/storage-node/docker-compose.yml); one image for both builds. */
export const STORE_IMAGE_REPOSITORY = "ghcr.io/restow-backup/restow-store";

/** The copy on this instance. */
export interface NodeInstallerLocal {
  status: NodeInstallerFetchStatus;
  problem: NodeInstallerFetchProblem | null;
  detail: string | null;
  bytesDone: number | null;
  bytesTotal: number | null;
  /** "store": downloaded by the worker; "import": put into the drop folder. */
  origin: "store" | "import" | null;
  /** The drop folder for installations without internet. */
  importDir: string | null;
  updatedAt: string | null;
}

export interface NodeInstallerIso {
  /** The installation's licence includes the appliance; off: nothing else is filled. */
  enabled: boolean;
  /** The checksums are signed with the release key and list this release's ISO. */
  verified: boolean;
  problem: NodeInstallerProblem | null;
  fileName: string | null;
  sha256: string | null;
  /** The ISO on the GitHub release. */
  githubUrl: string | null;
  releaseUrl: string | null;
  sumsUrl: string | null;
  signatureUrl: string | null;
  commands: RecoveryIsoCommands;
  /** The copy on this instance (null: no store, or no verified ISO). */
  local: NodeInstallerLocal | null;
  /** This instance's download path of the verified copy, when there is one. */
  url: string | null;
}

export interface NodeInstallerImage {
  repository: string;
  /** The tag of this release; null when the server knows no release version (a development build). */
  tag: string | null;
  /** The manifest digest the release notes publish, when they could be read. */
  digest: string | null;
  /** `repository:tag@digest`, or `repository:tag` without a digest. */
  reference: string | null;
}

export interface NodeInstallerState {
  /** The release whose ISO is offered (else the running version). */
  version: string | null;
  releaseKeyFingerprint: string | null;
  iso: NodeInstallerIso;
  image: NodeInstallerImage;
}

const NO_COMMANDS: RecoveryIsoCommands = { linux: [], macos: [], windows: [] };

function commandsFor(fileName: string, sumsName: string): RecoveryIsoCommands {
  const line = `grep ' node/${fileName}$' ${sumsName} | sed 's# node/# #'`;
  const verify = `./verify-agent-signature.sh ${sumsName} ${sumsName}.sig release-signing.pub`;
  return {
    linux: [verify, `${line} | sha256sum -c -`],
    macos: [verify, `${line} | shasum -a 256 -c -`],
    windows: [`(Get-FileHash -Algorithm SHA256 '${fileName}').Hash.ToLower()`],
  };
}

// ---------------------------------------------------------------------------
// The image digest of the running release
// ---------------------------------------------------------------------------

/** A digest read from the release notes, per version; a failed lookup is retried sooner. */
const FOUND_TTL_MS = 6 * 60 * 60_000;
const MISSING_TTL_MS = 10 * 60_000;
const digestCache = new Map<string, { digest: string | null; at: number }>();

/** Tests only. */
export function resetStoreDigestCache(): void {
  digestCache.clear();
}

export interface StoreDigestDeps {
  /** The releases of the last update check (default: the update state's). */
  checked?: () => readonly StoredUpdateRelease[];
  /** Reads the release list from the update source (default: the update feed). */
  fetchReleaseList?: () => Promise<readonly StoredUpdateRelease[] | null>;
  now?: () => number;
}

function checkedReleases(): readonly StoredUpdateRelease[] {
  try {
    return updateState.get().check?.releases ?? [];
  } catch {
    return [];
  }
}

async function fetchReleaseList(): Promise<readonly StoredUpdateRelease[] | null> {
  try {
    const result = await fetchReleases({
      releasesUrl: updateState.get().source.releasesUrl,
      token: null,
      allowPrivateNetworks: false,
      timeoutMs: 10_000,
    });
    return result.ok ? result.releases : null;
  } catch {
    return null;
  }
}

/**
 * The digest of the node's image of `version`: from the last update check when it listed the
 * release, else from the release list of the update source (at most every ten minutes while it
 * cannot be read). Null when the notes name none (a release before 0.7.0) or nothing answered.
 */
export async function storeImageDigest(
  version: string,
  deps: StoreDigestDeps = {},
): Promise<string | null> {
  const now = (deps.now ?? Date.now)();
  const fromCheck = (deps.checked ?? checkedReleases)().find(
    (release) => release.version === version,
  );
  if (fromCheck?.digests.store) {
    return fromCheck.digests.store;
  }
  const cached = digestCache.get(version);
  if (cached && now - cached.at < (cached.digest ? FOUND_TTL_MS : MISSING_TTL_MS)) {
    return cached.digest;
  }
  const releases = await (deps.fetchReleaseList ?? fetchReleaseList)();
  const digest = releases?.find((release) => release.version === version)?.digests.store ?? null;
  digestCache.set(version, { digest, at: now });
  return digest;
}

// ---------------------------------------------------------------------------
// The state
// ---------------------------------------------------------------------------

export interface NodeInstallerOptions {
  root?: string;
  key?: string;
  /** The store of the copy (default: RESTOW_NODE_ISO_STORE_DIR, else /data/node-iso). */
  storeDir?: string | null;
  /** Whether the appliance is offered (default: the gated feature `storageNode.appliance`). */
  applianceEnabled?: boolean;
  /** The version of the running release (default: the update state's). */
  running?: string | null;
  githubBase?: string;
  digest?: StoreDigestDeps;
  now?: () => number;
}

function runningVersion(): string | null {
  try {
    return updateState.runningVersion();
  } catch {
    return null;
  }
}

export async function nodeInstallerState(
  options: NodeInstallerOptions = {},
): Promise<NodeInstallerState> {
  const key = options.key ?? (await readReleaseKey().catch(() => ""));
  const enabled = options.applianceEnabled ?? (await featureEnabled("storageNode.appliance"));
  const result = await verifiedNodeInstaller(options.root ?? agentRoot(), key || null);
  const running = options.running === undefined ? runningVersion() : options.running;
  const version = result.ok ? result.candidate.version : (result.version ?? running);

  const tag = version;
  const digest = tag ? await storeImageDigest(tag, options.digest) : null;
  const image: NodeInstallerImage = {
    repository: STORE_IMAGE_REPOSITORY,
    tag,
    digest,
    reference: tag ? `${STORE_IMAGE_REPOSITORY}:${tag}${digest ? `@${digest}` : ""}` : null,
  };

  const empty: NodeInstallerIso = {
    enabled,
    verified: false,
    problem: null,
    fileName: null,
    sha256: null,
    githubUrl: null,
    releaseUrl: null,
    sumsUrl: null,
    signatureUrl: null,
    commands: NO_COMMANDS,
    local: null,
    url: null,
  };
  const fingerprint = key ? releaseKeyFingerprint(key) : null;
  if (!enabled) {
    return { version, releaseKeyFingerprint: fingerprint, iso: empty, image };
  }
  if (!result.ok) {
    return {
      version,
      releaseKeyFingerprint: fingerprint,
      iso: { ...empty, problem: result.problem },
      image,
    };
  }
  const { candidate } = result;
  const storeDir = options.storeDir === undefined ? nodeInstallerStoreDir() : options.storeDir;
  const copy = storeDir ? await localNodeInstaller(candidate, storeDir) : null;
  const local = storeDir ? await localState(candidate, storeDir, copy, options.now) : null;
  const base = options.githubBase ?? recoveryIsoGithubBase();
  const download = (name: string) =>
    `${base}/releases/download/${candidate.tag}/${encodeURIComponent(name)}`;
  return {
    version,
    releaseKeyFingerprint: fingerprint,
    iso: {
      enabled,
      verified: true,
      problem: null,
      fileName: candidate.fileName,
      sha256: candidate.sha256,
      githubUrl: download(candidate.fileName),
      releaseUrl: `${base}/releases/tag/${candidate.tag}`,
      sumsUrl: download(candidate.sumsName),
      signatureUrl: download(`${candidate.sumsName}.sig`),
      commands: commandsFor(candidate.fileName, candidate.sumsName),
      local,
      url: copy ? `${NODE_INSTALLER_FILE_PATH}/${encodeURIComponent(candidate.fileName)}` : null,
    },
    image,
  };
}

/** Where the verified copy is served (node-installer-routes.ts). */
export const NODE_INSTALLER_FILE_PATH = "/api/v1/storage-node-installer/file";

/** A pass that reported nothing for this long is not fetching any more (the worker stopped). */
const STALE_FETCH_MS = 15 * 60_000;

/**
 * What the page says about the copy: verified when the file is here with the right hash, else
 * what the worker last wrote about this very ISO. A state about another release, a verified state
 * whose file is gone, or a pass that went silent reads as not fetched.
 */
async function localState(
  candidate: NodeInstallerCandidate,
  storeDir: string,
  copy: LocalRecoveryIso | null,
  now: () => number = Date.now,
): Promise<NodeInstallerLocal> {
  const importDir = nodeInstallerImportDir(storeDir);
  const worker = await readNodeInstallerFetchState(storeDir);
  const base = { importDir, updatedAt: worker?.updatedAt ?? null };
  if (copy) {
    return {
      ...base,
      status: "verified",
      problem: null,
      detail: null,
      bytesDone: copy.size,
      bytesTotal: copy.size,
      origin: copy.origin,
    };
  }
  const current =
    worker !== null &&
    worker.version === candidate.version &&
    worker.fileName === candidate.fileName &&
    worker.sha256 === candidate.sha256 &&
    worker.status !== "verified" &&
    !(worker.status === "fetching" && now() - Date.parse(worker.updatedAt) > STALE_FETCH_MS);
  if (!worker || !current) {
    return {
      ...base,
      status: "not_fetched",
      problem: null,
      detail: null,
      bytesDone: null,
      bytesTotal: null,
      origin: null,
    };
  }
  return {
    ...base,
    status: worker.status,
    problem: worker.problem,
    detail: worker.detail,
    bytesDone: worker.bytesDone,
    bytesTotal: worker.bytesTotal,
    origin: null,
  };
}

/** The verified copy of this release's ISO named `fileName`, or null. */
export async function servableNodeInstaller(
  fileName: string,
  options: Pick<NodeInstallerOptions, "root" | "key" | "storeDir"> = {},
): Promise<LocalRecoveryIso | null> {
  if (fileName.includes("/") || fileName.includes("\\") || fileName.includes("..")) {
    return null;
  }
  const key = options.key ?? (await readReleaseKey().catch(() => ""));
  const result = await verifiedNodeInstaller(options.root ?? agentRoot(), key || null);
  if (!result.ok || result.candidate.fileName !== fileName) {
    return null;
  }
  const storeDir = options.storeDir === undefined ? nodeInstallerStoreDir() : options.storeDir;
  return storeDir ? localNodeInstaller(result.candidate, storeDir) : null;
}
