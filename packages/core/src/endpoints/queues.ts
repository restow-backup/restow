/**
 * The pg-boss queues of the endpoint jobs (docs/AGENT.md). They are their own
 * queues next to the tenant queues of `job_queue`, like the audit anchor and
 * the webhook dispatcher: they do not run on protected objects, so they need
 * no `jobs` row. apps/scheduler mirrors the names (it has no dependency on
 * this package); keep both in step.
 */
export const ENDPOINT_QUEUES = {
  /** `restic forget --prune` with the endpoint's retention. */
  retention: "endpoint-retention",
  /** `restic check --read-data-subset`. */
  check: "endpoint-check",
  /** The restore test: read the stored samples back and compare their hashes. */
  verify: "endpoint-verify",
  /** Silent endpoints, failed runs and tasks nobody picked up: raises the alerts. */
  monitor: "endpoint-monitor",
  /** A removed machine whose backups are due for deletion (@restow/db EndpointRemoval). */
  removal: "endpoint-removal",
  /** Bare metal stage 1 (docs/BAREMETAL.md 12.1): layout and boot chain of a whole machine snapshot. */
  baremetalCheck: "endpoint-baremetal-check",
  /**
   * The recovery ISO of the installation's release (docs/BAREMETAL.md 26.13): one job for the
   * whole installation, no payload. Finds rebuilds, downloads and verifies the newest ISO.
   */
  recoveryIso: "endpoint-recovery-iso",
  /**
   * The storage node's installer ISO (docs/STORAGE-NODE.md 9.1): one pass when an administrator
   * asks for the copy on this instance, no payload and no schedule.
   */
  nodeInstaller: "endpoint-node-installer",
  /**
   * The reading emergency drills (docs/STORAGE-NODE.md 13): "server lost" and "copy instead of
   * the primary", one job for the installation, no payload. Hourly, and at once when an
   * administrator asks for a drill; the job runs what is due (apps/worker storage-drills.ts).
   */
  storageDrill: "endpoint-storage-drill",
} as const;

export type EndpointQueue = (typeof ENDPOINT_QUEUES)[keyof typeof ENDPOINT_QUEUES];

/** How pg-boss runs an endpoint queue; the worker and the scheduler create the queues from this. */
export interface EndpointQueueSettings {
  readonly name: EndpointQueue;
  readonly policy: "stately";
  readonly retryLimit: number;
  readonly retryDelay: number;
  readonly retryBackoff: boolean;
  readonly expireInHours: number;
  readonly retentionDays: number;
}

export const ENDPOINT_QUEUE_SETTINGS: Readonly<Record<EndpointQueue, EndpointQueueSettings>> = {
  [ENDPOINT_QUEUES.retention]: {
    name: ENDPOINT_QUEUES.retention,
    policy: "stately",
    retryLimit: 3,
    retryDelay: 300,
    retryBackoff: true,
    expireInHours: 12,
    retentionDays: 14,
  },
  [ENDPOINT_QUEUES.check]: {
    name: ENDPOINT_QUEUES.check,
    policy: "stately",
    retryLimit: 3,
    retryDelay: 300,
    retryBackoff: true,
    expireInHours: 12,
    retentionDays: 14,
  },
  [ENDPOINT_QUEUES.verify]: {
    name: ENDPOINT_QUEUES.verify,
    policy: "stately",
    retryLimit: 3,
    retryDelay: 120,
    retryBackoff: true,
    expireInHours: 4,
    retentionDays: 14,
  },
  [ENDPOINT_QUEUES.monitor]: {
    name: ENDPOINT_QUEUES.monitor,
    policy: "stately",
    retryLimit: 1,
    retryDelay: 60,
    retryBackoff: false,
    expireInHours: 1,
    retentionDays: 3,
  },
  [ENDPOINT_QUEUES.removal]: {
    name: ENDPOINT_QUEUES.removal,
    policy: "stately",
    retryLimit: 3,
    retryDelay: 300,
    retryBackoff: true,
    expireInHours: 12,
    retentionDays: 14,
  },
  [ENDPOINT_QUEUES.baremetalCheck]: {
    name: ENDPOINT_QUEUES.baremetalCheck,
    policy: "stately",
    retryLimit: 3,
    retryDelay: 300,
    retryBackoff: true,
    expireInHours: 6,
    retentionDays: 14,
  },
  // A slow line needs hours for 900 MiB; a cut-off transfer continues in the retry. A pass ends
  // itself half an hour before the expiry (RECOVERY_ISO_PASS_TIME_LIMIT_MS), so an expired job's
  // handler is never still writing when its retry starts, and holds a lock on the store.
  [ENDPOINT_QUEUES.recoveryIso]: {
    name: ENDPOINT_QUEUES.recoveryIso,
    policy: "stately",
    retryLimit: 3,
    retryDelay: 600,
    retryBackoff: true,
    expireInHours: 8,
    retentionDays: 7,
  },
  // The same download as the recovery ISO's, asked for by an administrator.
  [ENDPOINT_QUEUES.nodeInstaller]: {
    name: ENDPOINT_QUEUES.nodeInstaller,
    policy: "stately",
    retryLimit: 3,
    retryDelay: 600,
    retryBackoff: true,
    expireInHours: 8,
    retentionDays: 7,
  },
  [ENDPOINT_QUEUES.storageDrill]: {
    name: ENDPOINT_QUEUES.storageDrill,
    policy: "stately",
    // A drill that could not be made is recorded and announced; the next hour tries again.
    retryLimit: 0,
    retryDelay: 600,
    retryBackoff: false,
    expireInHours: 8,
    retentionDays: 7,
  },
};

export interface EndpointJobPayload {
  tenantId: string;
  endpointId: string;
  /** For `endpoint-check`: the share of the pack files to read, in percent. */
  subsetPercent?: number;
  /**
   * For `endpoint-verify`: test again although this snapshot was tested before; for
   * `endpoint-baremetal-check`: check again although this snapshot has a report.
   */
  force?: boolean;
  /** For `endpoint-baremetal-check`: the run that recorded the layout (else the newest such run). */
  runId?: string;
}

/** pg-boss singleton key: one queued and one active job per endpoint and kind. */
export function endpointSingletonKey(queue: EndpointQueue, endpointId: string): string {
  return `${queue}:${endpointId}`;
}

/** How often each job is due. */
export const ENDPOINT_JOB_INTERVALS_MS = {
  retention: 24 * 60 * 60 * 1000,
  check: 7 * 24 * 60 * 60 * 1000,
  monitor: 5 * 60 * 1000,
  /** A pass of the recovery ISO download: new rebuilds, a failed download again. */
  recoveryIso: 6 * 60 * 60 * 1000,
  /** A pass of the reading emergency drills: those that are due run. */
  storageDrill: 60 * 60 * 1000,
} as const;

/** Default share of the repository the weekly check reads back. */
export const DEFAULT_CHECK_SUBSET_PERCENT = 5;
