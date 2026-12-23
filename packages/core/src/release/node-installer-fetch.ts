/**
 * The copy of the storage node's installer ISO on this instance (docs/STORAGE-NODE.md 9.1).
 *
 * Unlike the recovery ISO, nothing downloads it on a schedule: it is some 1 GB and only of use with
 * the appliance (Business and up), so an administrator asks for it on the storage node page and the
 * worker runs one pass (`endpoint-node-installer`). The pass takes the file name and SHA-256 from
 * the release's checksums signed with the release key (node-installer.ts), downloads the ISO from
 * the GitHub release into the store with the recovery ISO's download (continued after a cut-off,
 * with the store's reserve) and keeps it only with exactly that hash. An operator without internet
 * puts the file into `<store>/import/`; it counts once its hash matches.
 *
 * The store: RESTOW_NODE_ISO_STORE_DIR, else /data/node-iso. `<store>/<version>/<file>` and
 * `<store>/state.json`, which the api reads for the page.
 */
import { statSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ENDPOINT_QUEUE_SETTINGS, ENDPOINT_QUEUES } from "../endpoints/queues.js";
import { agentRoot, isAgentVersion, readReleaseKey } from "./agent-files.js";
import { type NodeInstallerCandidate, verifiedNodeInstaller } from "./node-installer.js";
import {
  type LocalRecoveryIso,
  localCopyOf,
  MAX_RECOVERY_ISO_BYTES,
  RECOVERY_ISO_GITHUB_BASES,
  type RecoveryIsoFetchProblem,
} from "./recovery-iso.js";
import {
  assetUrl,
  type DownloadContext,
  downloadIso,
  freeBytesOf,
  lockStore,
  RECOVERY_ISO_MIN_FREE_BYTES,
  type RecoveryIsoHttpOptions,
  RecoveryIsoLockLostError,
} from "./recovery-iso-fetch.js";

export const NODE_INSTALLER_FETCH_STATUSES = [
  /** Nothing asked for, or the release changed since the last copy. */
  "not_fetched",
  /** Asked for; the worker has not started yet. */
  "queued",
  "fetching",
  "verified",
  "failed",
] as const;
export type NodeInstallerFetchStatus = (typeof NODE_INSTALLER_FETCH_STATUSES)[number];

/** The recovery ISO's reasons (without the rebuilds'). */
export type NodeInstallerFetchProblem = Exclude<RecoveryIsoFetchProblem, "wrong_release">;

const PROBLEMS: readonly NodeInstallerFetchProblem[] = [
  "no_signed_release",
  "no_key",
  "signature_invalid",
  "no_iso_line",
  "not_published",
  "network",
  "http_status",
  "too_large",
  "truncated",
  "hash_mismatch",
  "store_not_writable",
  "store_full",
];

export interface NodeInstallerFetchState {
  status: NodeInstallerFetchStatus;
  version: string | null;
  fileName: string | null;
  sha256: string | null;
  bytesDone: number | null;
  bytesTotal: number | null;
  problem: NodeInstallerFetchProblem | null;
  /** A short technical detail (an HTTP status, an error code); never a URL. */
  detail: string | null;
  updatedAt: string;
}

const STATE_FILE = "state.json";

/** RESTOW_NODE_ISO_STORE_DIR, else /data/node-iso when the data volume is there, else null. */
export function nodeInstallerStoreDir(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const configured = env.RESTOW_NODE_ISO_STORE_DIR?.trim();
  if (configured) {
    return configured;
  }
  try {
    return statSync("/data").isDirectory() ? "/data/node-iso" : null;
  } catch {
    return null;
  }
}

/** The drop folder for installations without internet. */
export function nodeInstallerImportDir(storeDir: string | null): string | null {
  return storeDir ? join(storeDir, "import") : null;
}

export async function readNodeInstallerFetchState(
  storeDir: string | null,
): Promise<NodeInstallerFetchState | null> {
  if (!storeDir) return null;
  let raw: string;
  try {
    raw = await readFile(join(storeDir, STATE_FILE), "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<NodeInstallerFetchState>;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !NODE_INSTALLER_FETCH_STATUSES.includes(parsed.status as NodeInstallerFetchStatus)
    ) {
      return null;
    }
    const text = (value: unknown) => (typeof value === "string" ? value : null);
    const count = (value: unknown) =>
      typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
    return {
      status: parsed.status as NodeInstallerFetchStatus,
      version: text(parsed.version),
      fileName: text(parsed.fileName),
      sha256: text(parsed.sha256),
      bytesDone: count(parsed.bytesDone),
      bytesTotal: count(parsed.bytesTotal),
      problem: PROBLEMS.includes(parsed.problem as NodeInstallerFetchProblem)
        ? (parsed.problem as NodeInstallerFetchProblem)
        : null,
      detail: text(parsed.detail)?.slice(0, 200) ?? null,
      updatedAt: text(parsed.updatedAt) ?? new Date(0).toISOString(),
    };
  } catch {
    return null;
  }
}

/** Atomically: a temporary file, then rename. */
export async function writeNodeInstallerFetchState(
  storeDir: string,
  state: NodeInstallerFetchState,
): Promise<void> {
  await mkdir(storeDir, { recursive: true });
  const temporary = join(storeDir, `.${STATE_FILE}.${process.pid}.tmp`);
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o644 });
  await rename(temporary, join(storeDir, STATE_FILE));
}

/** The verified copy of `candidate` in the store or the drop folder, or null. */
export async function localNodeInstaller(
  candidate: Pick<NodeInstallerCandidate, "version" | "fileName" | "sha256">,
  storeDir: string | null,
): Promise<LocalRecoveryIso | null> {
  const importDir = nodeInstallerImportDir(storeDir);
  return localCopyOf(candidate, storeDir, importDir ? [importDir] : []);
}

/** Remove the copies of other releases (the drop folder stays as the operator left it). */
async function pruneOtherReleases(storeDir: string, keep: string): Promise<void> {
  let entries: string[] = [];
  try {
    entries = await readdir(storeDir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry !== keep && isAgentVersion(entry)) {
      await rm(join(storeDir, entry), { recursive: true, force: true });
    }
  }
}

/**
 * A pass ends itself half an hour before the queue's expiry, so an expired job's handler is never
 * still writing when its retry starts (as the recovery ISO's).
 */
export const NODE_INSTALLER_PASS_TIME_LIMIT_MS =
  ENDPOINT_QUEUE_SETTINGS[ENDPOINT_QUEUES.nodeInstaller].expireInHours * 3_600_000 - 30 * 60_000;

export interface NodeInstallerFetchOptions {
  root?: string;
  key?: string;
  storeDir: string | null;
  /** The repositories to look in, in order (default: the project's, then the alpha one). */
  bases?: readonly string[];
  http?: RecoveryIsoHttpOptions;
  maxBytes?: number;
  minFreeBytes?: number;
  freeBytes?: (dir: string) => Promise<number | null>;
  timeLimitMs?: number;
  now?: () => Date;
}

export interface NodeInstallerFetchResult {
  state: NodeInstallerFetchState;
  /** Worth another attempt soon (the network, a cut-off transfer): the queue retries. */
  transient: boolean;
  /** Another pass holds the store. */
  busy?: boolean;
}

function emptyState(now: Date): NodeInstallerFetchState {
  return {
    status: "not_fetched",
    version: null,
    fileName: null,
    sha256: null,
    bytesDone: null,
    bytesTotal: null,
    problem: null,
    detail: null,
    updatedAt: now.toISOString(),
  };
}

function errorCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{2,40}$/.test(code) ? code : null;
}

/** Mark the copy as asked for (the api, before it queues the pass). */
export async function markNodeInstallerQueued(
  storeDir: string,
  candidate: Pick<NodeInstallerCandidate, "version" | "fileName" | "sha256">,
  now: Date = new Date(),
): Promise<NodeInstallerFetchState> {
  const state: NodeInstallerFetchState = {
    ...emptyState(now),
    status: "queued",
    version: candidate.version,
    fileName: candidate.fileName,
    sha256: candidate.sha256,
  };
  await writeNodeInstallerFetchState(storeDir, state);
  return state;
}

/** One pass: verify the release's line, then download unless a verified copy is here. */
export async function fetchNodeInstaller(
  options: NodeInstallerFetchOptions,
): Promise<NodeInstallerFetchResult> {
  const now = options.now ?? (() => new Date());
  const storeDir = options.storeDir;
  let state: NodeInstallerFetchState =
    (await readNodeInstallerFetchState(storeDir)) ?? emptyState(now());
  const save = async (patch: Partial<NodeInstallerFetchState>) => {
    state = { ...state, ...patch, updatedAt: now().toISOString() };
    if (storeDir) await writeNodeInstallerFetchState(storeDir, state).catch(() => undefined);
    return state;
  };

  const key = options.key ?? (await readReleaseKey());
  const release = await verifiedNodeInstaller(options.root ?? agentRoot(), key);
  if (!release.ok) {
    return {
      state: await save({
        status: "failed",
        version: release.version,
        fileName: null,
        sha256: null,
        bytesDone: null,
        bytesTotal: null,
        problem: release.problem,
        detail: null,
      }),
      transient: false,
    };
  }
  const { candidate } = release;
  const identity = {
    version: candidate.version,
    fileName: candidate.fileName,
    sha256: candidate.sha256,
  };
  if (!storeDir) {
    state = { ...state, ...identity, status: "failed", problem: "store_not_writable" };
    return { state, transient: false };
  }
  const local = await localNodeInstaller(candidate, storeDir);
  if (local) {
    await pruneOtherReleases(storeDir, candidate.version);
    return {
      state: await save({
        ...identity,
        status: "verified",
        bytesDone: local.size,
        bytesTotal: local.size,
        problem: null,
        detail: null,
      }),
      transient: false,
    };
  }

  const dir = join(storeDir, candidate.version);
  try {
    await mkdir(dir, { recursive: true });
    await mkdir(join(storeDir, "import"), { recursive: true });
  } catch (error) {
    return {
      state: await save({
        ...identity,
        status: "failed",
        problem: "store_not_writable",
        detail: errorCode(error),
      }),
      transient: false,
    };
  }
  const lock = await lockStore(storeDir).catch(() => null);
  if (!lock) {
    return {
      state: (await readNodeInstallerFetchState(storeDir)) ?? state,
      transient: false,
      busy: true,
    };
  }
  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(),
    options.timeLimitMs ?? NODE_INSTALLER_PASS_TIME_LIMIT_MS,
  );
  timer.unref?.();
  const http = options.http ?? {};
  try {
    await lock.touch();
    await save({
      ...identity,
      status: "fetching",
      bytesDone: 0,
      bytesTotal: null,
      problem: null,
      detail: null,
    });
    const context: DownloadContext = {
      maxBytes: options.maxBytes ?? MAX_RECOVERY_ISO_BYTES,
      minFreeBytes: options.minFreeBytes ?? RECOVERY_ISO_MIN_FREE_BYTES,
      freeBytes: options.freeBytes ?? freeBytesOf,
      deadline: deadline.signal,
      progress: async (done, total) => {
        await lock.touch();
        await save({ bytesDone: done, bytesTotal: total });
      },
      owner: (soon) => (soon ? lock.checkSoon() : lock.check()),
    };
    let last: { problem: NodeInstallerFetchProblem; detail: string | null; transient: boolean } = {
      problem: "not_published",
      detail: null,
      transient: false,
    };
    for (const base of options.bases ?? RECOVERY_ISO_GITHUB_BASES) {
      const result = await downloadIso(
        assetUrl(base, candidate.tag, candidate.fileName),
        candidate,
        dir,
        {
          ...http,
          signal: http.signal ? AbortSignal.any([http.signal, deadline.signal]) : deadline.signal,
        },
        context,
      );
      if (result.ok) {
        await pruneOtherReleases(storeDir, candidate.version);
        const copy = await localNodeInstaller(candidate, storeDir);
        return {
          state: await save({
            status: "verified",
            bytesDone: copy?.size ?? state.bytesDone,
            bytesTotal: copy?.size ?? state.bytesTotal,
            problem: null,
            detail: null,
          }),
          transient: false,
        };
      }
      last = {
        problem: result.problem as NodeInstallerFetchProblem,
        detail: result.detail,
        transient: result.transient,
      };
      // Only a release that is not on this repository sends the pass to the next one.
      if (result.problem !== "not_published") break;
    }
    return {
      state: await save({ status: "failed", problem: last.problem, detail: last.detail }),
      transient: last.transient,
    };
  } catch (error) {
    if (!(error instanceof RecoveryIsoLockLostError)) throw error;
    return {
      state: (await readNodeInstallerFetchState(storeDir)) ?? state,
      transient: false,
      busy: true,
    };
  } finally {
    clearTimeout(timer);
    await lock.release().catch(() => undefined);
  }
}
