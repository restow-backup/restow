import { apiFetch } from "@/lib/api";
import type {
  CompletenessResult,
  CreateTargetInput,
  DefaultTestResult,
  DrillKind,
  DrillStateDto,
  ImmutabilityDto,
  NodeInstaller,
  NodePairing,
  ProbeInput,
  ProbeOutcome,
  PromoteResult,
  PromotionReadiness,
  RepositoryRepairs,
  RestorePointImmutability,
  SetImmutabilityInput,
  SetImmutabilityResult,
  StartedNodePairing,
  StorageMigrationDto,
  StorageTargetDto,
  StorageTargetList,
  StorageUsage,
  TestResult,
  UpdateTargetInput,
} from "./types";

/**
 * Typed calls against `/api/v1/storage`. Every request is tenant-scoped
 * through the shared `apiFetch` (X-Restow-Tenant from the active tenant).
 */

/** Query keys, scoped by tenant so a tenant switch never shows another tenant's storage. */
export const storageKeys = {
  all: (tenantId: string | null) => ["tenant", tenantId, "storage"] as const,
  targets: (tenantId: string | null) => ["tenant", tenantId, "storage", "targets"] as const,
  usage: (tenantId: string | null) => ["tenant", tenantId, "storage", "usage"] as const,
  repairs: (tenantId: string | null) => ["tenant", tenantId, "storage", "repairs"] as const,
  promotion: (tenantId: string | null, targetId: string) =>
    ["tenant", tenantId, "storage", "promotion", targetId] as const,
  restorePoint: (tenantId: string | null, kind: string, id: string) =>
    ["tenant", tenantId, "storage", "restore-point", kind, id] as const,
};

function targetPath(targetId: string, action?: string): string {
  const base = `/storage/targets/${encodeURIComponent(targetId)}`;
  return action ? `${base}/${action}` : base;
}

export function fetchTargets(): Promise<StorageTargetList> {
  return apiFetch<StorageTargetList>("/storage/targets");
}

export function fetchUsage(): Promise<StorageUsage> {
  return apiFetch<StorageUsage>("/storage/usage");
}

export function createTarget(input: CreateTargetInput): Promise<StorageTargetDto> {
  return apiFetch<StorageTargetDto>("/storage/targets", { method: "POST", body: input });
}

/** Start pairing a storage node; `instanceUrl` is used when the instance has no public address set. */
export function startNodePairing(instanceUrl: string): Promise<StartedNodePairing> {
  return apiFetch<StartedNodePairing>("/storage/node-pairings", {
    method: "POST",
    body: { instanceUrl },
  });
}

/** What a storage node is set up from: the appliance's ISO and the pinned image. */
export function fetchNodeInstaller(): Promise<NodeInstaller> {
  return apiFetch<NodeInstaller>("/storage-node-installer");
}

/** Keep the appliance's ISO on this instance: the worker downloads and checks it. */
export function requestNodeInstallerCopy(): Promise<NodeInstaller> {
  return apiFetch<NodeInstaller>("/storage-node-installer/fetch", { method: "POST" });
}

/** The download of the copy here: a plain navigation, so the tenant goes into the query. */
export function nodeInstallerDownloadUrl(url: string, tenantId: string | null): string {
  if (!tenantId) return url;
  return `${url}${url.includes("?") ? "&" : "?"}tenant=${encodeURIComponent(tenantId)}`;
}

export function fetchNodePairing(id: string): Promise<NodePairing> {
  return apiFetch<NodePairing>(`/storage/node-pairings/${encodeURIComponent(id)}`);
}

export function revokeNodePairing(id: string): Promise<NodePairing> {
  return apiFetch<NodePairing>(`/storage/node-pairings/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export function updateTarget(
  targetId: string,
  patch: UpdateTargetInput,
): Promise<StorageTargetDto> {
  return apiFetch<StorageTargetDto>(targetPath(targetId), { method: "PATCH", body: patch });
}

export function deleteTarget(targetId: string): Promise<void> {
  return apiFetch<void>(targetPath(targetId), { method: "DELETE" });
}

/** Probe the stored target and record the result with it. */
export function testTarget(targetId: string): Promise<TestResult> {
  return apiFetch<TestResult>(targetPath(targetId, "test"), { method: "POST" });
}

/** Probe settings from the form; nothing is saved. */
export function probeSettings(input: ProbeInput): Promise<ProbeOutcome> {
  return apiFetch<ProbeOutcome>("/storage/targets/probe", { method: "POST", body: input });
}

export function testInstallationDefault(): Promise<DefaultTestResult> {
  return apiFetch<DefaultTestResult>("/storage/installation-default/test", { method: "POST" });
}

export function checkCompleteness(targetId: string): Promise<CompletenessResult> {
  return apiFetch<CompletenessResult>(targetPath(targetId, "completeness"), { method: "POST" });
}

/**
 * Whether this copy can become the primary, every reason it cannot yet, and the catch-up's
 * progress. `files` also compares the listings of primary and copy (slower).
 */
export function fetchPromotion(targetId: string, files: boolean): Promise<PromotionReadiness> {
  return files
    ? apiFetch<PromotionReadiness>(targetPath(targetId, "promotion/check"), { method: "POST" })
    : apiFetch<PromotionReadiness>(targetPath(targetId, "promotion"));
}

/** "Catch up now": a storage check that mirrors the copies, and the copies of every repository. */
export function startCatchUp(targetId: string): Promise<PromotionReadiness> {
  return apiFetch<PromotionReadiness>(targetPath(targetId, "catch-up"), { method: "POST" });
}

export function promoteTarget(targetId: string): Promise<PromoteResult> {
  return apiFetch<PromoteResult>(targetPath(targetId, "promote"), { method: "POST" });
}

/** Cancel the storage migration replacing the primary with `targetId` (its destination). */
export function cancelMigration(targetId: string): Promise<StorageMigrationDto> {
  return apiFetch<StorageMigrationDto>(targetPath(targetId, "migration/cancel"), {
    method: "POST",
  });
}

/** Re-queue a failed "move" replacing the primary with `targetId`, with a fresh job. */
export function retryMigration(targetId: string): Promise<StorageMigrationDto> {
  return apiFetch<StorageMigrationDto>(targetPath(targetId, "migration/retry"), { method: "POST" });
}

/** Turn immutable backups on, change or switch them off (lowering asks for a recent sign-in). */
export function setImmutability(
  targetId: string,
  input: SetImmutabilityInput,
): Promise<SetImmutabilityResult> {
  return apiFetch<SetImmutabilityResult>(targetPath(targetId, "immutability"), {
    method: "PUT",
    body: input,
  });
}

const DRILL_PATHS: Record<DrillKind, string> = {
  delete_attempt: "drills/delete-attempt",
  server_lost: "drills/server-lost",
  copy_instead: "drills/copy-instead",
  whole_object: "drills/whole-object",
  new_instance: "drills/new-instance",
  disk_failure: "drills/disk-failure",
  silence: "drills/silence",
};

/** "Drill now": queue a drill of a storage target; the worker runs it within minutes. */
export function requestDrill(
  targetId: string,
  kind: DrillKind,
): Promise<Partial<Record<DrillKind, DrillStateDto>>> {
  return apiFetch(targetPath(targetId, DRILL_PATHS[kind]), { method: "POST" });
}

/** A step of a running guided drill: done, or did not work (with a note). */
export function confirmDrillStep(
  targetId: string,
  kind: DrillKind,
  step: string,
  input: { result: "ok" | "failed"; note: string },
): Promise<Partial<Record<DrillKind, DrillStateDto>>> {
  return apiFetch(targetPath(targetId, `${DRILL_PATHS[kind]}/steps/${encodeURIComponent(step)}`), {
    method: "POST",
    body: input,
  });
}

/** Stop a running guided drill; a silence ends at once. */
export function cancelDrill(
  targetId: string,
  kind: DrillKind,
): Promise<Partial<Record<DrillKind, DrillStateDto>>> {
  return apiFetch(targetPath(targetId, `${DRILL_PATHS[kind]}/cancel`), { method: "POST" });
}

/** Ask the storage for the retention of a sample of new objects. */
export function verifyImmutability(targetId: string): Promise<ImmutabilityDto> {
  return apiFetch<ImmutabilityDto>(targetPath(targetId, "immutability/verify"), {
    method: "POST",
  });
}

/** A mail, OneDrive or VM restore point's protection, as the storage reports it. */
export function fetchRestorePointImmutability(
  snapshotId: string,
): Promise<RestorePointImmutability> {
  return apiFetch<RestorePointImmutability>(
    `/snapshots/${encodeURIComponent(snapshotId)}/immutability`,
  );
}

/** A machine's restore point (restic snapshot) protection, as the storage reports it. */
export function fetchEndpointRestorePointImmutability(
  endpointId: string,
  snapshotId: string,
): Promise<RestorePointImmutability> {
  return apiFetch<RestorePointImmutability>(
    `/endpoints/${encodeURIComponent(endpointId)}/snapshots/${encodeURIComponent(snapshotId)}/immutability`,
  );
}

/** The newest repository scan and repair (docs/STORAGE.md, "Repository repair"). */
export function fetchRepositoryRepairs(): Promise<RepositoryRepairs> {
  return apiFetch<RepositoryRepairs>("/storage/repositories/repairs");
}

/** Queue a scan of every restic repository on every storage target (changes nothing). */
export function requestRepositoryScan(): Promise<unknown> {
  return apiFetch<unknown>("/storage/repositories/scan", { method: "POST", body: {} });
}

/** Repair what the newest scan found (a recent sign-in, the typed word). */
export function requestRepositoryRepair(scanId: string, confirm: string): Promise<unknown> {
  return apiFetch<unknown>("/storage/repositories/repair", {
    method: "POST",
    body: { scanId, confirm },
  });
}
