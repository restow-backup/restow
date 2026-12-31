import { randomUUID } from "node:crypto";
import {
  type ArchiveRecordRetention,
  archive,
  type CopyCompleteness,
  checkCopyCompleteness,
  checkSourceExclusiveObjects,
  classifyStorageError,
  DELETE_ATTEMPT_DRILL,
  describeStorageError,
  describeStorageLocation,
  type ExclusiveObjectsCheck,
  endpointPrefix,
  guidedDrillBlocked,
  type InstallationDefaultStorage,
  installationDefaultStorage,
  isGuidedDrill,
  keyPrefix,
  manifestPrefix,
  type NodeStatus,
  type ObjectLockCapability,
  type OpenedStorageTarget,
  openInstallationDefault,
  openStorageLocation,
  openStorageTarget,
  packPrefix,
  parseS3CredentialsSecret,
  REPOSITORY_COPY_MARKER_FILE,
  repositoryFolderOf,
  repositoryPrefixOf,
  type ScrubJobPayload,
  SILENCE_DRILL,
  type StorageBackend,
  type StorageConfigIssue,
  type StorageLocation,
  type StorageMigrationJobPayload,
  type StorageProbeResult,
  StorageTargetError,
  serializeS3CredentialsSecret,
  silenceMs,
  storageLocationConfig,
  storageProbePrefix,
  validateStorageLocation,
  wrappedKeyKey,
} from "@restow/core";
import {
  acquireEndpointRepositoryLock,
  archiveItems,
  type Database,
  EndpointRepositoryBusyError,
  endpoints,
  fileShareRuns,
  fileShares,
  type Job,
  jobProgress,
  jobs as jobsTable,
  lockTenantStorage,
  packs,
  pveGuests,
  pveRuns,
  repositoryCopiesLockKey,
  repositoryLockHeld,
  repositoryRepairActive,
  type StorageMigration,
  type StorageTarget,
  snapshots,
  storageMigrations,
  storageNodeSamples,
  storageTargets,
  tenantKeys,
} from "@restow/db";
import { productName } from "@restow/i18n";
import { and, asc, count, desc, eq, gte, inArray, isNotNull, or, type SQL, sql } from "drizzle-orm";
import { audit } from "../../lib/audit.js";
import { snapshotNotImported } from "../../lib/imported-objects.js";
import { currentInstallationDefault } from "../../lib/installation-default.js";
import { deleteSecret, readSecret, replaceSecret, storeSecret } from "../../lib/secrets.js";
import { type DbExecutor, withTenantTx } from "../../lib/tenant-context.js";
import { defaultWriteOnceFinding, recordDefaultWriteOnce } from "../../lib/write-once.js";
import { ProblemError } from "../../problem.js";
import { parseOrProblem } from "../../schemas.js";
import { cancelQueuedJob, sendJob } from "../jobs/queue.js";
import { locationOnSystemDisk } from "./destination.js";
import {
  type AnyDrillKind,
  cancelGuidedDrill,
  confirmGuidedStep,
  drillRowsByTarget,
  drillRowsOf,
  drillsOf,
  queueDrill,
  type StorageDrillsDto,
  startGuidedDrill,
  toStorageDrillsDto,
} from "./drill-dto.js";
import {
  accessKeyIdHint,
  compareTargets,
  type InstallationDefaultDto,
  locationOf,
  recordsOf,
  type StorageMigrationDto,
  type StorageTargetDto,
  type StorageTargetListDto,
  type TargetConfigRecords,
  toInstallationDefaultDto,
  toMigrationDto,
  toTargetDto,
  withStalledJob,
} from "./dto.js";
import {
  checkTenantEndpoint,
  type EndpointPolicyViolation,
  type HostResolver,
} from "./endpoint-policy.js";
import { deferredDeletionCounts } from "./immutability.js";
import { claimPairing, linkPairingTarget, pairedLocation } from "./node-pairing.js";
import { latestNodeStatus, latestNodeStatuses } from "./node-status-dto.js";
import {
  type CopySnapshotLister,
  copyRowsOn,
  listCopySnapshots,
  newestRecordedBackups,
  type PrimaryListing,
  type PromotionRepository,
  type PromotionRepositoryDto,
  promotionRepositories,
  type RepositoryReadiness,
  recordedSnapshotValues,
  remapRecordedSnapshots,
  repositoryReadinessOf,
  requestCopies,
  toPromotionRepositoryDto,
} from "./promotion.js";
import { loadRepositoryBytes } from "./repository-bytes.js";
import {
  type CopiedSnapshot,
  canManageKind,
  copyComplete,
  credentialsBoundElsewhere,
  decideCreate,
  decideDelete,
  decidePromotion,
  decideReplacePrimary,
  decideUpdate,
  movesLocation,
  type PromotionBlocker,
  type PromotionFacts,
  type StorageRuleViolation,
  type StorageSituation,
} from "./rules.js";
import {
  type CreateStorageTargetInput,
  configSchemaFor,
  type ProbeStorageInput,
  type S3CredentialsInput,
  type StorageMigrationModeInput,
  type UpdateStorageTargetInput,
} from "./schemas.js";
import type { SystemDiskDeps } from "./system-disk.js";
import { buildUsage, type DailyBytes, SERIES_DAYS, type UsageDto, windowStart } from "./usage.js";

/** `storage_migrations.status` values a migration is still in flight under. */
export const UNFINISHED_MIGRATION_STATUSES: readonly StorageMigration["status"][] = [
  "queued",
  "copying",
  "verifying",
  "switching",
];

/**
 * Statuses an admin may cancel from. Once the worker starts the atomic
 * switch it commits within moments (apps/worker/src/handlers/
 * storage-migration.ts); flagging `jobs.status` cancelled at that point would
 * not stop it, only leave a `storage.migration.cancelled` audit entry next to
 * one that says it switched. `dto.ts`'s `CANCELLABLE_STATUSES` matches this,
 * so the UI hides the cancel button by the same moment.
 */
const CANCELLABLE_MIGRATION_STATUSES: readonly StorageMigration["status"][] = [
  "queued",
  "copying",
  "verifying",
];

/** `jobs.status` values that mean the job backing a migration is still going. */
const LIVE_JOB_STATUSES: readonly Job["status"][] = ["queued", "active"];

/**
 * Storage targets of a tenant: where its chunk store lives (primary), where it
 * is copied to (copies), whether each target works (probe) and can enforce
 * WORM (Object Lock), and how much the tenant stores.
 *
 * Probes and listings talk to real storage, so they never run inside a
 * database transaction: rows are read, the storage is asked, the outcome is
 * written back. Every change and every check is audited; credentials are only
 * ever handed to the encrypted secret store.
 */

export const STORAGE_AUDIT_ACTIONS = {
  created: "storage.target.created",
  updated: "storage.target.updated",
  deleted: "storage.target.deleted",
  tested: "storage.target.tested",
  probed: "storage.target.probed",
  promoted: "storage.target.promoted",
  /** "Catch up now" before a promotion: the copies of one copy target were asked for at once. */
  catchUpStarted: "storage.target.catch_up_started",
  defaultTested: "storage.default.tested",
  /**
   * Migration lifecycle. `migrationStarted` covers both the `move` job being
   * queued and the `keep` variant's instant, synchronous switch (its details
   * carry `instant: true`); the rest are only ever `move`, written by the
   * worker handler (apps/worker/src/handlers/storage-migration.ts, which
   * duplicates these four strings verbatim — keep them in lock-step).
   */
  migrationStarted: "storage.migration.started",
  migrationVerifyFailed: "storage.migration.verify_failed",
  migrationSwitched: "storage.migration.switched",
  migrationCancelled: "storage.migration.cancelled",
} as const;

/** Plaintext S3 key pair (the `s3_credentials` secret). */
type S3Credentials = ReturnType<typeof parseS3CredentialsSecret>;

/** Read access to the tenant's secret store, as the core factory expects it. */
interface TenantSecretReader {
  get(secretId: string): Promise<string | null>;
}

/** Who acts, for the rules and the audit log. */
export interface Actor {
  id: string;
  email: string;
  ip: string | null;
  isProviderAdmin: boolean;
  /** A provider admin with the owner role (immutability may be lowered only by one). */
  isProviderOwner?: boolean;
}

/** Collaborators that tests and other deployments may replace. */
export interface StorageDeps {
  /** DNS resolution for the tenant endpoint policy. */
  readonly resolveHost?: HostResolver;
  /** Environment for the installation default (tests); omitted = the current default. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => Date;
  /** How the system disk is read (tests); the api container's own view otherwise. */
  readonly systemDisk?: SystemDiskDeps;
  /** How a promotion lists the snapshots of a repository copy (tests); restic otherwise. */
  readonly listCopySnapshots?: CopySnapshotLister;
}

export interface ProbeOutcomeDto {
  probe: StorageProbeResult;
  /** Detected when the probe succeeded against S3; a filesystem is always `unsupported`. */
  objectLock: ObjectLockCapability | null;
}

export interface TestResultDto extends ProbeOutcomeDto {
  target: StorageTargetDto;
}

export interface PromoteResultDto {
  target: StorageTargetDto;
  /** The target that was primary before, or null when it was the installation default. */
  previousPrimaryId: string | null;
  /** What the previous primary became: a copy, or retired read-only (restic repositories). */
  previousPrimaryRole: "copy" | "previous";
  completeness: CopyCompleteness;
  /** The tenant's restic repositories carried over to the copy. */
  repositories: number;
  /** Distinct recorded restic snapshot ids rewritten to the copy's. */
  restorePointIdsRewritten: number;
  /**
   * Machine repositories the primary could not list (damaged or gone): what they require came
   * from the database and the copy's state alone.
   */
  primaryUnreadable: string[];
}

export interface CompletenessDto {
  target: StorageTargetDto;
  completeness: CopyCompleteness;
}

// --- Problems -------------------------------------------------------------------

const PROBLEM_PREFIX = "urn:restow:problem:storage-";

function kebab(value: string): string {
  return value.replace(/_/g, "-");
}

const RULE_PROBLEMS: Record<
  StorageRuleViolation,
  { status: 403 | 409; title: string; detail: string }
> = {
  local_requires_provider_admin: {
    status: 403,
    title: "Provider admin required",
    detail: "Local targets are paths on the server; only a provider admin may manage them.",
  },
  primary_exists: {
    status: 409,
    title: "Primary target exists",
    detail: "This tenant already has a primary target. Add a copy and promote it instead.",
  },
  tenant_has_data: {
    status: 409,
    title: "Tenant already holds data",
    detail:
      "The tenant's data lives on the installation default. Add the new target as a copy, let it be mirrored, then promote it.",
  },
  location_overlap: {
    status: 409,
    title: "Location already in use",
    detail: "The location is, contains or lies inside a location this tenant already uses.",
  },
  location_locked: {
    status: 409,
    title: "Primary location is fixed",
    detail:
      "The primary target holds data; its location cannot change. Add the new location as a copy and promote it.",
  },
  primary_holds_data: {
    status: 409,
    title: "Primary target holds data",
    detail: "Promote another target to primary before removing this one.",
  },
  already_primary: {
    status: 409,
    title: "Already primary",
    detail: "This target already is the primary target.",
  },
  not_verified: {
    status: 409,
    title: "Target not verified",
    detail: "Run a successful test of the target before promoting it.",
  },
  migration_in_progress: {
    status: 409,
    title: "Migration in progress",
    detail:
      "This tenant already has a storage migration running. Wait for it to finish or cancel it.",
  },
  not_a_copy: {
    status: 409,
    title: "Not a copy",
    detail: "Only a copy target can be promoted to primary.",
  },
};

function ruleProblem(violation: StorageRuleViolation): ProblemError {
  const problem = RULE_PROBLEMS[violation];
  return new ProblemError(problem.status, problem.title, {
    type: `${PROBLEM_PREFIX}${kebab(violation)}`,
    detail: problem.detail,
    extensions: { code: violation },
  });
}

/** A location that failed validation: 422 naming the fields, so the form can mark them. */
export function invalidLocationProblem(issues: readonly StorageConfigIssue[]): ProblemError {
  const first = issues[0];
  return new ProblemError(422, "Invalid repository", {
    type: `${PROBLEM_PREFIX}invalid-location`,
    detail: "The repository is not usable as entered.",
    extensions: {
      field: first?.field ?? null,
      reason: first?.reason ?? null,
      fields: issues.map((issue) => ({ field: issue.field, reason: issue.reason })),
    },
  });
}

function endpointProblem(violation: EndpointPolicyViolation): ProblemError {
  return new ProblemError(422, "Endpoint not allowed", {
    type: `${PROBLEM_PREFIX}endpoint-not-allowed`,
    detail:
      "Tenant administrators can only use public HTTPS endpoints. A provider admin can configure internal endpoints.",
    extensions: { field: "endpoint", reason: violation },
  });
}

function notFound(): ProblemError {
  return new ProblemError(404, "Storage target not found", {
    type: `${PROBLEM_PREFIX}target-not-found`,
  });
}

function migrationNotFound(): ProblemError {
  return new ProblemError(404, "Storage migration not found", {
    type: `${PROBLEM_PREFIX}migration-not-found`,
    detail: "This target has no storage migration to cancel.",
  });
}

function migrationNotCancellable(status: StorageMigration["status"]): ProblemError {
  return new ProblemError(409, "Migration not cancellable", {
    type: `${PROBLEM_PREFIX}migration-not-cancellable`,
    detail: `A ${status} migration cannot be cancelled.`,
    extensions: { status },
  });
}

function migrationNotRetryable(status: StorageMigration["status"]): ProblemError {
  return new ProblemError(409, "Migration not retryable", {
    type: `${PROBLEM_PREFIX}migration-not-retryable`,
    detail: `A ${status} migration cannot be retried. Only a failed move can be tried again.`,
    extensions: { status },
  });
}

/** A target a finished migration still references cannot be deleted while an unfinished one runs. */
function migrationBlocksDelete(): ProblemError {
  return new ProblemError(409, "Migration in progress", {
    type: `${PROBLEM_PREFIX}migration-in-progress`,
    detail:
      "This target is part of a storage migration that has not finished yet. Wait for it or cancel it first.",
    extensions: { code: "migration_in_progress" },
  });
}

function installationDefaultReadOnly(): ProblemError {
  return new ProblemError(422, "Retired installation default has no settings", {
    type: `${PROBLEM_PREFIX}installation-default-readonly`,
    detail:
      "This placeholder stands for a retired installation default and has no addressing of its own to change. Remove it once it is no longer needed.",
  });
}

function nodeAddressFromPairing(): ProblemError {
  return new ProblemError(409, "Paired address", {
    type: `${PROBLEM_PREFIX}node-address-from-pairing`,
    detail:
      "A storage node's address and certificate come from pairing; pair the node again to change them.",
    extensions: { code: "node_address_from_pairing" },
  });
}

function credentialsNotApplicable(): ProblemError {
  return new ProblemError(422, "Credentials not applicable", {
    type: `${PROBLEM_PREFIX}credentials-not-applicable`,
    detail: "Only S3 targets store credentials.",
    extensions: { field: "credentials", reason: "not_applicable" },
  });
}

function keepTargetUnreachable(outcome: ProbeOutcomeDto): ProblemError {
  return new ProblemError(422, "Target not reachable", {
    type: `${PROBLEM_PREFIX}keep-target-unreachable`,
    detail:
      'The new target could not be verified with a quick write/read/delete check, so it cannot become the primary immediately. Fix the location or credentials, or choose "move" instead.',
    extensions: { code: "keep_target_unreachable", probe: outcome.probe },
  });
}

function activeEndpoints(): ProblemError {
  return new ProblemError(409, "Machines are backing up here", {
    type: `${PROBLEM_PREFIX}active-endpoints`,
    detail: `Servers or clients back up to this tenant's primary storage target through the ${productName()} agent, and their repositories are not moved with a storage change yet. Revoke or uninstall them first; their existing backups stay readable from the old location, which has to stay attached.`,
    extensions: { code: "active_endpoints" },
  });
}

/** Which kinds of restic repositories the tenant has (see `tenantResticRepositories`). */
export interface ResticRepositoryKinds {
  containers: boolean;
  fileShares: boolean;
  machines: boolean;
}

/**
 * "Keep existing backups where they are" while the tenant has restic repositories: the
 * repositories the restore points name lie on the current primary only, and a target that was
 * never a copy holds none (the PVE field incident, docs/STORAGE.md). "Move" copies the
 * repositories across file by file before it switches; promoting a copy target carries the
 * restore points over to its repository copies ("Promoting a copy", {@link promoteTarget}).
 */
function switchBlockedByRepositories(kinds: ResticRepositoryKinds): ProblemError {
  const what = [
    kinds.containers ? "containers (Proxmox VE)" : null,
    kinds.machines ? "machines" : null,
    kinds.fileShares ? "file shares" : null,
  ]
    .filter(Boolean)
    .join(", ");
  return new ProblemError(409, "Backups would stay behind", {
    type: `${PROBLEM_PREFIX}switch-blocked-by-repositories`,
    detail: `This tenant has backup repositories of ${what} on the current primary. "Keep existing backups where they are" would leave them behind, and their next backups would fail or begin from scratch. Replace the primary with "move" instead: it copies these repositories and verifies them before it switches.`,
    extensions: { code: "switch_blocked_by_repositories", repositories: kinds },
  });
}

/**
 * Which restic repositories the tenant has that a switch copying nothing would leave behind:
 * a container's (once created: its password is recorded together with its ready time, after
 * `restic init`; while its first backup creates it, its running run refuses the switch,
 * `hasRunningRepositoryRun`), a file share's (also while it is created: its password is stored
 * before `restic init`) and a machine's, also of a revoked machine: after a promotion away from
 * the installation default nothing used to keep the old location attached, and its backups
 * became unreadable. A container with a password but no ready time is counted too (neither
 * 0.4.12 nor 0.5.0 leaves one; it costs nothing to include). Indexed existence checks.
 */
async function tenantResticRepositories(
  tx: DbExecutor,
  tenantId: string,
): Promise<ResticRepositoryKinds | null> {
  const [container] = await tx
    .select({ id: pveGuests.id })
    .from(pveGuests)
    .where(
      and(
        eq(pveGuests.tenantId, tenantId),
        or(isNotNull(pveGuests.repositoryReadyAt), isNotNull(pveGuests.repositorySecretId)),
      ),
    )
    .limit(1);
  const [share] = await tx
    .select({ id: fileShares.id })
    .from(fileShares)
    .where(
      and(
        eq(fileShares.tenantId, tenantId),
        or(isNotNull(fileShares.repositoryReadyAt), isNotNull(fileShares.repositorySecretId)),
      ),
    )
    .limit(1);
  const [machine] = await tx
    .select({ id: endpoints.id })
    .from(endpoints)
    .where(and(eq(endpoints.tenantId, tenantId), isNotNull(endpoints.repositorySecretId)))
    .limit(1);
  const kinds = {
    containers: container !== undefined,
    fileShares: share !== undefined,
    machines: machine !== undefined,
  };
  return kinds.containers || kinds.fileShares || kinds.machines ? kinds : null;
}

async function assertNoResticRepositories(db: DbExecutor, tenantId: string): Promise<void> {
  const kinds = await withTenantTx(db, tenantId, (tx) => tenantResticRepositories(tx, tenantId));
  if (kinds) {
    throw switchBlockedByRepositories(kinds);
  }
}

/**
 * Whether a run of the tenant writes to a restic repository or the chunk store right now: a
 * Proxmox VE backup (container or VM) or a file share run. Such a run has (or is about to get)
 * its credential for the current primary; a switch now would split what it writes between two
 * targets (docs/STORAGE.md, "Runs and storage changes"). Read under the tenant's storage lock,
 * which credential issue takes too.
 */
export async function hasRunningRepositoryRun(tx: DbExecutor, tenantId: string): Promise<boolean> {
  const [guestRun] = await tx
    .select({ id: pveRuns.id })
    .from(pveRuns)
    .where(
      and(
        eq(pveRuns.tenantId, tenantId),
        eq(pveRuns.kind, "backup"),
        eq(pveRuns.status, "running"),
      ),
    )
    .limit(1);
  if (guestRun) {
    return true;
  }
  const [shareRun] = await tx
    .select({ id: fileShareRuns.id })
    .from(fileShareRuns)
    .where(
      and(
        eq(fileShareRuns.tenantId, tenantId),
        inArray(fileShareRuns.status, ["starting", "running"]),
      ),
    )
    .limit(1);
  return shareRun !== undefined;
}

function switchBlockedByRuns(): ProblemError {
  return new ProblemError(409, "Backups are running", {
    type: `${PROBLEM_PREFIX}switch-blocked-by-runs`,
    detail:
      "A Proxmox VE backup (container or VM) or a file share run of this tenant is running. It writes to the current primary until it ends; switching now would split its backup between two storage targets. Wait for it to finish (or stop it), then try again.",
    extensions: { code: "switch_blocked_by_runs" },
  });
}

/** A change of the primary while a repository repair is queued or running. */
function switchBlockedByRepair(): ProblemError {
  return new ProblemError(409, "A repository repair is running", {
    type: `${PROBLEM_PREFIX}switch-blocked-by-repair`,
    detail:
      "A repository repair of this tenant is queued or running (Repositories › Repository repair). It rebuilds repositories on the current primary; changing the primary now would leave them half rebuilt. Wait for it to end, then try again.",
    extensions: { code: "switch_blocked_by_repair" },
  });
}

function keepBlockedByActiveJob(): ProblemError {
  return new ProblemError(409, "Storage jobs still running", {
    type: `${PROBLEM_PREFIX}keep-blocked-by-active-job`,
    detail:
      'A backup, archive, retention, scrub or storage migration job for this tenant is still queued or running. Wait for it to finish, then add the target with "keep" again.',
    extensions: { code: "keep_blocked_by_active_job" },
  });
}

function credentialsRequired(): ProblemError {
  return new ProblemError(422, "Credentials required", {
    type: `${PROBLEM_PREFIX}credentials-required`,
    detail:
      "Enter the access key pair. Stored credentials are only sent to the endpoint they were saved for.",
    extensions: { field: "credentials", reason: "required" },
  });
}

function openProblem(error: unknown): ProblemError {
  if (error instanceof StorageTargetError) {
    if (error.code === "invalid_config") {
      return new ProblemError(409, "Stored configuration invalid", {
        type: `${PROBLEM_PREFIX}config-invalid`,
        detail: "The stored configuration of this target is no longer valid. Edit the target.",
        extensions: {
          fields: error.issues.map((issue) => ({ field: issue.field, reason: issue.reason })),
        },
      });
    }
    return new ProblemError(409, "Stored credentials unusable", {
      type: `${PROBLEM_PREFIX}credentials-unusable`,
      detail: "The stored credentials of this target cannot be read. Enter them again.",
    });
  }
  throw error;
}

function defaultUnavailable(): ProblemError {
  return new ProblemError(503, "Installation default storage not configured", {
    type: `${PROBLEM_PREFIX}default-misconfigured`,
    detail:
      "The installation default storage is not usable: neither a default saved under Installation, Default storage nor the storage settings in the environment (STORAGE_TARGET, S3_*) can be used.",
  });
}

function previousHoldsExclusiveData(check: ExclusiveObjectsCheck): ProblemError {
  return new ProblemError(409, "Retired target still holds exclusive data", {
    type: `${PROBLEM_PREFIX}previous-holds-exclusive-data`,
    detail:
      'This location still holds packs, backup manifests, keys or sealed archive records no other target has. Removing it now would make the snapshots that need them unrestorable, or lose the archive records with their retention. Run a "move" replacement first to copy them onto the current primary, then remove this location.',
    extensions: {
      code: "previous_holds_exclusive_data",
      exclusiveKeys: check.exclusiveKeys,
      exclusiveKeysOmitted: check.exclusiveKeysOmitted,
    },
  });
}

function previousHoldsMovedAside(folders: readonly string[]): ProblemError {
  return new ProblemError(409, "Retired target still holds moved-aside repositories", {
    type: `${PROBLEM_PREFIX}previous-holds-moved-aside`,
    detail:
      'This location holds repository folders that the repository repair or a new backup chain moved aside (<prefix>.orphaned-<time>/), and no other target has them. They are kept so that an operator can still recover them; a "move" does not copy them. Copy them elsewhere, or delete them by hand once they are not needed, then remove this location.',
    extensions: {
      code: "previous_holds_moved_aside",
      folders: folders.slice(0, 20),
      foldersOmitted: Math.max(0, folders.length - 20),
    },
  });
}

function previousHoldsEndpointRepositories(keys: readonly string[]): ProblemError {
  return new ProblemError(409, "Retired target still holds backup repositories", {
    type: `${PROBLEM_PREFIX}previous-holds-endpoint-repositories`,
    detail:
      'This location still holds backup repositories (of a server or client, a container or a file share) that only it has, and removing it would make them unreachable. Replace the primary with "move" to copy them onto it, or keep this location attached.',
    extensions: {
      code: "previous_holds_endpoint_repositories",
      repositories: keys.slice(0, 20),
      repositoriesOmitted: Math.max(0, keys.length - 20),
    },
  });
}

function copyIncomplete(completeness: CopyCompleteness): ProblemError {
  return new ProblemError(409, "Copy incomplete", {
    type: `${PROBLEM_PREFIX}copy-incomplete`,
    detail: "The copy does not yet hold everything the primary holds.",
    extensions: { code: "copy_incomplete", completeness },
  });
}

function storageJobsRunning(queues: readonly string[]): ProblemError {
  return new ProblemError(409, "Storage jobs still running", {
    type: `${PROBLEM_PREFIX}switch-blocked-by-jobs`,
    detail: `Jobs of this tenant that write to storage are queued or running (${queues.join(", ")}). They hold the current primary and would keep writing to it after the switch. Wait for them to finish, then try again.`,
    extensions: { code: "storage_jobs_running", queues },
  });
}

function copyPassRunning(): ProblemError {
  return new ProblemError(409, "Backup repositories are being worked on", {
    type: `${PROBLEM_PREFIX}copy-pass-running`,
    detail:
      "The worker is copying this tenant's backup repositories to its copy targets, or applies a machine's retention or removal, right now. Wait until it ends, then try again.",
    extensions: { code: "copy_pass_running" },
  });
}

function repositoryCopiesIncomplete(
  repositories: readonly { prefix: string; name: string | null; reason: string }[],
): ProblemError {
  return new ProblemError(409, "Repository copies incomplete", {
    type: `${PROBLEM_PREFIX}repository-copies-incomplete`,
    detail:
      'Not every backup repository (of a container, machine or file share) is complete on this copy target. Use "Catch up now" and promote once every copy is current.',
    extensions: {
      code: "repository_copies_incomplete",
      repositories: repositories.slice(0, 20),
      repositoriesOmitted: Math.max(0, repositories.length - 20),
    },
  });
}

function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 3 && current; depth++) {
    if ((current as { code?: unknown }).code === "23505") {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

// --- Loading --------------------------------------------------------------------

async function loadTargets(tx: DbExecutor, tenantId: string): Promise<StorageTarget[]> {
  const rows = await tx
    .select()
    .from(storageTargets)
    .where(eq(storageTargets.tenantId, tenantId))
    .orderBy(asc(storageTargets.createdAt));
  return rows.sort(compareTargets);
}

async function loadTarget(tx: DbExecutor, tenantId: string, id: string): Promise<StorageTarget> {
  const [row] = await tx
    .select()
    .from(storageTargets)
    .where(and(eq(storageTargets.tenantId, tenantId), eq(storageTargets.id, id)))
    .limit(1);
  if (!row) {
    throw notFound();
  }
  return row;
}

/**
 * Whether the tenant has stored anything: a pack, or an endpoint repository
 * (`endpoints/<id>/` in the primary target, whether or not the machine is
 * still active; docs/AGENT.md). Either one pins the primary: its location
 * cannot change and it cannot be removed while it holds data.
 */
async function tenantHasData(tx: DbExecutor, tenantId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: packs.id })
    .from(packs)
    .where(eq(packs.tenantId, tenantId))
    .limit(1);
  if (row !== undefined) {
    return true;
  }
  const [repository] = await tx
    .select({ id: endpoints.id })
    .from(endpoints)
    .where(and(eq(endpoints.tenantId, tenantId), isNotNull(endpoints.repositorySecretId)))
    .limit(1);
  return repository !== undefined;
}

/**
 * Whether an agent still backs up to the tenant's primary: an active endpoint.
 * A "move" copies `endpoints/<id>/` too, but an active agent keeps writing to
 * whatever the primary is while it runs, and a "keep" or a promotion copies
 * nothing, so a change of the primary would leave an active endpoint with a
 * repository missing what it wrote. A revoked endpoint is only read, and stays
 * readable from the old target, which a change keeps attached (`previous`, or a
 * copy).
 */
async function hasActiveEndpoints(tx: DbExecutor, tenantId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: endpoints.id })
    .from(endpoints)
    .where(and(eq(endpoints.tenantId, tenantId), eq(endpoints.status, "active")))
    .limit(1);
  return row !== undefined;
}

async function assertNoActiveEndpoints(db: DbExecutor, tenantId: string): Promise<void> {
  if (await withTenantTx(db, tenantId, (tx) => hasActiveEndpoints(tx, tenantId))) {
    throw activeEndpoints();
  }
}

/**
 * Queues whose jobs write to, or delete from, a tenant's primary storage
 * target (docs/STORAGE.md, "Replace the primary"). `restore` is here for its
 * download engine's ZIP export (core `restore/download.ts`), which writes the
 * archive to the primary; granular and full-mailbox restore on the same
 * queue never touch storage at all. `verify` and `directory` only read, so
 * they are not in this list.
 */
export const STORAGE_WRITING_QUEUES = [
  "backup",
  "archive",
  "retention",
  "scrub",
  "storage_migration",
  "restore",
  // Imports write chunks and manifests, exports write their file (docs/IMPORT.md).
  "import",
  "export",
] as const;

/**
 * Whether the tenant has a queued or active job on a queue that writes to
 * storage. A "keep" switch (`startReplacePrimaryTx`) refuses while one
 * exists: such a job may already hold the primary that is about to become
 * the read-only "previous" target in memory, or be seconds from resolving
 * it, and would keep writing to it after the switch — packs an already-
 * running backup writes there after the cutover are missed by
 * `LegacyExcludingPackCatalog` and get reported as damaged by the next
 * scrub, and a download archive an already-running restore writes there
 * would land on a target nothing may write to any more. This closes the
 * window from the API side; the worker closes the rest of it — a job that
 * starts after the switch on a storage cache that has not yet noticed it
 * (apps/worker/src/handlers/framework.ts, `resolveStorageForJob`).
 */
async function hasActiveWriteJob(tx: DbExecutor, tenantId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: jobsTable.id })
    .from(jobsTable)
    .where(
      and(
        eq(jobsTable.tenantId, tenantId),
        inArray(jobsTable.queue, STORAGE_WRITING_QUEUES),
        inArray(jobsTable.status, ["queued", "active"]),
      ),
    )
    .limit(1);
  return row !== undefined;
}

// --- Migrations -------------------------------------------------------------------

async function loadMigrations(tx: DbExecutor, tenantId: string): Promise<StorageMigration[]> {
  return tx
    .select()
    .from(storageMigrations)
    .where(eq(storageMigrations.tenantId, tenantId))
    .orderBy(desc(storageMigrations.createdAt));
}

function activeMigrationOf(rows: readonly StorageMigration[]): StorageMigration | null {
  return rows.find((row) => UNFINISHED_MIGRATION_STATUSES.includes(row.status)) ?? null;
}

/** `job_progress.eta_seconds` for the jobs backing `migrations`, keyed by `jobs.id`. */
async function migrationEtaSeconds(
  tx: DbExecutor,
  tenantId: string,
  migrations: readonly StorageMigration[],
): Promise<Map<string, number | null>> {
  const jobIds = migrations.flatMap((row) => (row.jobId ? [row.jobId] : []));
  if (jobIds.length === 0) {
    return new Map();
  }
  const rows = await tx
    .select({ jobId: jobProgress.jobId, etaSeconds: jobProgress.etaSeconds })
    .from(jobProgress)
    .where(and(eq(jobProgress.tenantId, tenantId), inArray(jobProgress.jobId, jobIds)));
  return new Map(rows.map((row) => [row.jobId, row.etaSeconds]));
}

/** `jobs.status`/`errorMessage` for the jobs backing `migrations`, keyed by `jobs.id`. */
async function migrationJobStatuses(
  tx: DbExecutor,
  tenantId: string,
  migrations: readonly StorageMigration[],
): Promise<Map<string, { readonly status: Job["status"]; readonly errorMessage: string | null }>> {
  const jobIds = migrations.flatMap((row) => (row.jobId ? [row.jobId] : []));
  if (jobIds.length === 0) {
    return new Map();
  }
  const rows = await tx
    .select({ id: jobsTable.id, status: jobsTable.status, errorMessage: jobsTable.errorMessage })
    .from(jobsTable)
    .where(and(eq(jobsTable.tenantId, tenantId), inArray(jobsTable.id, jobIds)));
  return new Map(
    rows.map((row) => [row.id, { status: row.status, errorMessage: row.errorMessage }]),
  );
}

/** `jobs.status` values after which nothing about that job runs again. */
const TERMINAL_JOB_STATUSES: readonly Job["status"][] = ["completed", "failed", "cancelled"];

/**
 * Whether `row` is stalled (see {@link StorageMigrationDto.stalled}): its own
 * status still reads as in flight, but the job behind it already ended for
 * good or is missing, so nothing is copying or verifying any more even
 * though the row itself has not been reconciled. A `keep` migration is
 * never stalled (it switches synchronously and has no job); a fresh `move`
 * always has a `jobId` set in the same transaction that queues it
 * (`startReplacePrimaryTx`), so a missing job row here means it vanished,
 * not that it has not been created yet.
 */
function stalledStateOf(
  row: StorageMigration,
  jobStatuses: ReadonlyMap<
    string,
    { readonly status: Job["status"]; readonly errorMessage: string | null }
  >,
): { readonly stalled: boolean; readonly errorMessage: string | null } {
  if (!UNFINISHED_MIGRATION_STATUSES.includes(row.status) || !row.jobId) {
    return { stalled: false, errorMessage: null };
  }
  const job = jobStatuses.get(row.jobId);
  if (!job || TERMINAL_JOB_STATUSES.includes(job.status)) {
    return { stalled: true, errorMessage: job?.errorMessage ?? null };
  }
  return { stalled: false, errorMessage: null };
}

/**
 * The most relevant migration of each target, as its source or its
 * destination: the active one if any, else the most recently created
 * (`migrations` is already newest-first). A target is at most one side of at
 * most one migration in practice (a finished one is cleared when its target
 * is deleted, see {@link deleteTarget}), but this stays correct even if
 * history briefly disagrees.
 */
function migrationsByTargetId(
  migrations: readonly StorageMigration[],
  etaByJobId: ReadonlyMap<string, number | null>,
  jobStatuses: ReadonlyMap<
    string,
    { readonly status: Job["status"]; readonly errorMessage: string | null }
  >,
): Map<string, StorageMigrationDto> {
  const byTarget = new Map<string, StorageMigrationDto>();
  const rank = (status: StorageMigration["status"]) =>
    UNFINISHED_MIGRATION_STATUSES.includes(status) ? 1 : 0;
  const consider = (
    targetId: string | null,
    role: "source" | "destination",
    row: StorageMigration,
  ) => {
    if (!targetId) {
      return;
    }
    const eta = row.jobId ? (etaByJobId.get(row.jobId) ?? null) : null;
    const existing = byTarget.get(targetId);
    if (!existing || rank(row.status) > rank(existing.status)) {
      const dto = toMigrationDto(row, role, eta);
      const { stalled, errorMessage } = stalledStateOf(row, jobStatuses);
      byTarget.set(targetId, stalled ? withStalledJob(dto, errorMessage) : dto);
    }
  };
  for (const row of migrations) {
    consider(row.sourceTargetId, "source", row);
    consider(row.destinationTargetId, "destination", row);
  }
  return byTarget;
}

/**
 * The installation default that applies right now (the one saved under
 * Installation → Default storage, else the environment;
 * lib/installation-default.ts), or null when it is not usable. `deps.env`
 * (tests) reads that environment alone.
 */
async function readInstallationDefault(
  deps: StorageDeps,
): Promise<InstallationDefaultStorage | null> {
  if (!deps.env) {
    return currentInstallationDefault();
  }
  try {
    return installationDefaultStorage(deps.env);
  } catch (error) {
    if (error instanceof StorageTargetError) {
      return null;
    }
    throw error;
  }
}

/** Everything the rules need, from rows already loaded in the caller's transaction. */
function situationOf(
  rows: readonly StorageTarget[],
  hasData: boolean,
  defaults: InstallationDefaultStorage | null,
  actor: Actor,
  excludeId?: string,
): StorageSituation {
  const hasPrimaryTarget = rows.some((row) => row.role === "primary");
  const locationsInUse: StorageLocation[] = [];
  for (const row of rows) {
    const location = row.id === excludeId ? null : locationOf(row);
    if (location) {
      locationsInUse.push(location);
    }
  }
  if (!hasPrimaryTarget && defaults) {
    locationsInUse.push(defaults.primary);
    if (defaults.copy) {
      locationsInUse.push(defaults.copy);
    }
  }
  return {
    isProviderAdmin: actor.isProviderAdmin,
    tenantHasData: hasData,
    hasPrimaryTarget,
    locationsInUse,
  };
}

/** Secrets of the tenant, opened on demand (each read in its own tenant-pinned transaction). */
function secretReaderFor(db: DbExecutor, tenantId: string): TenantSecretReader {
  return { get: (secretId) => readSecret(db, { id: secretId, tenantId }) };
}

function validLocation(kind: StorageLocation["kind"], config: unknown): StorageLocation {
  const validation = validateStorageLocation(kind, config);
  if (!validation.ok) {
    throw invalidLocationProblem(validation.issues);
  }
  return validation.location;
}

/** Tenant admins may only reach public HTTPS endpoints (see endpoint-policy.ts). */
async function enforceEndpointPolicy(
  location: StorageLocation,
  actor: Actor,
  deps: StorageDeps,
): Promise<void> {
  if (actor.isProviderAdmin || location.kind !== "s3" || location.endpoint === null) {
    return;
  }
  const violation = await checkTenantEndpoint(location.endpoint, deps.resolveHost);
  if (violation) {
    throw endpointProblem(violation);
  }
}

function toCredentials(input: S3CredentialsInput): S3Credentials {
  return { accessKeyId: input.accessKeyId, secretAccessKey: input.secretAccessKey };
}

/** The config column for a location plus this feature's records. */
function configFor(
  location: StorageLocation,
  records: TargetConfigRecords,
): Record<string, unknown> {
  return { ...storageLocationConfig(location), ...records };
}

/** Merge this feature's records into `config` in one statement (the addressing stays as is). */
function mergeRecords(records: TargetConfigRecords): SQL {
  return sql`coalesce(${storageTargets.config}, '{}'::jsonb) || ${JSON.stringify(records)}::jsonb`;
}

/**
 * Merge `records` and a new probe into `config` in one statement. A probe that stopped before
 * its overwrite and delete step (a write, read, list or location failure: a network blip, a
 * timeout, a share briefly unmounted) found out nothing about write-once, so the finding of the
 * last probe that got there stays with the new one: a known write-once target is never treated
 * as a normal one again because a later probe failed early (docs/STORAGE.md, "Write-once
 * storage"). Only a probe that reached that step replaces it; new addressing or credentials
 * drop it together with the rest of the records ({@link updateTarget}).
 */
function mergeProbeRecords(records: TargetConfigRecords, probe: StorageProbeResult): SQL {
  if (probe.writeOnce) {
    return mergeRecords({ ...records, lastProbe: probe });
  }
  const kept = sql`${storageTargets.config} -> 'lastProbe' -> 'writeOnce'`;
  const lastProbe = sql`${JSON.stringify({ ...probe, writeOnce: undefined })}::jsonb || case when jsonb_typeof(${kept}) = 'object' then jsonb_build_object('writeOnce', ${kept}) else '{}'::jsonb end`;
  return sql`${mergeRecords(records)} || jsonb_build_object('lastProbe', ${lastProbe})`;
}

// --- Queries --------------------------------------------------------------------

export async function listTargets(
  db: Database,
  tenantId: string,
  actor: Pick<Actor, "isProviderAdmin" | "isProviderOwner">,
  deps: StorageDeps = {},
): Promise<StorageTargetListDto> {
  const { rows, hasData, migrationsByTarget, deferred, switchBlockedBy, nodes, drills } =
    await withTenantTx(db, tenantId, async (tx) => {
      const migrations = await loadMigrations(tx, tenantId);
      const [eta, jobStatuses] = await Promise.all([
        migrationEtaSeconds(tx, tenantId, migrations),
        migrationJobStatuses(tx, tenantId, migrations),
      ]);
      return {
        rows: await loadTargets(tx, tenantId),
        hasData: await tenantHasData(tx, tenantId),
        migrationsByTarget: migrationsByTargetId(migrations, eta, jobStatuses),
        deferred: await deferredDeletionCounts(tx, tenantId),
        switchBlockedBy: await tenantResticRepositories(tx, tenantId),
        nodes: await latestNodeStatuses(tx, tenantId),
        drills: await drillRowsByTarget(tx, tenantId),
      };
    });
  const defaults = await readInstallationDefault(deps);
  const inUse = !rows.some((row) => row.role === "primary");
  // Directories on the server's system disk are flagged (system-disk.ts); a few stat calls each.
  const items = await Promise.all(
    rows.map(async (row) => ({
      ...toTargetDto(row, actor, migrationsByTarget.get(row.id) ?? null, deferred.get(row.id) ?? 0),
      onSystemDisk: await locationOnSystemDisk(locationOf(row), deps.systemDisk),
      nodeStatus: nodes.get(row.id) ?? null,
      drills: toStorageDrillsDto(row, drills.get(row.id) ?? [], nodes.get(row.id)?.delivery),
    })),
  );
  return {
    items,
    installationDefault: {
      ...toInstallationDefaultDto(defaults, inUse, actor),
      onSystemDisk: await locationOnSystemDisk(defaults?.primary ?? null, deps.systemDisk),
      writeOnce: defaults ? await defaultWriteOnceFinding() : null,
    },
    tenantHasData: hasData,
    canManageLocal: actor.isProviderAdmin,
    switchBlockedBy,
  };
}

export async function getTarget(
  db: Database,
  tenantId: string,
  id: string,
  actor: Pick<Actor, "isProviderAdmin" | "isProviderOwner">,
): Promise<StorageTargetDto> {
  const { row, migration, deferred, nodeStatus, drills } = await withTenantTx(
    db,
    tenantId,
    async (tx) => {
      const row = await loadTarget(tx, tenantId, id);
      const migrations = await loadMigrations(tx, tenantId);
      const [eta, jobStatuses] = await Promise.all([
        migrationEtaSeconds(tx, tenantId, migrations),
        migrationJobStatuses(tx, tenantId, migrations),
      ]);
      return {
        row,
        migration: migrationsByTargetId(migrations, eta, jobStatuses).get(id) ?? null,
        deferred: (await deferredDeletionCounts(tx, tenantId)).get(id) ?? 0,
        nodeStatus: row.kind === "node" ? await latestNodeStatus(tx, id) : null,
        drills: await drillsDto(tx, row),
      };
    },
  );
  return { ...toTargetDto(row, actor, migration, deferred), nodeStatus, drills };
}

/**
 * "Drill now" (docs/STORAGE-NODE.md 13): queues a drill that applies to the target. The worker
 * runs a delete attempt with its monitor within five minutes, a reading drill as soon as the
 * drill queue's job runs (`send` queues it at once). One request waits at most per drill.
 */
/** The node's newest signed status as the worker stored it, for a guided drill's start. */
async function latestRawNodeStatus(tx: DbExecutor, targetId: string): Promise<NodeStatus | null> {
  const [row] = await tx
    .select({ ok: storageNodeSamples.ok, status: storageNodeSamples.status })
    .from(storageNodeSamples)
    .where(eq(storageNodeSamples.targetId, targetId))
    .orderBy(desc(storageNodeSamples.sampledAt))
    .limit(1);
  return row?.ok && row.status ? (row.status as unknown as NodeStatus) : null;
}

async function drillsDto(tx: DbExecutor, row: StorageTarget): Promise<StorageDrillsDto> {
  const delivery = row.kind === "node" ? (await latestRawNodeStatus(tx, row.id))?.delivery : null;
  return toStorageDrillsDto(row, await drillRowsOf(tx, row.id), delivery);
}

function drillNotApplicable(): ProblemError {
  return new ProblemError(409, "No such drill for this repository", {
    type: `${PROBLEM_PREFIX}drill-not-applicable`,
    detail:
      'The delete attempt runs on storage nodes, "server lost" and "whole object" on a primary, "copy instead of the primary" on a copy; the guided drills on storage nodes ("disk failure" on the appliance, "silence" on a copy).',
    extensions: { code: "drill_not_applicable" },
  });
}

const GUIDED_BLOCKED_DETAIL: Record<string, string> = {
  no_status: "Restow has no answer from the node yet. Wait for its status, then start the drill.",
  no_emergency_access:
    "The node has no emergency access. Create one at the node's console (menu 6) or with restow-store emergency-code, then start the drill.",
  not_an_appliance: "The drill disk failure is for the appliance (ISO) only.",
  no_mail:
    "The node has no mail set up, so it cannot report. Set up its mail (restow-store mail), then start the drill.",
  not_a_copy: "The drill silence pauses a copy only; a primary would stop the backups.",
  not_a_node: "Guided drills are for storage nodes.",
};

/**
 * Ask for a drill now ("Drill now"); a guided drill starts a run the person works through (for a
 * silence, the copy is paused at once).
 */
export async function requestDrill(
  db: Database,
  tenantId: string,
  id: string,
  kind: AnyDrillKind,
  actor: Pick<Actor, "id" | "email" | "ip">,
  send: () => Promise<void> = async () => {},
  now: Date = new Date(),
): Promise<StorageDrillsDto> {
  const result = await withTenantTx(db, tenantId, async (tx) => {
    const row = await loadTarget(tx, tenantId, id);
    const status = row.kind === "node" ? await latestRawNodeStatus(tx, id) : null;
    if (!drillsOf(row, status?.delivery).includes(kind)) {
      throw drillNotApplicable();
    }
    if (isGuidedDrill(kind)) {
      const blocked = guidedDrillBlocked(kind, row, status);
      if (blocked) {
        throw new ProblemError(409, "The drill cannot start", {
          type: `${PROBLEM_PREFIX}drill-blocked`,
          detail: GUIDED_BLOCKED_DETAIL[blocked] ?? blocked,
          extensions: { code: `drill_${blocked}` },
        });
      }
      const pauseEnds =
        kind === SILENCE_DRILL ? new Date(now.getTime() + silenceMs(status)) : undefined;
      if (
        await startGuidedDrill(tx, {
          tenantId,
          targetId: id,
          kind,
          requestedBy: actor.email,
          now,
          pauseEnds,
        })
      ) {
        await audit(tx, {
          tenantId,
          actor: actor.email,
          actorUserId: actor.id,
          action: "storage.target.drill_requested",
          target: id,
          targetType: "storage_target",
          ip: actor.ip,
          details: { drill: kind, ...(pauseEnds ? { pauseEnds: pauseEnds.toISOString() } : {}) },
        });
      }
      return toStorageDrillsDto(row, await drillRowsOf(tx, id), status?.delivery);
    }
    if (await queueDrill(tx, tenantId, id, kind, actor.email)) {
      await audit(tx, {
        tenantId,
        actor: actor.email,
        actorUserId: actor.id,
        action: "storage.target.drill_requested",
        target: id,
        targetType: "storage_target",
        ip: actor.ip,
        details: { drill: kind },
      });
    }
    return toStorageDrillsDto(row, await drillRowsOf(tx, id), status?.delivery);
  });
  if (kind !== DELETE_ATTEMPT_DRILL && !isGuidedDrill(kind)) {
    await send();
  }
  return result;
}

function noRunningDrill(): ProblemError {
  return new ProblemError(409, "No such step in a running drill", {
    type: `${PROBLEM_PREFIX}drill-not-running`,
    detail: "The drill is not running, or this step is one Restow checks by itself.",
    extensions: { code: "drill_not_running" },
  });
}

/** The person's answer to a step of a running guided drill; the worker ends the run. */
export async function confirmDrillStep(
  db: Database,
  tenantId: string,
  id: string,
  kind: AnyDrillKind,
  input: { step: string; result: "ok" | "failed"; note: string },
  actor: Pick<Actor, "id" | "email" | "ip">,
  send: () => Promise<void> = async () => {},
  now: Date = new Date(),
): Promise<StorageDrillsDto> {
  if (!isGuidedDrill(kind)) {
    throw noRunningDrill();
  }
  const result = await withTenantTx(db, tenantId, async (tx) => {
    const row = await loadTarget(tx, tenantId, id);
    const answered = await confirmGuidedStep(tx, {
      targetId: id,
      kind,
      step: input.step,
      result: input.result,
      note: input.note,
      by: actor.email,
      now,
    });
    if (!answered) {
      throw noRunningDrill();
    }
    await audit(tx, {
      tenantId,
      actor: actor.email,
      actorUserId: actor.id,
      action: "storage.target.drill_step_confirmed",
      target: id,
      targetType: "storage_target",
      ip: actor.ip,
      details: { drill: kind, step: input.step, result: input.result },
    });
    return drillsDto(tx, row);
  });
  await send();
  return result;
}

/** Stop a running guided drill; a silence's pause ends with it. */
export async function cancelDrill(
  db: Database,
  tenantId: string,
  id: string,
  kind: AnyDrillKind,
  actor: Pick<Actor, "id" | "email" | "ip">,
  now: Date = new Date(),
): Promise<StorageDrillsDto> {
  if (!isGuidedDrill(kind)) {
    throw noRunningDrill();
  }
  return withTenantTx(db, tenantId, async (tx) => {
    const row = await loadTarget(tx, tenantId, id);
    if (!(await cancelGuidedDrill(tx, { targetId: id, kind, by: actor.email, now }))) {
      throw noRunningDrill();
    }
    await audit(tx, {
      tenantId,
      actor: actor.email,
      actorUserId: actor.id,
      action: "storage.target.drill_cancelled",
      target: id,
      targetType: "storage_target",
      ip: actor.ip,
      details: { drill: kind },
    });
    return drillsDto(tx, row);
  });
}

// --- Changes --------------------------------------------------------------------

export async function createTarget(
  db: Database,
  tenantId: string,
  input: CreateStorageTargetInput,
  actor: Actor,
  deps: StorageDeps = {},
): Promise<StorageTargetDto> {
  const location =
    input.kind === "node"
      ? (await pairedLocation(db, tenantId, input.pairingId)).location
      : validLocation(input.kind, input.config);
  if (!actor.isProviderAdmin && location.kind === "local") {
    throw ruleProblem("local_requires_provider_admin");
  }
  await enforceEndpointPolicy(location, actor, deps);
  const defaults = await readInstallationDefault(deps);

  if (input.role === "primary" && input.migrationMode) {
    const replacesExisting = await withTenantTx(db, tenantId, async (tx) => {
      const rows = await loadTargets(tx, tenantId);
      return rows.some((row) => row.role === "primary") || (await tenantHasData(tx, tenantId));
    });
    // Nothing to replace yet (a fresh tenant): `migrationMode` was sent
    // ahead of time by a UI that does not know that yet either. Fall through
    // to the ordinary direct-create path below, exactly as without it.
    if (replacesExisting) {
      return startReplacePrimary(db, tenantId, input, location, actor, deps);
    }
  }

  try {
    const row = await withTenantTx(db, tenantId, async (tx) => {
      const rows = await loadTargets(tx, tenantId);
      const situation = situationOf(rows, await tenantHasData(tx, tenantId), defaults, actor);
      // An old location attached read-only is checked like a copy (where it lies, who may).
      const violation = decideCreate(situation, {
        role: input.role === "previous" ? "copy" : input.role,
        location,
      });
      if (violation) {
        throw ruleProblem(violation);
      }
      const { secretRef, records } = await secretOfNewTarget(tx, tenantId, input);
      const [inserted] = await tx
        .insert(storageTargets)
        .values({
          tenantId,
          name: input.name,
          kind: input.kind,
          role: input.role,
          config: configFor(location, records) as StorageTarget["config"],
          secretRef,
        })
        .returning();
      if (!inserted) {
        throw new Error("storage target insert returned no row");
      }
      if (input.kind === "node") {
        await linkPairingTarget(tx, tenantId, input.pairingId, inserted.id);
      }
      await audit(tx, {
        tenantId,
        actor: actor.email,
        actorUserId: actor.id,
        action: STORAGE_AUDIT_ACTIONS.created,
        target: inserted.id,
        targetType: "storage_target",
        ip: actor.ip,
        details: {
          name: input.name,
          kind: input.kind,
          role: input.role,
          location: describeStorageLocation(location),
        },
      });
      return inserted;
    });
    return toTargetDto(row, actor);
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw ruleProblem("primary_exists");
    }
    throw error;
  }
}

/**
 * The secret a new target refers to: S3 keys are sealed now, a storage node's client certificate
 * comes from its pairing, which is marked used in the same transaction (node-pairing.ts).
 */
async function secretOfNewTarget(
  tx: DbExecutor,
  tenantId: string,
  input: CreateStorageTargetInput,
): Promise<{ secretRef: string | null; records: TargetConfigRecords }> {
  const records: TargetConfigRecords = {};
  if (input.kind === "s3") {
    const secret = await storeSecret(tx, {
      tenantId,
      kind: "s3_credentials",
      plaintext: serializeS3CredentialsSecret(toCredentials(input.credentials)),
    });
    records.accessKeyIdHint = accessKeyIdHint(input.credentials.accessKeyId);
    return { secretRef: secret.id, records };
  }
  if (input.kind === "node") {
    return { secretRef: await claimPairing(tx, tenantId, input.pairingId), records };
  }
  return { secretRef: null, records };
}

/** The probe `startReplacePrimaryTx` requires before a "keep" switch (see its call site). */
async function verifyKeepTarget(
  db: Database,
  tenantId: string,
  location: StorageLocation,
  input: CreateStorageTargetInput,
  now: () => Date,
): Promise<void> {
  const credentials = input.kind === "s3" ? toCredentials(input.credentials) : undefined;
  const nodeCredentials =
    input.kind === "node"
      ? (await pairedLocation(db, tenantId, input.pairingId)).credentials
      : undefined;
  let opened: OpenedStorageTarget;
  try {
    opened = openStorageLocation(location, { credentials, nodeCredentials, purpose: "probe" });
  } catch (error) {
    throw openProblem(error);
  }
  const outcome = await runChecks(opened, tenantId, { requireExistingPath: false, now });
  if (!outcome.probe.ok) {
    throw keepTargetUnreachable(outcome);
  }
}

/**
 * Add a target and replace the tenant's current primary with it
 * (docs/STORAGE.md, "Replace the primary"). `keep` switches instantly, right
 * here, in one transaction: nothing is copied, the new target takes every
 * backup from now on, and the old one stays attached read-only. It refuses
 * (`keepBlockedByActiveJob`) while the tenant has a queued or active backup,
 * archive, retention, scrub or storage_migration job, so nothing already
 * running still writes to the target about to become read-only
 * (`hasActiveWriteJob`). `move` inserts the new target as a live copy (so it
 * already receives new backups) and queues the `storage_migration` job that
 * backfills everything older, verifies it by hash, and switches atomically
 * when that passes (apps/worker/src/handlers/storage-migration.ts).
 */
async function startReplacePrimary(
  db: Database,
  tenantId: string,
  input: CreateStorageTargetInput,
  location: StorageLocation,
  actor: Actor,
  deps: StorageDeps,
): Promise<StorageTargetDto> {
  const mode = input.migrationMode;
  if (mode === undefined) {
    // createTarget only calls this once input.migrationMode is set.
    throw new Error("startReplacePrimary requires migrationMode");
  }
  const defaults = await readInstallationDefault(deps);
  const now = deps.now ?? (() => new Date());

  try {
    return await startReplacePrimaryTx(
      db,
      tenantId,
      input,
      location,
      actor,
      deps,
      mode,
      defaults,
      now,
    );
  } catch (error) {
    if (isUniqueViolation(error)) {
      // A concurrent request won the race: either another primary or another
      // unfinished migration exists now, both of which the rule check above
      // would have refused had it seen them — report the same 409 instead of
      // a raw constraint violation.
      throw ruleProblem("migration_in_progress");
    }
    throw error;
  }
}

async function startReplacePrimaryTx(
  db: Database,
  tenantId: string,
  input: CreateStorageTargetInput,
  location: StorageLocation,
  actor: Actor,
  _deps: StorageDeps,
  mode: StorageMigrationModeInput,
  defaults: InstallationDefaultStorage | null,
  now: () => Date,
): Promise<StorageTargetDto> {
  // Refused before anything is probed or copied (and checked again in the
  // transaction below, where the switch is decided).
  await assertNoActiveEndpoints(db, tenantId);
  if (mode === "keep") {
    // Restic repositories are not where a "keep" switch would look for them afterwards.
    await assertNoResticRepositories(db, tenantId);
    // "keep" switches the primary immediately, in the transaction below,
    // with no copy job to catch a bad location or stale credentials
    // afterwards ("move" has its own verify pass instead): prove the target
    // is actually reachable first, the same write/read/list/delete probe
    // `POST /targets/:id/test` runs.
    await verifyKeepTarget(db, tenantId, location, input, now);
  }
  const { destination, migration } = await withTenantTx(db, tenantId, async (tx) => {
    // Credential issue takes this lock too: no run gets a credential for the primary this
    // transaction may retire, and every run that has one is seen below.
    await lockTenantStorage(tx, tenantId);
    const rows = await loadTargets(tx, tenantId);
    const situation = situationOf(rows, await tenantHasData(tx, tenantId), defaults, actor);
    const existingMigrations = await loadMigrations(tx, tenantId);
    const violation = decideReplacePrimary(situation, {
      location,
      migrationInProgress: activeMigrationOf(existingMigrations) !== null,
    });
    if (violation) {
      throw ruleProblem(violation);
    }
    if (await hasActiveEndpoints(tx, tenantId)) {
      throw activeEndpoints();
    }
    if (mode === "keep") {
      const kinds = await tenantResticRepositories(tx, tenantId);
      if (kinds) {
        throw switchBlockedByRepositories(kinds);
      }
    }
    if (mode === "keep" && (await hasActiveWriteJob(tx, tenantId))) {
      throw keepBlockedByActiveJob();
    }
    if (mode === "keep" && (await hasRunningRepositoryRun(tx, tenantId))) {
      throw switchBlockedByRuns();
    }
    if (await repositoryRepairActive(tx, tenantId)) {
      throw switchBlockedByRepair();
    }
    const currentPrimary = rows.find((row) => row.role === "primary") ?? null;

    const { secretRef, records } = await secretOfNewTarget(tx, tenantId, input);
    const config = configFor(location, records) as StorageTarget["config"];

    if (mode === "keep") {
      if (currentPrimary) {
        await tx
          .update(storageTargets)
          .set({ role: "previous" })
          .where(
            and(eq(storageTargets.tenantId, tenantId), eq(storageTargets.id, currentPrimary.id)),
          );
      }
      const [inserted] = await tx
        .insert(storageTargets)
        .values({
          tenantId,
          name: input.name,
          kind: input.kind,
          role: "primary",
          config,
          secretRef,
        })
        .returning();
      if (!inserted) {
        throw new Error("storage target insert returned no row");
      }
      if (input.kind === "node") {
        await linkPairingTarget(tx, tenantId, input.pairingId, inserted.id);
      }
      const sourceTargetId = currentPrimary
        ? currentPrimary.id
        : await insertRetiredInstallationDefault(tx, tenantId);
      const at = now();
      const [migrationRow] = await tx
        .insert(storageMigrations)
        .values({
          tenantId,
          sourceTargetId,
          destinationTargetId: inserted.id,
          mode: "keep",
          status: "completed",
          objectsTotal: 0,
          objectsDone: 0,
          startedAt: at,
          verifiedAt: at,
          switchedAt: at,
          finishedAt: at,
        })
        .returning();
      if (!migrationRow) {
        throw new Error("storage migration insert returned no row");
      }
      await audit(tx, {
        tenantId,
        actor: actor.email,
        actorUserId: actor.id,
        action: STORAGE_AUDIT_ACTIONS.migrationStarted,
        target: inserted.id,
        targetType: "storage_target",
        ip: actor.ip,
        details: {
          mode,
          instant: true,
          sourcePrimary: sourceTargetId,
          location: describeStorageLocation(location),
        },
      });
      return { destination: inserted, migration: migrationRow };
    }

    // mode === "move": the destination starts as a live copy so new backups
    // replicate to it immediately; the background job backfills the rest.
    const [inserted] = await tx
      .insert(storageTargets)
      .values({ tenantId, name: input.name, kind: input.kind, role: "copy", config, secretRef })
      .returning();
    if (!inserted) {
      throw new Error("storage target insert returned no row");
    }
    if (input.kind === "node") {
      await linkPairingTarget(tx, tenantId, input.pairingId, inserted.id);
    }
    const [migrationRow] = await tx
      .insert(storageMigrations)
      .values({
        tenantId,
        sourceTargetId: currentPrimary?.id ?? null,
        destinationTargetId: inserted.id,
        mode: "move",
        status: "queued",
      })
      .returning();
    if (!migrationRow) {
      throw new Error("storage migration insert returned no row");
    }
    const payload: StorageMigrationJobPayload = {
      jobId: randomUUID(),
      tenantId,
      migrationId: migrationRow.id,
    };
    const pgBossJobId = await sendJob(tx, "storage_migration", payload, db);
    if (pgBossJobId === null) {
      // The singleton key is the fresh migration id, so this can only mean
      // pg-boss's schema is not ready yet (a fresh install before the worker
      // has started once). The migration row stays "queued"; nothing polls
      // it, so surface this instead of leaving the admin waiting forever.
      throw new ProblemError(503, "Job queue not ready", {
        type: `${PROBLEM_PREFIX}queue-not-ready`,
        detail: "The background job queue is not ready yet. Try again in a moment.",
      });
    }
    await tx.insert(jobsTable).values({
      id: payload.jobId,
      tenantId,
      queue: "storage_migration",
      status: "queued",
      payload: payload as unknown as Record<string, unknown>,
      pgBossJobId,
    });
    const [linked] = await tx
      .update(storageMigrations)
      .set({ jobId: payload.jobId })
      .where(
        and(eq(storageMigrations.tenantId, tenantId), eq(storageMigrations.id, migrationRow.id)),
      )
      .returning();
    await audit(tx, {
      tenantId,
      actor: actor.email,
      actorUserId: actor.id,
      action: STORAGE_AUDIT_ACTIONS.migrationStarted,
      target: inserted.id,
      targetType: "storage_target",
      ip: actor.ip,
      details: {
        mode,
        sourcePrimary: currentPrimary?.id ?? "installation_default",
        location: describeStorageLocation(location),
        jobId: payload.jobId,
      },
    });
    return { destination: inserted, migration: linked ?? migrationRow };
  });
  return toTargetDto(destination, actor, toMigrationDto(migration, "destination", null));
}

/** A placeholder row standing for the environment default just retired (docs/STORAGE.md). */
async function insertRetiredInstallationDefault(tx: DbExecutor, tenantId: string): Promise<string> {
  const [placeholder] = await tx
    .insert(storageTargets)
    .values({
      tenantId,
      name: null,
      kind: "installation_default",
      role: "previous",
      config: {},
    })
    .returning({ id: storageTargets.id });
  if (!placeholder) {
    throw new Error("installation-default placeholder insert returned no row");
  }
  return placeholder.id;
}

/**
 * Cancel a storage migration that has not finished yet, or finalize one whose
 * job already ended without the migration row noticing.
 *
 * A queued job is withdrawn from pg-boss and the migration is finished right
 * here; a running one is flagged and the worker aborts it at its next
 * checkpoint, finishing the migration row itself once it notices (docs/
 * STORAGE.md). `switching` is not cancellable: the worker commits that atomic
 * step within moments, so flagging it now would not stop it, only leave a
 * "cancelled" audit entry next to one that says it switched.
 *
 * This is also how an admin recovers a migration whose job died for good
 * (an unreachable destination that exhausted its retries, a worker that
 * never came back): its `jobs` row is `failed`, `completed` or `cancelled`,
 * or gone, while `storage_migrations` is still `copying` or `verifying`
 * because nothing told it otherwise. This action notices that and finishes
 * the row to match, so the card stops reading "Migrating" forever and, for a
 * `move`, the operator can try again with a fresh job for the same
 * destination. *
 * The queued job is withdrawn on `queueDb`, the installation pool unless a
 * caller (a test with a database of its own) names another.
 */
export async function cancelMigration(
  db: Database,
  tenantId: string,
  destinationTargetId: string,
  actor: Actor,
  queueDb?: Database,
): Promise<StorageMigrationDto> {
  const { migration, pgBossCancel } = await withTenantTx(db, tenantId, async (tx) => {
    const [migration] = await tx
      .select()
      .from(storageMigrations)
      .where(
        and(
          eq(storageMigrations.tenantId, tenantId),
          eq(storageMigrations.destinationTargetId, destinationTargetId),
        ),
      )
      .orderBy(desc(storageMigrations.createdAt))
      .limit(1);
    if (!migration) {
      throw migrationNotFound();
    }
    if (!UNFINISHED_MIGRATION_STATUSES.includes(migration.status)) {
      throw migrationNotCancellable(migration.status);
    }
    const jobRow = migration.jobId
      ? ((
          await tx
            .select({
              status: jobsTable.status,
              pgBossJobId: jobsTable.pgBossJobId,
              errorMessage: jobsTable.errorMessage,
            })
            .from(jobsTable)
            .where(and(eq(jobsTable.tenantId, tenantId), eq(jobsTable.id, migration.jobId)))
            .limit(1)
        )[0] ?? null)
      : null;
    const jobIsLive = jobRow !== null && LIVE_JOB_STATUSES.includes(jobRow.status);

    let pgBossCancel: string | null = null;
    let finished = migration;

    if (!jobIsLive) {
      // The job already ended for good (or there never was one) but the
      // migration itself was left open: finalize it now, mirroring what
      // actually happened rather than claiming this click stopped it.
      const resultStatus: StorageMigration["status"] =
        jobRow?.status === "cancelled" ? "cancelled" : "failed";
      const errorMessage =
        resultStatus === "failed"
          ? (jobRow?.errorMessage ?? "the background job for this migration is no longer running")
          : null;
      const [updated] = await tx
        .update(storageMigrations)
        .set({ status: resultStatus, errorMessage, finishedAt: new Date() })
        .where(
          and(eq(storageMigrations.tenantId, tenantId), eq(storageMigrations.id, migration.id)),
        )
        .returning();
      finished = updated ?? migration;
    } else if (!CANCELLABLE_MIGRATION_STATUSES.includes(migration.status)) {
      throw migrationNotCancellable(migration.status);
    } else if (jobRow.status === "queued") {
      await tx
        .update(jobsTable)
        .set({ status: "cancelled", completedAt: new Date(), cursor: null })
        .where(and(eq(jobsTable.tenantId, tenantId), eq(jobsTable.id, migration.jobId as string)));
      pgBossCancel = jobRow.pgBossJobId;
      // Nothing was ever running: finish the migration right away instead
      // of waiting for a worker that never picked it up to notice.
      const [updated] = await tx
        .update(storageMigrations)
        .set({ status: "cancelled", finishedAt: new Date() })
        .where(
          and(eq(storageMigrations.tenantId, tenantId), eq(storageMigrations.id, migration.id)),
        )
        .returning();
      finished = updated ?? migration;
    } else {
      await tx
        .update(jobsTable)
        .set({ status: "cancelled" })
        .where(and(eq(jobsTable.tenantId, tenantId), eq(jobsTable.id, migration.jobId as string)));
      // The worker's cancel poll finds this within its usual interval and
      // aborts the job; it finishes storage_migrations itself when it does
      // (apps/worker/src/handlers/storage-migration.ts), so the status here
      // stays as it was until then.
    }
    await audit(tx, {
      tenantId,
      actor: actor.email,
      actorUserId: actor.id,
      action: STORAGE_AUDIT_ACTIONS.migrationCancelled,
      target: destinationTargetId,
      targetType: "storage_target",
      ip: actor.ip,
      details: {
        migrationId: migration.id,
        previousStatus: migration.status,
        resultStatus: finished.status,
      },
    });
    return { migration: finished, pgBossCancel };
  });
  if (pgBossCancel) {
    // Best effort: the row already says cancelled either way.
    await cancelQueuedJob("storage_migration", pgBossCancel, queueDb).catch(() => undefined);
  }
  return toMigrationDto(migration, "destination", null);
}

/**
 * Re-queue a failed `move` migration for the same destination, instead of
 * requiring delete-and-recreate (which `location_overlap` refuses anyway
 * while the destination row is still there). Resets progress; the fresh job
 * starts its copy pass from scratch, but every object already on the
 * destination is found present and verified quickly rather than rewritten.
 */
export async function retryMigration(
  db: Database,
  tenantId: string,
  destinationTargetId: string,
  actor: Actor,
): Promise<StorageMigrationDto> {
  const { migration } = await withTenantTx(db, tenantId, async (tx) => {
    const [migration] = await tx
      .select()
      .from(storageMigrations)
      .where(
        and(
          eq(storageMigrations.tenantId, tenantId),
          eq(storageMigrations.destinationTargetId, destinationTargetId),
        ),
      )
      .orderBy(desc(storageMigrations.createdAt))
      .limit(1);
    if (!migration) {
      throw migrationNotFound();
    }
    if (migration.mode !== "move" || migration.status !== "failed") {
      throw migrationNotRetryable(migration.status);
    }
    const [destinationRow] = await tx
      .select({ id: storageTargets.id, role: storageTargets.role })
      .from(storageTargets)
      .where(and(eq(storageTargets.tenantId, tenantId), eq(storageTargets.id, destinationTargetId)))
      .limit(1);
    if (destinationRow?.role !== "copy") {
      throw notFound();
    }
    const jobId = randomUUID();
    const payload: StorageMigrationJobPayload = { jobId, tenantId, migrationId: migration.id };
    const pgBossJobId = await sendJob(tx, "storage_migration", payload, db);
    if (pgBossJobId === null) {
      throw new ProblemError(503, "Job queue not ready", {
        type: `${PROBLEM_PREFIX}queue-not-ready`,
        detail: "The background job queue is not ready yet. Try again in a moment.",
      });
    }
    await tx.insert(jobsTable).values({
      id: jobId,
      tenantId,
      queue: "storage_migration",
      status: "queued",
      payload: payload as unknown as Record<string, unknown>,
      pgBossJobId,
    });
    const [updated] = await tx
      .update(storageMigrations)
      .set({
        status: "queued",
        jobId,
        errorMessage: null,
        finishedAt: null,
        startedAt: null,
        verifiedAt: null,
        objectsDone: 0,
        bytesDone: 0,
      })
      .where(and(eq(storageMigrations.tenantId, tenantId), eq(storageMigrations.id, migration.id)))
      .returning();
    await audit(tx, {
      tenantId,
      actor: actor.email,
      actorUserId: actor.id,
      action: STORAGE_AUDIT_ACTIONS.migrationStarted,
      target: destinationTargetId,
      targetType: "storage_target",
      ip: actor.ip,
      details: {
        mode: "move",
        retry: true,
        sourcePrimary: migration.sourceTargetId ?? "installation_default",
        jobId,
      },
    });
    return { migration: updated ?? migration };
  });
  return toMigrationDto(migration, "destination", null);
}

export async function updateTarget(
  db: Database,
  tenantId: string,
  id: string,
  patch: UpdateStorageTargetInput,
  actor: Actor,
  deps: StorageDeps = {},
): Promise<StorageTargetDto> {
  const current = await withTenantTx(db, tenantId, (tx) => loadTarget(tx, tenantId, id));
  if (patch.credentials && current.kind !== "s3") {
    throw credentialsNotApplicable();
  }
  let next: StorageLocation | null = null;
  if (patch.config) {
    if (current.kind === "installation_default") {
      // The placeholder for a retired installation default has no addressing
      // of its own to edit (docs/STORAGE.md); only its name may change.
      throw installationDefaultReadOnly();
    }
    if (current.kind === "node") {
      // A node's address and certificate come from pairing only: pair it again to change them.
      throw nodeAddressFromPairing();
    }
    next = validLocation(current.kind, parseOrProblem(configSchemaFor(current.kind), patch.config));
  }
  if (next) {
    await enforceEndpointPolicy(next, actor, deps);
    if (!patch.credentials && credentialsBoundElsewhere(locationOf(current), next)) {
      throw credentialsRequired();
    }
  }
  const defaults = await readInstallationDefault(deps);

  const row = await withTenantTx(db, tenantId, async (tx) => {
    const row = await loadTarget(tx, tenantId, id);
    const currentLocation = locationOf(row);
    const rows = await loadTargets(tx, tenantId);
    const situation = situationOf(rows, await tenantHasData(tx, tenantId), defaults, actor, id);
    const migrationInProgress = activeMigrationOf(await loadMigrations(tx, tenantId)) !== null;
    // A row whose stored addressing no longer validates can always be repaired
    // (by whoever may manage its kind): there is no valid location to protect.
    const violation = currentLocation
      ? decideUpdate(situation, {
          role: row.role,
          current: currentLocation,
          next,
          migrationInProgress,
        })
      : canManageKind(row.kind, actor.isProviderAdmin)
        ? null
        : "local_requires_provider_admin";
    if (violation) {
      throw ruleProblem(violation);
    }

    const records = recordsOf(row);
    const changes: Partial<typeof storageTargets.$inferInsert> = {};
    const changed: string[] = [];
    let secretRef = row.secretRef;
    let hint = records.accessKeyIdHint ?? null;

    if (patch.name !== undefined && patch.name !== row.name) {
      changes.name = patch.name;
      changed.push("name");
    }
    if (patch.credentials) {
      const plaintext = serializeS3CredentialsSecret(toCredentials(patch.credentials));
      if (secretRef) {
        await replaceSecret(tx, { id: secretRef, tenantId }, plaintext);
      } else {
        secretRef = (await storeSecret(tx, { tenantId, kind: "s3_credentials", plaintext })).id;
        changes.secretRef = secretRef;
      }
      hint = accessKeyIdHint(patch.credentials.accessKeyId);
      changed.push("credentials");
    }
    const location = next ?? currentLocation;
    const addressingChanged =
      next !== null && (currentLocation === null || !sameAddressing(currentLocation, next));
    if (addressingChanged) {
      changed.push("config");
    }
    if (location && (addressingChanged || patch.credentials)) {
      // New addressing or credentials: what the last probe proved no longer applies.
      changes.config = configFor(location, { accessKeyIdHint: hint }) as StorageTarget["config"];
      changes.status = "unverified";
      changes.errorMessage = null;
      changes.checkedAt = null;
    }
    if (changed.length === 0) {
      return row;
    }
    const [updated] = await tx
      .update(storageTargets)
      .set(changes)
      .where(and(eq(storageTargets.tenantId, tenantId), eq(storageTargets.id, id)))
      .returning();
    if (!updated) {
      throw notFound();
    }
    await audit(tx, {
      tenantId,
      actor: actor.email,
      actorUserId: actor.id,
      action: STORAGE_AUDIT_ACTIONS.updated,
      target: id,
      targetType: "storage_target",
      ip: actor.ip,
      details: {
        changed,
        ...(addressingChanged && location ? { location: describeStorageLocation(location) } : {}),
        ...(addressingChanged && currentLocation && next
          ? { moved: movesLocation(currentLocation, next) }
          : {}),
      },
    });
    return updated;
  });
  return toTargetDto(row, actor);
}

function sameAddressing(a: StorageLocation, b: StorageLocation): boolean {
  return JSON.stringify(storageLocationConfig(a)) === JSON.stringify(storageLocationConfig(b));
}

/**
 * Open a `previous` target for reading. Most rows have addressing of their
 * own; the one exception is the retired-installation-default placeholder
 * (`kind: "installation_default"`, `config: {}` —
 * {@link insertRetiredInstallationDefault}), which carries none and opens to
 * the environment's default instead, exactly as an absent primary row does
 * for the worker (`resolveStorageTargets`, packages/core/src/storage/
 * factory.ts). Without this case `openStorageTarget` rejects the placeholder
 * as an `unknown_kind`, which made it permanently undeletable once it no
 * longer held anything exclusive (it could never pass this very check).
 */
async function openPreviousTarget(
  db: Database,
  tenantId: string,
  row: StorageTarget,
  deps: StorageDeps,
): Promise<StorageBackend> {
  if (row.kind === "installation_default") {
    const defaults = await readInstallationDefault(deps);
    if (!defaults) {
      throw defaultUnavailable();
    }
    return openInstallationDefault(defaults).primary.backend;
  }
  return openStorageTarget(row, secretReaderFor(db, tenantId)).then(
    (opened) => opened.backend,
    (error: unknown) => {
      throw openProblem(error);
    },
  );
}

/**
 * Storage keys under this tenant's packs/, manifests/ and keys/ prefixes that
 * still matter to a restore. Retention (apps/worker/src/handlers/retention.ts)
 * and GC (packages/core/src/verify/gc.ts) only ever touch `[primary,
 * ...copies]`, never a retired `previous` target, so a `previous` target
 * accumulates objects those two housekeeping jobs would otherwise have
 * removed: the manifest of a snapshot retention pruned, a pack GC already
 * repacked or dropped, an abandoned `.partial` checkpoint. None of that is
 * exclusive data worth blocking a delete over — it is garbage nothing
 * references any more, and {@link previousTargetExclusiveObjects} must not
 * count it.
 */
async function liveExclusiveObjectKeys(
  db: Database,
  tenantId: string,
): Promise<{
  readonly packs: ReadonlySet<string>;
  readonly manifests: ReadonlySet<string>;
  readonly keys: ReadonlySet<string>;
}> {
  return withTenantTx(db, tenantId, async (tx) => {
    const [packRowsResult, manifestRows, keyRows] = await Promise.all([
      packRows(tx, tenantId),
      tx
        .select({ manifestPath: snapshots.manifestPath })
        .from(snapshots)
        .where(
          and(
            eq(snapshots.tenantId, tenantId),
            eq(snapshots.status, "active"),
            isNotNull(snapshots.manifestPath),
          ),
        ),
      tx
        .select({ keyVersion: tenantKeys.keyVersion })
        .from(tenantKeys)
        .where(eq(tenantKeys.tenantId, tenantId)),
    ]);
    return {
      packs: new Set(packRowsResult.map((pack) => pack.path)),
      manifests: new Set(
        manifestRows.flatMap((row) => (row.manifestPath === null ? [] : [row.manifestPath])),
      ),
      keys: new Set(keyRows.map((row) => wrappedKeyKey(tenantId, row.keyVersion))),
    };
  });
}

/** The catalog's retention of archive items by id (core `ArchiveRecordRetention`). */
function archiveRecordRetention(db: Database, tenantId: string): ArchiveRecordRetention {
  return async (itemIds) => {
    const ids = itemIds.filter((id) => UUID_PATTERN.test(id));
    const found = new Map<string, Date | null>();
    if (ids.length === 0) {
      return found;
    }
    const rows = await withTenantTx(db, tenantId, (tx) =>
      tx
        .select({ id: archiveItems.id, retentionUntil: archiveItems.retentionUntil })
        .from(archiveItems)
        .where(and(eq(archiveItems.tenantId, tenantId), inArray(archiveItems.id, ids))),
    );
    for (const row of rows) {
      found.set(row.id, row.retentionUntil);
    }
    return found;
  };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_EXCLUSIVE_KEYS = 20;
const ARCHIVE_LOOKUP_BATCH = 1000;

/**
 * Sealed archive records (tenants/<tid>/archive/) that `previous` holds and no current
 * target does, of items the catalog still holds: the records are the archive's storage
 * source of truth (packages/core/src/archive/FORMAT.md) and carry its retention, so a
 * location that is their only copy must not be removed. A record of an item deleted after
 * its retention does not count.
 */
async function exclusiveArchiveRecords(
  tenantId: string,
  previous: StorageBackend,
  others: readonly StorageBackend[],
  retention: ArchiveRecordRetention,
): Promise<ExclusiveObjectsCheck> {
  const candidates = await checkSourceExclusiveObjects({
    source: previous,
    others,
    prefix: archive.archivePrefix(tenantId),
    maxReportedKeys: Number.MAX_SAFE_INTEGER,
    isLive: (key) => archive.archiveItemIdOfKey(tenantId, key) !== null,
  });
  const exclusiveKeys: string[] = [];
  let exclusiveKeysOmitted = 0;
  const keys = candidates.exclusiveKeys;
  for (let i = 0; i < keys.length; i += ARCHIVE_LOOKUP_BATCH) {
    const batch = keys.slice(i, i + ARCHIVE_LOOKUP_BATCH);
    const live = await retention(
      batch.map((key) => archive.archiveItemIdOfKey(tenantId, key) as string),
    );
    for (const key of batch) {
      if (!live.has(archive.archiveItemIdOfKey(tenantId, key) as string)) {
        continue;
      }
      if (exclusiveKeys.length < MAX_EXCLUSIVE_KEYS) {
        exclusiveKeys.push(key);
      } else {
        exclusiveKeysOmitted++;
      }
    }
  }
  return {
    exclusive: exclusiveKeys.length > 0 || exclusiveKeysOmitted > 0,
    exclusiveKeys,
    exclusiveKeysOmitted,
  };
}

/**
 * The storage prefixes of the tenant's restic repositories: machines (also revoked ones),
 * containers and file shares.
 */
async function resticRepositoryPrefixes(db: Database, tenantId: string): Promise<string[]> {
  return withTenantTx(db, tenantId, async (tx) => {
    const [machines, guests, shares] = await Promise.all([
      tx
        .select({ id: endpoints.id })
        .from(endpoints)
        .where(and(eq(endpoints.tenantId, tenantId), isNotNull(endpoints.repositorySecretId))),
      tx
        .select({ id: pveGuests.id, prefix: pveGuests.repositoryPrefix })
        .from(pveGuests)
        .where(
          and(
            eq(pveGuests.tenantId, tenantId),
            or(isNotNull(pveGuests.repositoryReadyAt), isNotNull(pveGuests.repositorySecretId)),
          ),
        ),
      tx
        .select({ id: fileShares.id, prefix: fileShares.repositoryPrefix })
        .from(fileShares)
        .where(and(eq(fileShares.tenantId, tenantId), isNotNull(fileShares.repositorySecretId))),
    ]);
    // The prefix each repository's current chain lies under (a fresh one on write-once storage).
    return [
      ...machines.map((row) => endpointPrefix(row.id)),
      ...guests.map((row) => repositoryPrefixOf("container", row.id, row.prefix)),
      ...shares.map((row) => repositoryPrefixOf("file_share", row.id, row.prefix)),
    ];
  });
}

/** Whether an owner's current chain lies under a fresh prefix (`<id>.chain-<n>/`). */
function hasOtherChain(current: ReadonlySet<string>, top: string, ownerId: string): boolean {
  for (const prefix of current) {
    if (prefix.startsWith(`${top}${ownerId}.chain-`)) {
      return true;
    }
  }
  return false;
}

/** Where each kind of the tenant's restic repositories lies, and every owner id of that kind. */
async function repositoryOwnerIds(
  db: Database,
  tenantId: string,
): Promise<{ top: string; ids: ReadonlySet<string> }[]> {
  return withTenantTx(db, tenantId, async (tx) => {
    const [machines, guests, shares] = await Promise.all([
      tx.select({ id: endpoints.id }).from(endpoints).where(eq(endpoints.tenantId, tenantId)),
      tx.select({ id: pveGuests.id }).from(pveGuests).where(eq(pveGuests.tenantId, tenantId)),
      tx.select({ id: fileShares.id }).from(fileShares).where(eq(fileShares.tenantId, tenantId)),
    ]);
    return [
      { top: "endpoints/", ids: new Set(machines.map((row) => row.id)) },
      { top: "pve-guests/", ids: new Set(guests.map((row) => row.id)) },
      { top: "file-shares/", ids: new Set(shares.map((row) => row.id)) },
    ];
  });
}

/**
 * The tenant's moved-aside repository folders (`<prefix>.orphaned-<time>/`: what the repository
 * repair or a new backup chain set aside instead of deleting) and earlier chains left where they
 * were on write-once storage (`<id>/` or `<id>.chain-<n>/` that no repository's current chain lies
 * under, endpoints/repository-prefix.ts) that `backend` holds and none of `others` holds whole.
 * Neither a `move` nor the repair copies them, so a retired target may be the only place left
 * that has them.
 */
async function exclusiveMovedAsideFolders(
  db: Database,
  tenantId: string,
  backend: StorageBackend,
  others: readonly StorageBackend[],
): Promise<string[]> {
  const folders: string[] = [];
  const current = new Set(await resticRepositoryPrefixes(db, tenantId));
  for (const { top, ids } of await repositoryOwnerIds(db, tenantId)) {
    if (ids.size === 0) {
      continue;
    }
    const byFolder = new Map<string, string[]>();
    for (const key of await backend.list(top)) {
      const end = key.indexOf("/", top.length);
      const folder = end < 0 ? null : key.slice(top.length, end);
      const parsed = folder ? repositoryFolderOf(folder) : null;
      if (!folder || !parsed || !ids.has(parsed.ownerId)) {
        continue;
      }
      const prefix = `${top}${folder}/`;
      // A current chain is checked as a repository (`endpointRepositories`), not here; an
      // owner's default prefix without any recorded chain of another prefix is its current one.
      if (
        !parsed.movedAside &&
        (current.has(prefix) ||
          (parsed.chain === 1 && !hasOtherChain(current, top, parsed.ownerId)))
      ) {
        continue;
      }
      byFolder.set(prefix, [...(byFolder.get(prefix) ?? []), key]);
    }
    for (const [prefix, keys] of byFolder) {
      const elsewhere = new Set<string>();
      for (const other of others) {
        for (const key of await other.list(prefix)) {
          elsewhere.add(key);
        }
      }
      if (keys.some((key) => !elsewhere.has(key))) {
        folders.push(prefix);
      }
    }
  }
  return folders;
}

/**
 * Whether every pack, manifest, wrapped key and sealed archive record this
 * `previous` target holds that still matters also exists on the tenant's current primary or a copy (a
 * fresh, real-storage listing — "Probes and listings talk to real storage, so
 * they never run inside a database transaction", the same rule
 * `completenessOf` and `promoteTarget` follow). A manifest is exactly as
 * exclusive a loss as its packs: without it nothing knows which chunks a
 * snapshot needs, however many of those chunks happen to exist elsewhere.
 * Anything still live and found nowhere else means some snapshot can only
 * ever be restored from this location; removing it would make that snapshot
 * unrestorable with no way back (docs/STORAGE.md, "Removing an old
 * location"). Objects retention or GC would already have removed had they
 * been able to reach this target are not counted (see
 * {@link liveExclusiveObjectKeys}) — otherwise the first prune or scrub after
 * a "move" switch would leave garbage that blocks the delete forever.
 */
async function previousTargetExclusiveObjects(
  db: Database,
  tenantId: string,
  row: StorageTarget,
  rows: readonly StorageTarget[],
  deps: StorageDeps,
): Promise<
  ExclusiveObjectsCheck & {
    readonly endpointRepositories: readonly string[];
    readonly movedAside: readonly string[];
  }
> {
  const previousBackend = await openPreviousTarget(db, tenantId, row, deps);
  const [primary, copies, live] = await Promise.all([
    openEffectivePrimary(db, tenantId, rows, deps),
    openCopyBackends(db, tenantId, rows),
    liveExclusiveObjectKeys(db, tenantId),
  ]);
  const others = [primary.backend, ...copies];
  const repositoryPrefixes = await resticRepositoryPrefixes(db, tenantId);
  const prefixes: ReadonlyArray<{
    readonly prefix: string;
    readonly isLive: (key: string) => boolean;
  }> = [
    { prefix: packPrefix(tenantId), isLive: (key) => live.packs.has(key) },
    { prefix: manifestPrefix(tenantId), isLive: (key) => live.manifests.has(key) },
    { prefix: keyPrefix(tenantId), isLive: (key) => live.keys.has(key) },
  ];
  try {
    const checks = await Promise.all([
      ...prefixes.map(({ prefix, isLive }) =>
        checkSourceExclusiveObjects({ source: previousBackend, others, prefix, isLive }),
      ),
      exclusiveArchiveRecords(
        tenantId,
        previousBackend,
        others,
        archiveRecordRetention(db, tenantId),
      ),
    ]);
    // A restic repository (a machine's, docs/AGENT.md; a container's; a file share's) of which
    // this location holds any file no other target has: not only its `config` (a run split by
    // a switch left early packs here while `config` is on the new primary too), every data,
    // index, snapshot and key file counts. Lock files are transient and do not.
    const endpointKeys: string[] = [];
    const owners = await withTenantTx(db, tenantId, (tx) => promotionRepositories(tx, tenantId));
    for (const prefix of repositoryPrefixes) {
      const here = (await previousBackend.list(prefix)).filter(
        (key) => !key.startsWith(`${prefix}locks/`),
      );
      if (here.length === 0) {
        continue;
      }
      const elsewhere = new Set<string>();
      for (const other of others) {
        for (const key of await other.list(prefix)) {
          elsewhere.add(key);
        }
      }
      if (here.some((key) => !elsewhere.has(key))) {
        // The primary holds a repository copy here: a promotion made it the repository and
        // carried the restore points over to it ("Promoting a copy"). What this location holds
        // under the prefix is the chain that promotion replaced; it pins the location only while
        // a record still names one of its snapshots (one the promotion could not carry over).
        const owner = owners.find((entry) => entry.prefix === prefix);
        const replaced =
          owner !== undefined &&
          (await primary.backend.head(`${prefix}${REPOSITORY_COPY_MARKER_FILE}`)) !== null &&
          !(await namesSnapshotHere(db, tenantId, owner, here, prefix));
        if (!replaced) {
          endpointKeys.push(prefix);
        }
      }
    }
    const movedAside = await exclusiveMovedAsideFolders(db, tenantId, previousBackend, others);
    return {
      movedAside,
      exclusive: checks.some((check) => check.exclusive),
      exclusiveKeys: checks.flatMap((check) => check.exclusiveKeys),
      exclusiveKeysOmitted: checks.reduce((sum, check) => sum + check.exclusiveKeysOmitted, 0),
      endpointRepositories: endpointKeys,
    };
  } catch (error) {
    throw new ProblemError(502, "Storage not reachable", {
      type: `${PROBLEM_PREFIX}unreachable`,
      detail: "Listing this location or the current targets failed. Test the targets first.",
      extensions: { code: classifyStorageError(error), error: describeStorageError(error) },
    });
  }
}

/** Whether a record of the repository still names a snapshot file among `keys`. */
async function namesSnapshotHere(
  db: Database,
  tenantId: string,
  owner: PromotionRepository,
  keys: readonly string[],
  prefix: string,
): Promise<boolean> {
  const snapshots = keys
    .filter((key) => key.startsWith(`${prefix}snapshots/`))
    .map((key) => key.slice(`${prefix}snapshots/`.length));
  if (snapshots.length === 0) {
    return false;
  }
  const recorded = await withTenantTx(db, tenantId, (tx) =>
    recordedSnapshotValues(tx, tenantId, owner),
  );
  return recorded.some((value) => snapshots.some((id) => id.startsWith(value)));
}

export async function deleteTarget(
  db: Database,
  tenantId: string,
  id: string,
  actor: Actor,
  deps: StorageDeps = {},
): Promise<void> {
  const defaults = await readInstallationDefault(deps);
  const { row, rows } = await withTenantTx(db, tenantId, async (tx) => {
    const row = await loadTarget(tx, tenantId, id);
    const rows = await loadTargets(tx, tenantId);
    const situation = situationOf(rows, await tenantHasData(tx, tenantId), defaults, actor, id);
    const violation = decideDelete(situation, { role: row.role, kind: row.kind });
    if (violation) {
      throw ruleProblem(violation);
    }
    return { row, rows };
  });

  // Real-storage check, outside any transaction (see the doc comment above);
  // only a retired `previous` target can hold packs unreachable any other
  // way, so only it needs this before removal.
  if (row.role === "previous") {
    const exclusive = await previousTargetExclusiveObjects(db, tenantId, row, rows, deps);
    if (exclusive.endpointRepositories.length > 0) {
      throw previousHoldsEndpointRepositories(exclusive.endpointRepositories);
    }
    if (exclusive.movedAside.length > 0) {
      throw previousHoldsMovedAside(exclusive.movedAside);
    }
    if (exclusive.exclusive) {
      throw previousHoldsExclusiveData(exclusive);
    }
  }

  await withTenantTx(db, tenantId, async (tx) => {
    // Re-checked fresh: the row (or the tenant's data) could have changed
    // since the read above, and nothing else re-validates before the delete.
    const fresh = await loadTarget(tx, tenantId, id);
    const freshRows = await loadTargets(tx, tenantId);
    const freshSituation = situationOf(
      freshRows,
      await tenantHasData(tx, tenantId),
      defaults,
      actor,
      id,
    );
    const freshViolation = decideDelete(freshSituation, { role: fresh.role, kind: fresh.kind });
    if (freshViolation) {
      throw ruleProblem(freshViolation);
    }
    // storage_migrations references both its endpoints with onDelete:
    // "restrict" (packages/db/src/schema/storage.ts) on purpose: this row is
    // the evidence a move happened. An unfinished migration must keep
    // blocking the delete; a finished one's evidence already lives in the
    // audit log written when it ran, so its row can be cleared here to free
    // the reference (the other endpoint, if still alive, simply stops
    // showing that finished migration on its own card).
    const referencing = await tx
      .select({ id: storageMigrations.id, status: storageMigrations.status })
      .from(storageMigrations)
      .where(
        and(
          eq(storageMigrations.tenantId, tenantId),
          or(
            eq(storageMigrations.sourceTargetId, id),
            eq(storageMigrations.destinationTargetId, id),
          ),
        ),
      );
    if (referencing.some((migration) => UNFINISHED_MIGRATION_STATUSES.includes(migration.status))) {
      throw migrationBlocksDelete();
    }
    const finishedIds = referencing.map((migration) => migration.id);
    if (finishedIds.length > 0) {
      await tx.delete(storageMigrations).where(inArray(storageMigrations.id, finishedIds));
    }
    await tx
      .delete(storageTargets)
      .where(and(eq(storageTargets.tenantId, tenantId), eq(storageTargets.id, id)));
    if (fresh.secretRef) {
      await deleteSecret(tx, { id: fresh.secretRef, tenantId });
    }
    const location = locationOf(fresh);
    await audit(tx, {
      tenantId,
      actor: actor.email,
      actorUserId: actor.id,
      action: STORAGE_AUDIT_ACTIONS.deleted,
      target: id,
      targetType: "storage_target",
      ip: actor.ip,
      details: {
        name: fresh.name,
        kind: fresh.kind,
        role: fresh.role,
        location: location ? describeStorageLocation(location) : null,
      },
    });
  });
}

// --- Checks ---------------------------------------------------------------------

/** Probe an opened target and, when it works and speaks S3, detect Object Lock. */
async function runChecks(
  target: OpenedStorageTarget,
  tenantId: string,
  options: { requireExistingPath: boolean; now: () => Date },
): Promise<ProbeOutcomeDto> {
  const probe = await target.probe({
    keyPrefix: storageProbePrefix(tenantId),
    requireExistingPath: options.requireExistingPath,
    now: options.now,
  });
  const objectLock =
    target.location.kind === "local" || probe.ok
      ? await target.detectObjectLock(options.now)
      : null;
  return { probe, objectLock };
}

/** Test a stored target and record the outcome with it. */
export async function testTarget(
  db: Database,
  tenantId: string,
  id: string,
  actor: Actor,
  deps: StorageDeps = {},
): Promise<TestResultDto> {
  const now = deps.now ?? (() => new Date());
  const row = await withTenantTx(db, tenantId, (tx) => loadTarget(tx, tenantId, id));
  const location = locationOf(row);
  if (location) {
    await enforceEndpointPolicy(location, actor, deps);
  }
  let opened: OpenedStorageTarget;
  try {
    opened = await openStorageTarget(row, secretReaderFor(db, tenantId), { purpose: "probe" });
  } catch (error) {
    throw openProblem(error);
  }
  const outcome = await runChecks(opened, tenantId, { requireExistingPath: true, now });

  const records: TargetConfigRecords = {};
  if (outcome.objectLock && opened.location.kind === "s3") {
    records.objectLockDetection = outcome.objectLock;
    records.objectLock = outcome.objectLock.status === "enabled";
  }
  const updated = await withTenantTx(db, tenantId, async (tx) => {
    const [saved] = await tx
      .update(storageTargets)
      .set({
        status: outcome.probe.ok ? "ok" : "error",
        errorMessage: outcome.probe.ok ? null : (outcome.probe.error ?? outcome.probe.errorCode),
        checkedAt: new Date(outcome.probe.checkedAt),
        config: mergeProbeRecords(records, outcome.probe),
      })
      .where(and(eq(storageTargets.tenantId, tenantId), eq(storageTargets.id, id)))
      .returning();
    if (!saved) {
      throw notFound();
    }
    await audit(tx, {
      tenantId,
      actor: actor.email,
      actorUserId: actor.id,
      action: STORAGE_AUDIT_ACTIONS.tested,
      target: id,
      targetType: "storage_target",
      ip: actor.ip,
      details: probeAuditDetails(outcome),
    });
    return saved;
  });
  return { target: toTargetDto(updated, actor), ...outcome };
}

function probeAuditDetails(outcome: ProbeOutcomeDto): Record<string, unknown> {
  return {
    ok: outcome.probe.ok,
    failedStep: outcome.probe.failedStep,
    errorCode: outcome.probe.errorCode,
    durationMs: outcome.probe.durationMs,
    warnings: outcome.probe.warnings,
    objectLock: outcome.objectLock?.status ?? null,
    writeOnce: outcome.probe.writeOnce?.writeOnce ?? null,
  };
}

/** Probe settings from the form without storing anything. */
export async function probeSettings(
  db: Database,
  tenantId: string,
  input: ProbeStorageInput,
  actor: Actor,
  deps: StorageDeps = {},
): Promise<ProbeOutcomeDto> {
  const now = deps.now ?? (() => new Date());
  const location = validLocation(input.kind, input.config);
  if (!actor.isProviderAdmin && location.kind === "local") {
    throw ruleProblem("local_requires_provider_admin");
  }
  await enforceEndpointPolicy(location, actor, deps);

  let credentials: S3Credentials | undefined;
  if (input.kind === "s3") {
    credentials = input.credentials
      ? toCredentials(input.credentials)
      : await storedCredentials(db, tenantId, input.targetId, location);
  }
  const outcome = await runChecks(
    openStorageLocation(location, { credentials, purpose: "probe" }),
    tenantId,
    {
      requireExistingPath: true,
      now,
    },
  );
  await audit(db, {
    tenantId,
    actor: actor.email,
    actorUserId: actor.id,
    action: STORAGE_AUDIT_ACTIONS.probed,
    target: describeStorageLocation(location),
    targetType: "storage_location",
    ip: actor.ip,
    details: probeAuditDetails(outcome),
  });
  return outcome;
}

/** The stored credentials of an S3 target, for testing edited settings without re-entering the secret. */
async function storedCredentials(
  db: Database,
  tenantId: string,
  targetId: string | undefined,
  location: StorageLocation,
): Promise<S3Credentials> {
  const row = targetId
    ? await withTenantTx(db, tenantId, (tx) => loadTarget(tx, tenantId, targetId))
    : null;
  if (row?.kind !== "s3" || !row.secretRef) {
    throw credentialsRequired();
  }
  if (credentialsBoundElsewhere(locationOf(row), location)) {
    throw credentialsRequired();
  }
  const raw = await readSecret(db, { id: row.secretRef, tenantId });
  try {
    if (raw === null) {
      throw new StorageTargetError("credentials_missing", `secret of target ${row.id} is missing`);
    }
    return parseS3CredentialsSecret(raw);
  } catch (error) {
    throw openProblem(error);
  }
}

/** Test the installation default the tenant uses; nothing is stored (it has no row). */
export async function testInstallationDefault(
  db: Database,
  tenantId: string,
  actor: Actor,
  deps: StorageDeps = {},
): Promise<ProbeOutcomeDto & { installationDefault: InstallationDefaultDto }> {
  const now = deps.now ?? (() => new Date());
  const defaults = await readInstallationDefault(deps);
  if (!defaults) {
    throw defaultUnavailable();
  }
  const inUse = await withTenantTx(db, tenantId, async (tx) =>
    (await loadTargets(tx, tenantId)).every((row) => row.role !== "primary"),
  );
  const opened = openInstallationDefault(defaults, "probe");
  // The default directory is created on the first write, so it need not exist yet.
  const outcome = await runChecks(opened.primary, tenantId, { requireExistingPath: false, now });
  await recordDefaultWriteOnce(defaults.primary, outcome.probe.writeOnce);
  await audit(db, {
    tenantId,
    actor: actor.email,
    actorUserId: actor.id,
    action: STORAGE_AUDIT_ACTIONS.defaultTested,
    target: "installation_default",
    targetType: "storage_location",
    ip: actor.ip,
    details: probeAuditDetails(outcome),
  });
  return {
    ...outcome,
    installationDefault: {
      ...toInstallationDefaultDto(defaults, inUse, actor),
      writeOnce: await defaultWriteOnceFinding(),
    },
  };
}

// --- Copies: completeness and promotion ------------------------------------------

async function packRows(
  tx: DbExecutor,
  tenantId: string,
): Promise<{ path: string; size: number }[]> {
  return tx
    .select({ path: packs.path, size: packs.size })
    .from(packs)
    .where(eq(packs.tenantId, tenantId));
}

/** The tenant's current primary: its primary row, else the installation default. */
async function openEffectivePrimary(
  db: Database,
  tenantId: string,
  rows: readonly StorageTarget[],
  deps: StorageDeps,
): Promise<OpenedStorageTarget> {
  const primaryRow = rows.find((row) => row.role === "primary");
  if (primaryRow) {
    return openStorageTarget(primaryRow, secretReaderFor(db, tenantId)).catch((error: unknown) => {
      throw openProblem(error);
    });
  }
  const defaults = await readInstallationDefault(deps);
  if (!defaults) {
    throw defaultUnavailable();
  }
  return openInstallationDefault(defaults).primary;
}

/** Every copy target's backend, opened for reading. */
async function openCopyBackends(
  db: Database,
  tenantId: string,
  rows: readonly StorageTarget[],
): Promise<StorageBackend[]> {
  const copies = rows.filter((row) => row.role === "copy");
  return Promise.all(
    copies.map((row) =>
      openStorageTarget(row, secretReaderFor(db, tenantId)).then(
        (opened) => opened.backend,
        (error: unknown) => {
          throw openProblem(error);
        },
      ),
    ),
  );
}

/** Compare a copy against the tenant's primary by listing both (no reads). */
async function completenessOf(
  db: Database,
  tenantId: string,
  rows: readonly StorageTarget[],
  target: StorageTarget,
  deps: StorageDeps,
): Promise<CopyCompleteness> {
  const primary = await openEffectivePrimary(db, tenantId, rows, deps);
  const copy = await openStorageTarget(target, secretReaderFor(db, tenantId)).catch(
    (error: unknown) => {
      throw openProblem(error);
    },
  );
  const knownPacks = await withTenantTx(db, tenantId, (tx) => packRows(tx, tenantId));
  try {
    return await checkCopyCompleteness({
      tenantId,
      source: primary.backend,
      target: copy.backend,
      packs: knownPacks,
      archiveRetention: archiveRecordRetention(db, tenantId),
      now: deps.now,
    });
  } catch (error) {
    throw new ProblemError(502, "Storage not reachable", {
      type: `${PROBLEM_PREFIX}unreachable`,
      detail: "Listing the primary or the copy failed. Test both targets.",
      extensions: { code: classifyStorageError(error), error: describeStorageError(error) },
    });
  }
}

/** Does the copy hold everything the primary holds? (listing only) */
export async function checkCompleteness(
  db: Database,
  tenantId: string,
  id: string,
  actor: Pick<Actor, "isProviderAdmin">,
  deps: StorageDeps = {},
): Promise<CompletenessDto> {
  const rows = await withTenantTx(db, tenantId, (tx) => loadTargets(tx, tenantId));
  const target = rows.find((row) => row.id === id);
  if (!target) {
    throw notFound();
  }
  if (target.role === "primary") {
    throw ruleProblem("already_primary");
  }
  const completeness = await completenessOf(db, tenantId, rows, target, deps);
  return { target: toTargetDto(target, actor), completeness };
}

/** A promotion's blocker as the problem the promotion refuses with. */
function blockerProblem(
  blocker: PromotionBlocker,
  completeness: CopyCompleteness | null,
  repositories: readonly RepositoryReadiness[],
): ProblemError {
  switch (blocker.code) {
    case "local_requires_provider_admin":
    case "already_primary":
    case "not_a_copy":
    case "migration_in_progress":
    case "not_verified":
      return ruleProblem(blocker.code);
    case "active_endpoints":
      return activeEndpoints();
    case "switch_blocked_by_runs":
      return switchBlockedByRuns();
    case "switch_blocked_by_repair":
      return switchBlockedByRepair();
    case "storage_jobs_running":
      return storageJobsRunning(blocker.queues ?? []);
    case "copy_pass_running":
      return copyPassRunning();
    case "repository_copies_incomplete":
      return repositoryCopiesIncomplete(
        repositories
          .filter((entry) => !copyComplete(entry.readiness))
          .map((entry) => ({
            prefix: entry.repository.prefix,
            name: entry.repository.name,
            reason: entry.readiness,
          })),
      );
    case "copy_incomplete":
      return completeness
        ? copyIncomplete(completeness)
        : new ProblemError(409, "Copy incomplete", {
            type: `${PROBLEM_PREFIX}copy-incomplete`,
            extensions: { code: "copy_incomplete" },
          });
    case "unreachable":
      return new ProblemError(502, "Storage not reachable", {
        type: `${PROBLEM_PREFIX}unreachable`,
        detail: "Listing the primary or the copy failed. Test both targets.",
      });
  }
}

/** The newest storage check (scrub) of the tenant: the file-level part of a catch-up. */
export interface PromotionScrubDto {
  jobId: string;
  status: Job["status"];
  createdAt: string;
  finishedAt: string | null;
}

/**
 * Whether a copy can be made the primary now and, if not, every reason why (docs/STORAGE.md,
 * "Promoting a copy"). The server decides; the dialog shows it before the click.
 */
export interface PromotionReadinessDto {
  targetId: string;
  /** No blocker, and the file-level comparison ran and found the copy complete. */
  ready: boolean;
  blockers: PromotionBlocker[];
  /** The file-level comparison (packs, manifests, keys, archive records), when it was run. */
  completeness: CopyCompleteness | null;
  /**
   * What becomes of the current primary: it stays a `copy` (no restic repositories), or retires
   * read-only (`previous`) like after a "move"; `installation_default` is retired the same way.
   */
  currentPrimaryBecomes: "copy" | "previous";
  repositories: {
    total: number;
    current: number;
    /** The repositories whose copy is not current (at most 50). */
    items: PromotionRepositoryDto[];
    itemsOmitted: number;
  };
  catchUp: {
    /** A storage check is queued or running, or a requested copy has not run yet. */
    running: boolean;
    /** Repositories whose copy was asked for and has not run yet. */
    waiting: number;
    scrub: PromotionScrubDto | null;
  };
  /** "Catch up now" is offered: the target is a copy and something is not complete. */
  canCatchUp: boolean;
}

interface PromotionState {
  readonly rows: StorageTarget[];
  readonly target: StorageTarget;
  readonly facts: Omit<PromotionFacts, "files">;
  readonly repositories: RepositoryReadiness[];
  readonly scrub: PromotionScrubDto | null;
}

/** Queues of the tenant's queued or running jobs that write to storage. */
async function activeWriteJobQueues(tx: DbExecutor, tenantId: string): Promise<string[]> {
  const rows = await tx
    .selectDistinct({ queue: jobsTable.queue })
    .from(jobsTable)
    .where(
      and(
        eq(jobsTable.tenantId, tenantId),
        inArray(jobsTable.queue, STORAGE_WRITING_QUEUES),
        inArray(jobsTable.status, LIVE_JOB_STATUSES),
      ),
    );
  return rows.map((row) => row.queue).sort();
}

async function newestScrub(tx: DbExecutor, tenantId: string): Promise<PromotionScrubDto | null> {
  const [row] = await tx
    .select({
      id: jobsTable.id,
      status: jobsTable.status,
      createdAt: jobsTable.createdAt,
      finishedAt: jobsTable.completedAt,
    })
    .from(jobsTable)
    .where(and(eq(jobsTable.tenantId, tenantId), eq(jobsTable.queue, "scrub")))
    .orderBy(desc(jobsTable.createdAt))
    .limit(1);
  return row
    ? {
        jobId: row.id,
        status: row.status,
        createdAt: row.createdAt.toISOString(),
        finishedAt: row.finishedAt?.toISOString() ?? null,
      }
    : null;
}

/** Everything a promotion of `id` depends on that the database knows (no storage access). */
async function promotionState(
  db: Database,
  tenantId: string,
  id: string,
  actor: Pick<Actor, "isProviderAdmin">,
): Promise<PromotionState> {
  const state = await withTenantTx(db, tenantId, async (tx) => {
    const rows = await loadTargets(tx, tenantId);
    const target = rows.find((row) => row.id === id);
    if (!target) {
      throw notFound();
    }
    // One statement after the other: they share the transaction's connection.
    const migrations = await loadMigrations(tx, tenantId);
    const active = await hasActiveEndpoints(tx, tenantId);
    const running = await hasRunningRepositoryRun(tx, tenantId);
    const repair = await repositoryRepairActive(tx, tenantId);
    const queues = await activeWriteJobQueues(tx, tenantId);
    const owners = await promotionRepositories(tx, tenantId);
    const copyRows = await copyRowsOn(tx, tenantId, id);
    const newest = await newestRecordedBackups(tx, tenantId);
    const scrub = await newestScrub(tx, tenantId);
    return {
      rows,
      target,
      migrationInProgress: activeMigrationOf(migrations) !== null,
      active,
      running,
      repair,
      queues,
      repositories: repositoryReadinessOf(owners, copyRows, newest),
      scrub,
    };
  });
  const copyPass =
    state.repositories.length > 0 &&
    (await repositoryLockHeld(db.$client, repositoryCopiesLockKey(tenantId)));
  return {
    rows: state.rows,
    target: state.target,
    repositories: state.repositories,
    scrub: state.scrub,
    facts: {
      isProviderAdmin: actor.isProviderAdmin,
      target: state.target,
      migrationInProgress: state.migrationInProgress,
      activeEndpoints: state.active,
      runningRepositoryRun: state.running,
      repairActive: state.repair,
      writeJobQueues: state.queues,
      copyPassRunning: copyPass,
      repositories: state.repositories.map((entry) => entry.facts),
    },
  };
}

function readinessDto(
  state: PromotionState,
  files: PromotionFacts["files"],
  completeness: CopyCompleteness | null,
): PromotionReadinessDto {
  const blockers = decidePromotion({ ...state.facts, files });
  const notCurrent = state.repositories.filter((entry) => !copyComplete(entry.readiness));
  const waiting = state.repositories.filter((entry) => entry.readiness === "requested").length;
  const scrubLive = state.scrub !== null && LIVE_JOB_STATUSES.includes(state.scrub.status);
  const terminal = blockers.some((blocker) =>
    ["local_requires_provider_admin", "already_primary", "not_a_copy"].includes(blocker.code),
  );
  return {
    targetId: state.target.id,
    ready: blockers.length === 0 && files !== null,
    blockers,
    completeness,
    currentPrimaryBecomes: state.repositories.length > 0 ? "previous" : "copy",
    repositories: {
      total: state.repositories.length,
      current: state.repositories.length - notCurrent.length,
      items: notCurrent.slice(0, 50).map(toPromotionRepositoryDto),
      itemsOmitted: Math.max(0, notCurrent.length - 50),
    },
    catchUp: { running: scrubLive || waiting > 0, waiting, scrub: state.scrub },
    canCatchUp:
      !terminal &&
      !state.facts.migrationInProgress &&
      (notCurrent.length > 0 ||
        files === "unreachable" ||
        (files !== null && !files.complete) ||
        files === null),
  };
}

/** The file-level comparison for a readiness: an unreachable storage is a blocker, not an error. */
async function filesOf(
  db: Database,
  tenantId: string,
  state: PromotionState,
  deps: StorageDeps,
): Promise<{ files: PromotionFacts["files"]; completeness: CopyCompleteness | null }> {
  try {
    const completeness = await completenessOf(db, tenantId, state.rows, state.target, deps);
    return { files: { complete: completeness.complete }, completeness };
  } catch (error) {
    if (error instanceof ProblemError && error.status === 502) {
      return { files: "unreachable", completeness: null };
    }
    throw error;
  }
}

/**
 * GET /targets/:id/promotion: may this copy become the primary, and if not, why (every reason,
 * with what the dialog offers against each). `files` also compares the listings of the primary
 * and the copy (packs, manifests, keys, archive records); without it the answer reads the
 * database only, cheap enough to poll while a catch-up runs.
 */
export async function promotionReadiness(
  db: Database,
  tenantId: string,
  id: string,
  actor: Pick<Actor, "isProviderAdmin">,
  options: { files: boolean },
  deps: StorageDeps = {},
): Promise<PromotionReadinessDto> {
  const state = await promotionState(db, tenantId, id, actor);
  const terminal = decidePromotion({ ...state.facts, files: null }).some((blocker) =>
    ["local_requires_provider_admin", "already_primary", "not_a_copy"].includes(blocker.code),
  );
  if (!options.files || terminal) {
    return readinessDto(state, null, null);
  }
  const { files, completeness } = await filesOf(db, tenantId, state, deps);
  return readinessDto(state, files, completeness);
}

/**
 * "Catch up now" (POST /targets/:id/catch-up): bring this copy target up to the primary at once
 * instead of waiting for the weekly storage check and the next copy pass. Queues a storage check
 * (scrub, `sample`: it mirrors every pack, manifest, key and archive record the copy lacks) and
 * asks the worker for the copy of every restic repository whose copy on this target is not
 * current. Nothing is promoted: the dialog follows the progress, and the administrator promotes
 * once everything is complete. Refused for what refuses a promotion outright (not a copy, a
 * local target for a tenant administrator) and while a storage migration runs (it pauses the
 * copies).
 */
export async function startCatchUp(
  db: Database,
  tenantId: string,
  id: string,
  actor: Actor,
  deps: StorageDeps = {},
): Promise<PromotionReadinessDto> {
  const before = await promotionState(db, tenantId, id, actor);
  const [terminal] = decidePromotion({ ...before.facts, files: null }).filter((blocker) =>
    ["local_requires_provider_admin", "already_primary", "not_a_copy"].includes(blocker.code),
  );
  if (terminal) {
    throw ruleProblem(terminal.code as StorageRuleViolation);
  }
  if (before.facts.migrationInProgress) {
    throw ruleProblem("migration_in_progress");
  }
  const behind = before.repositories
    .filter((entry) => !copyComplete(entry.readiness) && entry.readiness !== "not_created")
    .map((entry) => entry.repository.prefix);
  await withTenantTx(db, tenantId, async (tx) => {
    const payload: ScrubJobPayload = { jobId: randomUUID(), tenantId, mode: "sample" };
    const pgBossJobId = await sendJob(tx, "scrub", payload, db);
    let scrubJobId: string | null = null;
    if (pgBossJobId !== null) {
      await tx.insert(jobsTable).values({
        id: payload.jobId,
        tenantId,
        queue: "scrub",
        status: "queued",
        payload: payload as unknown as Record<string, unknown>,
        pgBossJobId,
      });
      scrubJobId = payload.jobId;
    }
    // Already queued or running (one per tenant): that check mirrors the copies as well.
    const requested = await requestCopies(tx, tenantId, id, behind);
    await audit(tx, {
      tenantId,
      actor: actor.email,
      actorUserId: actor.id,
      action: STORAGE_AUDIT_ACTIONS.catchUpStarted,
      target: id,
      targetType: "storage_target",
      ip: actor.ip,
      details: {
        scrubJobId: scrubJobId ?? before.scrub?.jobId ?? null,
        scrubAlreadyQueued: scrubJobId === null,
        repositories: behind.length,
        requested,
      },
    });
  });
  return promotionReadiness(db, tenantId, id, actor, { files: false }, deps);
}

/** The listings of a repository a promotion reads: its copy, and for a machine the primary's. */
interface PromotionListing {
  readonly copy: CopiedSnapshot[];
  /**
   * The primary's snapshots (machines only: what the server still refers to and it holds), or
   * `unreadable` when the primary's repository could not be listed (damaged or gone).
   */
  readonly primary: PrimaryListing;
}

/**
 * Read every repository copy on the target (and a machine's repository on the primary) before a
 * promotion: `restic snapshots`, read-only. A repository with nothing to copy (`empty`) is not
 * read.
 */
async function promotionListings(
  db: Database,
  tenantId: string,
  rows: readonly StorageTarget[],
  target: StorageTarget,
  repositories: readonly RepositoryReadiness[],
  deps: StorageDeps,
): Promise<Map<string, PromotionListing>> {
  const opened = await openStorageTarget(target, secretReaderFor(db, tenantId)).catch(
    (error: unknown) => {
      throw openProblem(error);
    },
  );
  const toRead = repositories.filter((entry) => entry.readiness !== "empty");
  const primary = toRead.some((entry) => entry.repository.kind === "machine")
    ? await openEffectivePrimary(db, tenantId, rows, deps).then(
        (opened) => opened.backend,
        () => null,
      )
    : null;
  const lister = deps.listCopySnapshots ?? listCopySnapshots;
  const out = new Map<string, PromotionListing>();
  const queue = [...toRead];
  const failures: { prefix: string; name: string | null; reason: string }[] = [];
  const worker = async () => {
    for (let entry = queue.shift(); entry; entry = queue.shift()) {
      const { repository } = entry;
      const password = repository.secretId
        ? await readSecret(db, { id: repository.secretId, tenantId })
        : null;
      if (!password) {
        failures.push({ prefix: repository.prefix, name: repository.name, reason: "no_password" });
        continue;
      }
      let copy: CopiedSnapshot[];
      try {
        copy = await lister({ backend: opened.backend, role: "copy", repository, password });
      } catch {
        // restic's own message can name storage paths; the copy pass records the reason.
        failures.push({ prefix: repository.prefix, name: repository.name, reason: "unreadable" });
        continue;
      }
      let onPrimary: PrimaryListing = null;
      if (repository.kind === "machine") {
        // A machine's repository damaged or gone on the primary must not lock out the copy that
        // may hold the only good data: the database stands in (`requiredSnapshotIds`).
        onPrimary = primary
          ? await lister({ backend: primary, role: "primary", repository, password }).catch(
              () => "unreadable" as const,
            )
          : "unreadable";
      }
      out.set(repository.prefix, { copy, primary: onPrimary });
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, toRead.length) }, worker));
  if (failures.length > 0) {
    throw repositoryCopiesIncomplete(failures);
  }
  return out;
}

/**
 * Make a copy the primary (docs/STORAGE.md, "Promoting a copy"). Refused for every reason
 * {@link decidePromotion} names, and unless the copy holds every pack, manifest, key and archive
 * record the primary holds (`completenessOf`).
 *
 * Without restic repositories the current primary becomes a copy in the same transaction, so
 * writes keep reaching it; when it is the installation default, a placeholder row keeps it
 * attached read-only (`previous`).
 *
 * With restic repositories (containers, machines, file shares) every repository must be current
 * on the copy target (its `restic copy`, "restic repositories on copies"). A repository copy
 * holds each restore point under an id of its own, so under the tenant's copy lock (no copy pass
 * beside it) the promotion lists every repository copy, and in the switching transaction checks
 * that each restore point the server keeps is there and rewrites the recorded ids to the copy's
 * (`remapRecordedSnapshots`). The current primary then retires read-only (`previous`), as at the
 * switch of a "move": its repositories are no repository copies and cannot receive any. Like
 * "keep", this is refused while a job that writes to storage is queued or running.
 */
export async function promoteTarget(
  db: Database,
  tenantId: string,
  id: string,
  actor: Actor,
  deps: StorageDeps = {},
): Promise<PromoteResultDto> {
  const state = await promotionState(db, tenantId, id, actor);
  const [first] = decidePromotion({ ...state.facts, files: null });
  if (first) {
    throw blockerProblem(first, null, state.repositories);
  }
  const completeness = await completenessOf(db, tenantId, state.rows, state.target, deps);
  if (!completeness.complete) {
    throw copyIncomplete(completeness);
  }
  const withRepositories = state.repositories.length > 0;
  let release: (() => Promise<void>) | null = null;
  if (withRepositories) {
    try {
      release = await acquireEndpointRepositoryLock(db.$client, repositoryCopiesLockKey(tenantId), {
        mode: "exclusive",
        waitMs: 0,
      });
    } catch (error) {
      if (error instanceof EndpointRepositoryBusyError) {
        throw copyPassRunning();
      }
      throw error;
    }
  }
  try {
    const copied = withRepositories
      ? await promotionListings(db, tenantId, state.rows, state.target, state.repositories, deps)
      : new Map<string, PromotionListing>();
    const { promoted, previousPrimaryId, rewritten, primaryUnreadable } = await withTenantTx(
      db,
      tenantId,
      async (tx) => {
        // The lock credential issue takes: no run gets a credential for the old primary after this.
        await lockTenantStorage(tx, tenantId);
        const fresh = await loadTarget(tx, tenantId, id);
        // Re-checked inside this transaction, under the lock: a migration, a run, a repair, a
        // machine or a job could have started since the check above.
        const migrations = await loadMigrations(tx, tenantId);
        const active = await hasActiveEndpoints(tx, tenantId);
        const running = await hasRunningRepositoryRun(tx, tenantId);
        const repair = await repositoryRepairActive(tx, tenantId);
        const queues = await activeWriteJobQueues(tx, tenantId);
        const repositories = repositoryReadinessOf(
          await promotionRepositories(tx, tenantId),
          await copyRowsOn(tx, tenantId, id),
          await newestRecordedBackups(tx, tenantId),
        );
        const [blocker] = decidePromotion({
          ...state.facts,
          target: fresh,
          migrationInProgress: activeMigrationOf(migrations) !== null,
          activeEndpoints: active,
          runningRepositoryRun: running,
          repairActive: repair,
          writeJobQueues: queues,
          copyPassRunning: false,
          repositories: repositories.map((entry) => entry.facts),
          files: { complete: true },
        });
        if (blocker) {
          throw blockerProblem(blocker, completeness, repositories);
        }
        if (repositories.length > 0 !== withRepositories) {
          // A first repository appeared (or the last one went) since the check: start over.
          throw repositoryCopiesIncomplete(
            repositories.map((entry) => ({
              prefix: entry.repository.prefix,
              name: entry.repository.name,
              reason: entry.readiness,
            })),
          );
        }
        let rewritten = 0;
        const missing: { prefix: string; name: string | null; reason: string }[] = [];
        const primaryUnreadable = [...copied]
          .filter(([, listing]) => listing.primary === "unreadable")
          .map(([prefix]) => prefix)
          .sort();
        for (const entry of repositories) {
          if (entry.readiness === "empty") {
            continue;
          }
          const listing = copied.get(entry.repository.prefix);
          const remap = listing
            ? await remapRecordedSnapshots(
                tx,
                tenantId,
                entry.repository,
                listing.copy,
                listing.primary,
              )
            : null;
          if (!remap || remap.missing.length > 0) {
            missing.push({
              prefix: entry.repository.prefix,
              name: entry.repository.name,
              reason: "behind",
            });
            continue;
          }
          rewritten += remap.rewritten;
        }
        if (missing.length > 0) {
          // Nothing of the rewrite above is kept: the transaction rolls back with this.
          throw repositoryCopiesIncomplete(missing);
        }
        const demoted = await tx
          .update(storageTargets)
          .set({ role: withRepositories ? "previous" : "copy" })
          .where(and(eq(storageTargets.tenantId, tenantId), eq(storageTargets.role, "primary")))
          .returning({ id: storageTargets.id });
        // The installation default has no row to demote: without one standing for it, it dropped
        // out of every list of the tenant's targets (0.4.1), and whatever only it held became
        // unreadable. It stays attached read-only, as after "keep" or a "move".
        const retiredDefault =
          demoted.length === 0 ? await insertRetiredInstallationDefault(tx, tenantId) : null;
        const [promoted] = await tx
          .update(storageTargets)
          .set({ role: "primary" })
          .where(and(eq(storageTargets.tenantId, tenantId), eq(storageTargets.id, id)))
          .returning();
        if (!promoted) {
          throw notFound();
        }
        const previousPrimaryId = demoted[0]?.id ?? null;
        await audit(tx, {
          tenantId,
          actor: actor.email,
          actorUserId: actor.id,
          action: STORAGE_AUDIT_ACTIONS.promoted,
          target: id,
          targetType: "storage_target",
          ip: actor.ip,
          details: {
            previousPrimary: previousPrimaryId ?? "installation_default",
            previousPrimaryRole: withRepositories || !previousPrimaryId ? "previous" : "copy",
            ...(retiredDefault ? { retiredInstallationDefault: retiredDefault } : {}),
            packs: completeness.packs.expected,
            manifests: completeness.manifests.expected,
            keys: completeness.keys.expected,
            repositories: repositories.length,
            restorePointIdsRewritten: rewritten,
            ...(primaryUnreadable.length > 0 ? { primaryUnreadable } : {}),
          },
        });
        return { promoted, previousPrimaryId, rewritten, primaryUnreadable };
      },
    );
    return {
      target: toTargetDto(promoted, actor),
      previousPrimaryId,
      previousPrimaryRole: withRepositories || !previousPrimaryId ? "previous" : "copy",
      completeness,
      repositories: state.repositories.length,
      restorePointIdsRewritten: rewritten,
      primaryUnreadable,
    };
  } finally {
    await release?.();
  }
}

// --- Usage ----------------------------------------------------------------------

function toNumber(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Logical vs physical bytes and the growth of the chunk store, plus the restic repositories
 * in the stored bytes (see usage.ts).
 */
export async function storageUsage(
  db: Database,
  tenantId: string,
  deps: StorageDeps = {},
): Promise<UsageDto> {
  const now = (deps.now ?? (() => new Date()))();
  const from = windowStart(now, SERIES_DAYS + 1);
  const day = sql<string>`to_char(${packs.createdAt} at time zone 'UTC', 'YYYY-MM-DD')`;

  return withTenantTx(db, tenantId, async (tx) => {
    const [packTotals] = await tx
      .select({ count: count(), bytes: sql<string>`coalesce(sum(${packs.size}), 0)::text` })
      .from(packs)
      .where(eq(packs.tenantId, tenantId));
    const dailyRows = await tx
      .select({ day, bytes: sql<string>`sum(${packs.size})::text` })
      .from(packs)
      .where(and(eq(packs.tenantId, tenantId), gte(packs.createdAt, from)))
      .groupBy(day);
    const retained = await tx.execute(sql`
      select count(*)::int as snapshot_count, coalesce(sum(${snapshots.byteSize}), 0)::text as bytes
      from ${snapshots}
      where ${snapshots.tenantId} = ${tenantId}
        and ${snapshots.status} = 'active'
        and ${snapshots.completedAt} is not null`);
    const latest = await tx.execute(sql`
      select count(*)::int as object_count, coalesce(sum(latest.byte_size), 0)::text as bytes
      from (
        select distinct on (${snapshots.protectedObjectId}) ${snapshots.byteSize} as byte_size
        from ${snapshots}
        where ${snapshots.tenantId} = ${tenantId}
          and ${snapshots.status} = 'active'
          and ${snapshots.completedAt} is not null
          and ${snapshotNotImported()}
        order by ${snapshots.protectedObjectId}, ${snapshots.sequence} desc
      ) as latest`);

    const repositories = await loadRepositoryBytes(tx, tenantId);

    const retainedRow = (retained.rows[0] ?? {}) as Record<string, unknown>;
    const latestRow = (latest.rows[0] ?? {}) as Record<string, unknown>;
    const daily: DailyBytes[] = dailyRows.map((row) => ({
      day: row.day,
      bytes: toNumber(row.bytes),
    }));
    return buildUsage(
      {
        logicalBytes: toNumber(latestRow.bytes),
        retainedLogicalBytes: toNumber(retainedRow.bytes),
        physicalBytes: toNumber(packTotals?.bytes),
        packCount: toNumber(packTotals?.count),
        snapshotCount: toNumber(retainedRow.snapshot_count),
        protectedObjectCount: toNumber(latestRow.object_count),
      },
      daily,
      now,
      repositories,
    );
  });
}
