/**
 * The reading emergency drills (docs/STORAGE-NODE.md 13): "server lost" on a tenant's primary and
 * "copy instead of the primary" on each of its copies. Each reads one restore point of the tenant
 * from that one target alone, the way restow-restore does when the server is gone: the tenant's
 * keys are unwrapped from the target with the master key (not from the database), a restore point
 * is found by listing the target (not from the database), and a sample of its objects is
 * reconstructed and hash-checked without writing anything (packages/cli). Only the packs the
 * restore point names are indexed, and only their indexes are read, so a drill does not read the
 * whole repository.
 */
import { mkdir, mkdtemp, rm, statfs } from "node:fs/promises";
import { join } from "node:path";
import {
  ChunkStore,
  type Keyring,
  loadKeyring,
  readManifest,
  restoreSnapshot,
  verifySnapshot,
} from "@restow/cli";
import {
  type DrillResult,
  type DrillStep,
  parseManifestKey,
  type SnapshotManifest,
  type StorageBackend,
} from "@restow/core";

/** How many restore points are looked at to pick the newest of them (one head each). */
export const RESTORE_POINT_CANDIDATES = 40;
/** At most this many objects of the restore point are reconstructed. */
export const MAX_DRILL_OBJECTS = 50;
/** And at most this many bytes, unless a single object is larger (then only that one). */
export const MAX_DRILL_BYTES = 256 * 1024 * 1024;

export interface RestoreDrillOptions {
  /** The master key as restow-restore takes it: a file or the name of an environment variable. */
  readonly keyRef: string;
  readonly now?: () => Date;
  /** A number in [0, 1); replaced in tests. */
  readonly random?: () => number;
}

function messageOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 300);
}

function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j] as T, copy[i] as T];
  }
  return copy;
}

/** The sample: random objects with content, up to the count and byte limits. */
export function sampleObjects(
  manifest: SnapshotManifest,
  random: () => number,
): SnapshotManifest["objects"] {
  const candidates = manifest.objects.filter((object) => object.chunks.length > 0);
  const chosen: SnapshotManifest["objects"] = [];
  let bytes = 0;
  for (const object of shuffled(candidates, random)) {
    if (chosen.length >= MAX_DRILL_OBJECTS) {
      break;
    }
    if (bytes + object.size > MAX_DRILL_BYTES) {
      continue;
    }
    chosen.push(object);
    bytes += object.size;
  }
  if (chosen.length === 0 && candidates.length > 0) {
    const smallest = [...candidates].sort((a, b) => a.size - b.size)[0];
    if (smallest) {
      chosen.push(smallest);
    }
  }
  return chosen;
}

/**
 * Read a sample of one restore point of `tenantId` from `backend` alone. Never throws: a target
 * that cannot be reached ends as "error", keys the master key does not open, a restore point that
 * does not open or an object that does not reconstruct as "failed", a target without a restore
 * point of the tenant as "skipped".
 */
export async function runRestoreDrill(
  backend: StorageBackend,
  tenantId: string,
  options: RestoreDrillOptions,
): Promise<DrillResult> {
  const now = options.now ?? (() => new Date());
  const random = options.random ?? Math.random;
  const started = now();
  const steps: DrillStep[] = [];
  let key = "";
  let bytes = 0;
  const done = (outcome: DrillResult["outcome"], error?: string): DrillResult => ({
    outcome,
    key,
    steps,
    durationMs: Math.max(0, now().getTime() - started.getTime()),
    removed: 0,
    bytes,
    ...(error ? { error } : {}),
  });

  // A restore point, found by listing the target.
  let candidates: string[];
  try {
    candidates = (await backend.list(`tenants/${tenantId}/manifests/`)).filter((name) => {
      const parts = parseManifestKey(name);
      return parts !== null && !parts.partial;
    });
  } catch (error) {
    steps.push({ step: "restore_point", result: "error", answer: messageOf(error) });
    return done("error", `the target could not be listed: ${messageOf(error)}`);
  }
  if (candidates.length === 0) {
    steps.push({ step: "restore_point", result: "ok", answer: "no restore point on this target" });
    return done("skipped");
  }
  let newest: { key: string; at: number } | null = null;
  for (const candidate of shuffled(candidates, random).slice(0, RESTORE_POINT_CANDIDATES)) {
    try {
      const head = await backend.head(candidate);
      const at = head?.lastModified?.getTime() ?? 0;
      if (head && (!newest || at > newest.at)) {
        newest = { key: candidate, at };
      }
    } catch {
      // Another candidate then.
    }
  }
  if (!newest) {
    steps.push({ step: "restore_point", result: "error", answer: "no restore point answered" });
    return done("error", "no restore point on the target answered");
  }
  key = newest.key;

  // The tenant's keys, from the target, with the master key.
  let keyring: Keyring;
  try {
    keyring = await loadKeyring({ keyRef: options.keyRef, backend, tenantId });
    steps.push({ step: "keys", result: "ok", answer: "opened with the master key" });
  } catch (error) {
    steps.push({ step: "keys", result: "failed", answer: messageOf(error) });
    return done("failed");
  }

  let manifest: SnapshotManifest;
  try {
    manifest = await readManifest(key, backend, async () => keyring);
    steps.push({
      step: "restore_point",
      result: "ok",
      answer: `${manifest.snapshotId} of ${new Date(manifest.createdAt).toISOString()}, ${manifest.objects.length} objects`,
    });
  } catch (error) {
    steps.push({ step: "restore_point", result: "failed", answer: messageOf(error) });
    return done("failed");
  }

  let store: ChunkStore;
  try {
    store = await ChunkStore.buildFromIndexes(backend, tenantId, manifest.packs);
    const unreadable = store.unreadablePacks.length;
    steps.push({
      step: "index",
      result: "ok",
      answer: `${store.chunkCount} chunks indexed${unreadable ? `, ${unreadable} packs unreadable` : ""}`,
    });
  } catch (error) {
    steps.push({ step: "index", result: "error", answer: messageOf(error) });
    return done("error", `the packs could not be listed: ${messageOf(error)}`);
  }

  const sample = sampleObjects(manifest, random);
  if (sample.length === 0) {
    steps.push({ step: "objects", result: "ok", answer: "the restore point holds no content" });
    return done("passed");
  }
  const report = await verifySnapshot({
    manifest: { ...manifest, objects: sample },
    store,
    keyring,
  });
  bytes = report.results.reduce((sum, result) => sum + (result.ok ? result.bytes : 0), 0);
  if (report.failed > 0) {
    steps.push({
      step: "objects",
      result: "failed",
      answer: `${report.failed} of ${report.total} objects did not reconstruct: ${report.failures
        .slice(0, 3)
        .map((failure) => `${failure.path}: ${failure.error ?? "failed"}`)
        .join("; ")}`.slice(0, 600),
    });
    return done("failed");
  }
  steps.push({
    step: "objects",
    result: "ok",
    answer: `${report.total} of ${manifest.objects.length} objects reconstructed and hash-checked`,
  });
  return done("passed");
}

/** What the whole-object drill restores: the latest restore point of one protected object. */
export interface WholeObjectPick {
  readonly manifestKey: string;
  readonly name: string;
  readonly byteSize: number;
}

export interface WholeObjectDrillOptions extends RestoreDrillOptions {
  /** The folder the restore is written into, below which a folder per run is made and removed. */
  readonly scratchDir: string;
  /** Free space asked for beyond the object itself. */
  readonly reserveBytes?: number;
}

/**
 * Restore a whole restore point into a scratch folder the way restow-restore does (packages/cli
 * `restoreSnapshot`, every object written and hash-checked), measure how long it takes, and delete
 * it. The restore time this measures is the one an operator can expect for an object of this size
 * from this target. Never throws; a folder without the space for it ends as "error".
 */
export async function runWholeObjectDrill(
  backend: StorageBackend,
  tenantId: string,
  pick: WholeObjectPick,
  options: WholeObjectDrillOptions,
): Promise<DrillResult> {
  const now = options.now ?? (() => new Date());
  const started = now();
  const steps: DrillStep[] = [];
  let bytes = 0;
  const done = (outcome: DrillResult["outcome"], error?: string): DrillResult => ({
    outcome,
    key: pick.manifestKey,
    steps,
    durationMs: Math.max(0, now().getTime() - started.getTime()),
    removed: 0,
    bytes,
    ...(error ? { error } : {}),
  });

  const reserve = options.reserveBytes ?? 1024 * 1024 * 1024;
  try {
    await mkdir(options.scratchDir, { recursive: true });
    const space = await statfs(options.scratchDir);
    const free = space.bavail * space.bsize;
    if (free < pick.byteSize + reserve) {
      steps.push({
        step: "space",
        result: "error",
        answer: `${free} bytes free in ${options.scratchDir}, ${pick.byteSize + reserve} needed`,
      });
      return done("error", `not enough space in ${options.scratchDir} for ${pick.name}`);
    }
    steps.push({ step: "space", result: "ok", answer: `${free} bytes free` });
  } catch (error) {
    steps.push({ step: "space", result: "error", answer: messageOf(error) });
    return done("error", `the scratch folder cannot be used: ${messageOf(error)}`);
  }

  let keyring: Keyring;
  try {
    keyring = await loadKeyring({ keyRef: options.keyRef, backend, tenantId });
    steps.push({ step: "keys", result: "ok", answer: "opened with the master key" });
  } catch (error) {
    steps.push({ step: "keys", result: "failed", answer: messageOf(error) });
    return done("failed");
  }

  let manifest: SnapshotManifest;
  try {
    manifest = await readManifest(pick.manifestKey, backend, async () => keyring);
    steps.push({
      step: "restore_point",
      result: "ok",
      answer: `${pick.name}: ${manifest.snapshotId} of ${new Date(manifest.createdAt).toISOString()}, ${manifest.objects.length} objects`,
    });
  } catch (error) {
    steps.push({ step: "restore_point", result: "failed", answer: messageOf(error) });
    return done("failed");
  }

  let store: ChunkStore;
  try {
    store = await ChunkStore.buildFromIndexes(backend, tenantId, manifest.packs);
    steps.push({ step: "index", result: "ok", answer: `${store.chunkCount} chunks indexed` });
  } catch (error) {
    steps.push({ step: "index", result: "error", answer: messageOf(error) });
    return done("error", `the packs could not be listed: ${messageOf(error)}`);
  }

  const outDir = await mkdtemp(join(options.scratchDir, "whole-object-"));
  try {
    const report = await restoreSnapshot({ manifest, store, keyring, outDir });
    bytes = report.results.reduce((sum, result) => sum + (result.ok ? result.bytes : 0), 0);
    if (report.failed > 0) {
      steps.push({
        step: "restore",
        result: "failed",
        answer: `${report.failed} of ${report.total} objects did not restore: ${report.failures
          .slice(0, 3)
          .map((failure) => `${failure.path}: ${failure.error ?? "failed"}`)
          .join("; ")}`.slice(0, 600),
      });
    } else {
      steps.push({
        step: "restore",
        result: "ok",
        answer: `${report.restored} objects written and hash-checked, ${bytes} bytes`,
      });
    }
  } catch (error) {
    steps.push({ step: "restore", result: "error", answer: messageOf(error) });
  } finally {
    try {
      await rm(outDir, { recursive: true, force: true });
      steps.push({ step: "cleanup", result: "ok", answer: "the restored copy is deleted" });
    } catch (error) {
      steps.push({ step: "cleanup", result: "error", answer: messageOf(error) });
    }
  }
  if (steps.some((step) => step.result === "failed")) {
    return done("failed");
  }
  if (steps.some((step) => step.result === "error")) {
    return done("error", steps.find((step) => step.result === "error")?.answer);
  }
  return done("passed");
}
