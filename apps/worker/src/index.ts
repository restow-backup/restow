import { pathToFileURL } from "node:url";
/**
 * @restow/worker — the pg-boss worker process (Docker CMD role: worker).
 *
 * Boots the shared runtime (Postgres, storage targets, key provider), creates
 * every Restow queue with its policy, registers the handlers listed in
 * ./handlers/index.ts and runs them through the framework. Next to the queue
 * workers it runs the webhook dispatcher (signed deliveries with retries) and
 * the nightly audit anchor. Shutdown is graceful: running jobs get an abort
 * signal, checkpoint, and are retried by pg-boss on another worker; nothing is
 * lost and nothing is loaded twice.
 *
 * Two database pools (packages/db/src/roles.ts): every job runs on the
 * application pool (DATABASE_URL), inside transactions pinned to its tenant, so
 * Row Level Security holds; the installation pool (DATABASE_PROVIDER_URL)
 * serves pg-boss and the scans that span tenants (webhook deliveries, the
 * audit anchor). The process refuses to start when the application pool could
 * bypass Row Level Security.
 *
 * Environment (see .env.example):
 *   DATABASE_URL                 required, the application role (subject to RLS)
 *   DATABASE_PROVIDER_URL        required, the installation role (BYPASSRLS)
 *   RESTOW_MASTER_KEY            required, base64 32-byte KEK (EnvKeyProvider)
 *   STORAGE_TARGET               local | s3 (default local); the installation default unless one
 *                                is saved under Installation, Default storage (default-storage.ts)
 *   STORAGE_LOCAL_PATH           root of the local target (default /data/chunks)
 *   S3_ENDPOINT/S3_REGION/S3_BUCKET/S3_ACCESS_KEY_ID/S3_SECRET_ACCESS_KEY/S3_PREFIX
 *   S3_FORCE_PATH_STYLE          "false" for virtual-hosted buckets (default true)
 *   STORAGE_COPY_LOCAL_PATH      optional second target (a mounted NFS share)
 *   RESTOW_DRILL_DIR             where the drill "whole object" restores into (default <tmp>/restow-drills)
 *   RESTOW_DRILL_MAX_BYTES       the largest object that drill restores (default 20 GB)
 *   WORKER_CONCURRENCY           parallel jobs per queue in this process (default 2)
 *   WORKER_TENANT_CONCURRENCY    parallel jobs per tenant in this process (default 2)
 *   RESTOW_DB_POOL_MAX           connections of the application pool (default 10); raise it with
 *                                WORKER_CONCURRENCY (the start warns when it is too small)
 *   RESTOW_DB_PROVIDER_POOL_MAX  connections of the installation pool (default 10)
 *   RESTOW_DB_BOSS_POOL_MAX      connections of pg-boss's own pool (default 10)
 *   WORKER_POLL_SECONDS          pg-boss polling interval (default 2)
 *   WORKER_SHUTDOWN_TIMEOUT_MS   how long shutdown waits for jobs to checkpoint (default 50000;
 *                                stays below the 60 s the updater and compose allow)
 *   WORKER_CANCEL_POLL_MS        how often a running job checks for cancellation (default 15000)
 *   WORKER_PROGRESS_FLUSH_ITEMS  progress rows are written every N items (default 50)
 *   WORKER_PROGRESS_FLUSH_MS     ... or at least this often (default 2000)
 *   IMMUTABILITY_RENEWAL_CONCURRENCY
 *                                Object Lock retention requests in flight per target (default 32)
 *   ENTRA_CLIENT_ID / ENTRA_CLIENT_SECRET / ENTRA_CLIENT_CERT_PATH / ENTRA_AUTHORITY_HOST
 *                                optional: the Microsoft 365 backup app (directory, backup,
 *                                restore); without them the registration saved under
 *                                Settings → Microsoft 365 is used (./entra-app.ts)
 *   IMAP_ALLOW_INSECURE          "true" permits IMAP sources without TLS (development only)
 *   IMAP_ALLOW_PRIVATE_NETWORKS  "true" lets every IMAP source reach loopback and private networks
 *   RESTOW_DB_ALLOW_PRIVATE_NETWORKS
 *                                "true" lets the health checks of every database connection the
 *                                Restow server runs reach loopback and private networks; otherwise
 *                                only connections a provider admin approved (docs/DATABASES.md 4.2)
 *   DB_CONCURRENCY               database backup and restore runs of the server at once
 *                                (queue `db`, default 2; docs/DATABASES.md 4.2)
 *   RESTOW_DB_HEALTH_PUBLIC_CHECKS_PER_TENANT_HOUR
 *                                the outbound budget of the server's health checks: checks to
 *                                public targets per tenant and hour (default 600); beyond it a
 *                                tenant's checks wait (docs/DATABASES.md 16)
 *   IMPORT_DIR                   the server-side mail import folder (default /var/lib/restow/import);
 *                                a tenant reads only <IMPORT_DIR>/<tenant slug>/ (docs/IMPORT.md)
 *   IMPORT_MAX_MESSAGE_BYTES     largest single message an import reads (default 256 MiB)
 *   IMPORT_PARSE_WORKERS         parser processes (MSG, message metadata) with a memory and time
 *                                limit each, 1 to 8 (default 2)
 *   EXPORT_TTL_HOURS             how long a finished export can be downloaded (default 24)
 *   EXPORT_MAX_TENANT_BYTES      bytes all export files of a tenant may take (default 50 GiB)
 *   WEBHOOK_POLL_MS              how often the dispatcher looks for due deliveries
 *   WEBHOOK_CONCURRENCY          deliveries sent in parallel by this process
 *   WEBHOOK_TIMEOUT_MS           per-request timeout of a delivery
 *   RESTOW_WEBHOOK_ALLOW_PRIVATE "true" permits webhook targets in private networks
 *   RESTOW_PUBLIC_URL            links in chat webhook messages, when Settings name no public URL
 *   RESTOW_PRODUCT_NAME          the product name chat webhook messages use (branding)
 *   RESTOW_LAB_TOKEN             turns on the lab API on the main host (port 8095, at least 32
 *                                characters; docs/BAREMETAL.md 12.3, the recovery lab's token)
 *   RESTOW_LAB_CONCURRENCY       boot probes the lab runs at the same time (default 1)
 *   RESTOW_LAB_MAX_RESTORE_GIB   the largest restore of a boot probe (default 64)
 *   RESTOW_LAB_TLS_UPSTREAM      where the TLS edge answers on the compose network (caddy:443),
 *                                to measure the instance check value of a probe's code
 *   ARCHIVE_CAPTURE_CONCURRENCY  archive capture passes at once in this process (default 16)
 *   ARCHIVE_CAPTURE_TENANT_CONCURRENCY
 *                                ... of them per tenant (default 4)
 *   ARCHIVE_BACKFILL_CONCURRENCY one-time archive backfills at once in this process (default 4)
 *   ARCHIVE_GRAPH_CATCHUP_MINUTES
 *                                Graph delta catch-up of an archived mailbox with change
 *                                notifications (default 360)
 *   ARCHIVE_GRAPH_POLL_MINUTES   ... without them (poll-only, default 15)
 *   LOG_LEVEL                    debug | info | warn | error (default info)
 */
import {
  createLogger,
  ENDPOINT_QUEUES,
  EnvKeyProvider,
  FILE_SHARE_QUEUES,
  installDeletionEnforcement,
  type KeyProvider,
  kekFromBase64,
  LocalStorageBackend,
  parseLogLevel,
  S3StorageBackend,
  type StorageBackend,
  type StorageTargets,
  type TenantKeyring,
} from "@restow/core";
import {
  assertDatabaseRoles,
  clearRestartRequests,
  createDb,
  type DbPoolSizes,
  dbPoolSizesFromEnv,
  grantQueueAccess,
  heartbeatStore,
  nodeIdentity,
  readJobStartPause,
  retryConcurrentSetup,
  ServiceHeartbeatReporter,
  safeErrorMessage,
  serviceVersion,
  workerPoolWarning,
} from "@restow/db";
import { configureProductName, PRODUCT_NAME_ENV } from "@restow/i18n";
import PgBoss from "pg-boss";
import { ArchiveCaptureService } from "./archive-capture/service.js";
import { grantContinuation } from "./continuation.js";
import {
  DEFAULT_PUBLIC_CHECKS_PER_TENANT_HOUR,
  ownDatabaseTargetsOf,
  ownSystemIdentifierOf,
  startDatabaseHealth,
  workerCredentialsReader,
} from "./databases/health.js";
import {
  DATABASE_RUN_QUEUE,
  DATABASE_RUN_QUEUE_OPTIONS,
  type DatabaseRunDeps,
  runDatabaseJob,
  startDatabaseRuns,
} from "./databases/runs.js";
import { configureDefaultStorage } from "./default-storage.js";
import { LAB_API_PORT, labApiOptionsFromEnv, startLabApi } from "./endpoints/lab-api.js";
import { registerEndpointJobs } from "./endpoints/register.js";
import { configureEntraApp } from "./entra-app.js";
import { extensionFeatureGate, extensionHandlers, extensionRetentionTasks } from "./extensions.js";
import { runnerClientFromEnv } from "./file-shares/mounter-client.js";
import { registerFileShareJobs } from "./file-shares/register.js";
import { configureArchiveHandler } from "./handlers/archive.js";
import { registerAuditAnchor } from "./handlers/audit-anchor.js";
import { configureDirectoryLicence } from "./handlers/directory.js";
import {
  createWorkHandler,
  HandlerRegistry,
  isUuid,
  loadTenantKeyring,
  mirrorTenantKeys,
  PgSecretReader,
  primaryWriteOnce,
  resolveTenantStorage,
  TenantCache,
  TenantConcurrencyLimiter,
  tenantRunner,
  type WorkerRuntime,
  withTenantTx,
} from "./handlers/framework.js";
import { immutabilityTask } from "./handlers/immutability.js";
import { handlers } from "./handlers/index.js";
import { mailFilesCleanupTask } from "./handlers/mail-files-cleanup.js";
import { startRepositoryRepairs } from "./handlers/repository-repair.js";
import { retentionTasks } from "./handlers/retention.js";
import { emitJobWebhook, webhookOptionsFromEnv, webhooksHandler } from "./handlers/webhooks.js";
import { hostSampler, mapSlots } from "./host-metrics.js";
import { JobPauseGate } from "./job-pause.js";
import { startManifestConversion } from "./manifest-conversion.js";
import {
  consumedHandlers,
  excludedQueues,
  idleWhileHeld,
  nodeHold,
  startNodeWatch,
} from "./node-guard.js";
import { startPveMaintenance } from "./pve/maintenance.js";
import { pgBossQueueOptions, QUEUE_NAMES, queuePriority } from "./queues.js";
import { startJobReconciler } from "./reconcile.js";
import { configureReportTimeZone, raiseJobFinished } from "./reporting.js";
import { startRepositoryCopies } from "./repository-copies/copies.js";
import {
  checkAtStart,
  configureRestoreModeRuntime,
  createWorkerRestoreModeGuard,
  RestoreModeJobHold,
  reportKeyMirrorFinding,
  resolveKeyMirrorFinding,
  withTenantProgressMarkers,
} from "./restore-mode.js";
import { configureSuspicionHolds } from "./suspicion/holds.js";
import { startSuspicionScan } from "./suspicion/scan.js";

type Env = Record<string, string | undefined>;

export interface WorkerConfig {
  /** The application role, subject to Row Level Security. */
  readonly databaseUrl: string;
  /** The installation role (BYPASSRLS): pg-boss and the scans across tenants. */
  readonly databaseProviderUrl: string;
  readonly masterKey: string;
  readonly logLevel: "debug" | "info" | "warn" | "error";
  readonly concurrency: number;
  readonly tenantConcurrency: number;
  /** Connections per Postgres pool (RESTOW_DB_*_POOL_MAX; docs/SIZING.md). */
  readonly dbPool: DbPoolSizes;
  readonly pollSeconds: number;
  readonly shutdownTimeoutMs: number;
  readonly cancelPollMs: number;
  readonly progressFlushEveryItems: number;
  readonly progressFlushIntervalMs: number;
  readonly storage: StorageConfig;
}

export interface StorageConfig {
  readonly target: "local" | "s3";
  readonly localPath: string;
  readonly copyLocalPath: string | undefined;
  readonly s3: {
    readonly endpoint: string | undefined;
    readonly region: string | undefined;
    readonly bucket: string | undefined;
    readonly accessKeyId: string | undefined;
    readonly secretAccessKey: string | undefined;
    readonly prefix: string | undefined;
    readonly forcePathStyle: boolean;
  };
}

function str(env: Env, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

function positiveInt(env: Env, name: string, fallback: number): number {
  const raw = str(env, name);
  if (raw === undefined) {
    return fallback;
  }
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Build the configuration; throws a clear message on a missing required value. */
export function loadConfig(env: Env = process.env): WorkerConfig {
  const databaseUrl = str(env, "DATABASE_URL");
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required for the worker process");
  }
  const databaseProviderUrl = str(env, "DATABASE_PROVIDER_URL");
  if (!databaseProviderUrl) {
    throw new Error("DATABASE_PROVIDER_URL is required for the worker process");
  }
  const masterKey = str(env, "RESTOW_MASTER_KEY");
  if (!masterKey) {
    throw new Error("RESTOW_MASTER_KEY is required for the worker process");
  }
  const target = str(env, "STORAGE_TARGET") ?? "local";
  if (target !== "local" && target !== "s3") {
    throw new Error(`STORAGE_TARGET must be "local" or "s3", got "${target}"`);
  }
  return {
    databaseUrl,
    databaseProviderUrl,
    masterKey,
    logLevel: parseLogLevel(str(env, "LOG_LEVEL")),
    concurrency: positiveInt(env, "WORKER_CONCURRENCY", 2),
    tenantConcurrency: positiveInt(env, "WORKER_TENANT_CONCURRENCY", 2),
    dbPool: dbPoolSizesFromEnv(env),
    pollSeconds: positiveInt(env, "WORKER_POLL_SECONDS", 2),
    shutdownTimeoutMs: positiveInt(env, "WORKER_SHUTDOWN_TIMEOUT_MS", 50_000),
    cancelPollMs: positiveInt(env, "WORKER_CANCEL_POLL_MS", 15_000),
    progressFlushEveryItems: positiveInt(env, "WORKER_PROGRESS_FLUSH_ITEMS", 50),
    progressFlushIntervalMs: positiveInt(env, "WORKER_PROGRESS_FLUSH_MS", 2000),
    storage: {
      target,
      localPath: str(env, "STORAGE_LOCAL_PATH") ?? "/data/chunks",
      copyLocalPath: str(env, "STORAGE_COPY_LOCAL_PATH"),
      s3: {
        endpoint: str(env, "S3_ENDPOINT"),
        region: str(env, "S3_REGION"),
        bucket: str(env, "S3_BUCKET"),
        accessKeyId: str(env, "S3_ACCESS_KEY_ID"),
        secretAccessKey: str(env, "S3_SECRET_ACCESS_KEY"),
        prefix: str(env, "S3_PREFIX"),
        forcePathStyle: (str(env, "S3_FORCE_PATH_STYLE") ?? "true").toLowerCase() !== "false",
      },
    },
  };
}

/** The primary target plus the optional copy target, from the configuration. */
export function createStorageTargets(config: StorageConfig): StorageTargets {
  let primary: StorageBackend;
  if (config.target === "s3") {
    const { s3 } = config;
    if (!s3.bucket) {
      throw new Error("S3_BUCKET is required when STORAGE_TARGET=s3");
    }
    primary = new S3StorageBackend({
      bucket: s3.bucket,
      prefix: s3.prefix,
      clientConfig: {
        endpoint: s3.endpoint,
        region: s3.region ?? "us-east-1",
        forcePathStyle: s3.forcePathStyle,
        ...(s3.accessKeyId && s3.secretAccessKey
          ? { credentials: { accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey } }
          : {}),
      },
    });
  } else {
    primary = new LocalStorageBackend(config.localPath);
  }
  const copies = config.copyLocalPath ? [new LocalStorageBackend(config.copyLocalPath)] : [];
  return { primary, copies };
}

function createKeyProvider(config: WorkerConfig): KeyProvider {
  return new EnvKeyProvider(kekFromBase64(config.masterKey));
}

async function main(): Promise<void> {
  const startedAt = new Date();
  const config = loadConfig();
  // Branding: `{appName}` in the chat messages of webhooks names the product like the api does.
  configureProductName(process.env[PRODUCT_NAME_ENV]);
  const logger = createLogger({ level: config.logLevel, fields: { component: "worker" } });
  // The Business/Service Provider modules register with the extension
  // points (extensions.ts) before anything below reads them.
  await import("./ee.js");
  const registry = new HandlerRegistry([...handlers, ...extensionHandlers()]);
  const db = createDb(config.databaseUrl, { max: config.dbPool.app });
  const providerDb = createDb(config.databaseProviderUrl, { max: config.dbPool.installation });
  const roles = await assertDatabaseRoles({ tenant: db.$client, installation: providerDb.$client });
  // A worker node on another host (node-guard.ts, docs/SIZING.md): queues of the main host are
  // left to it, and an image older than the database, or one the main host is being updated
  // away from, does no work at all.
  const node = nodeIdentity();
  const excluded = excludedQueues();
  const ownVersion = serviceVersion();
  if (node.nodeId) {
    const hold = await nodeHold(providerDb.$client, ownVersion);
    if (hold) {
      logger.error(
        hold.reason === "version_mismatch"
          ? "the database belongs to a newer release than this node's image: no work until the node is updated (install.sh --update-worker)"
          : "the main host is being updated to another release: no work until it is done or the node is updated (install.sh --update-worker)",
        {
          reason: hold.reason,
          applied: hold.applied,
          shipped: hold.shipped,
          updateTo: hold.updateTo,
          node: node.nodeName,
        },
      );
      const idle = new ServiceHeartbeatReporter({
        store: heartbeatStore(providerDb),
        role: "worker",
        details: () => ({
          state: hold.reason,
          applied: hold.applied,
          shipped: hold.shipped,
        }),
      });
      await idle.start();
      await idleWhileHeld({
        check: () => nodeHold(providerDb.$client, ownVersion),
        beat: () => idle.beat(),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      });
      await idle.stop();
    }
  }
  // This process has just started, so the restart requests recorded for its role are
  // followed (packages/db restart-requests.ts); cleared before it does any work of its own.
  try {
    await clearRestartRequests(providerDb, "worker");
  } catch (error) {
    logger.warn("the restart requests for the worker could not be cleared", {
      errorMessage: safeErrorMessage(error),
    });
  }
  // Staged uploads and finished exports are temporary: the retention job sweeps them.
  retentionTasks.register(mailFilesCleanupTask);
  // Immutable backups: renewing Object Lock of data still in use, and verifying it.
  retentionTasks.register(immutabilityTask);
  // Snapshot retention waits for the ransomware judgement while the detection is on (suspicion/holds.ts).
  configureSuspicionHolds({ providerDb });
  // The daily digest of a tenant without its own zone follows the installation's zone
  // (settings.time_zone, read on the installation pool), as on the API's raise path.
  configureReportTimeZone({ providerDb });
  // Retention tasks contributed by extensions, e.g. the archive deletion run
  // (ee/worker), which gets the installation pool: only the installation
  // role may delete from `archive_items` (packages/db/src/roles.ts).
  for (const task of extensionRetentionTasks({ providerDb })) {
    retentionTasks.register(task);
  }
  // The Microsoft 365 app registration: environment first, else the one saved
  // in the web UI (an installation secret, read on the installation pool).
  configureEntraApp({ providerDb, masterKey: config.masterKey });
  // The directory sync reads the licence's mailbox limit on the installation pool.
  configureDirectoryLicence({ providerDb });
  // The environment's default, for the start-up log; tenants resolve the default that applies
  // right now (saved under Installation, Default storage, else the environment) on every load.
  const defaultStorage = createStorageTargets(config.storage);
  const installationDefault = configureDefaultStorage({
    providerDb,
    masterKey: config.masterKey,
  });
  const keyProvider = createKeyProvider(config);
  const shutdown = new AbortController();
  // Restore mode after restoring a database dump (restore-mode.ts, docs/STORAGE.md): every
  // storage delete goes through the deletion guard, which compares the tenant's storage with
  // the database first and refuses while restore mode is on.
  const restoreMode = createWorkerRestoreModeGuard({
    providerDb,
    storageOf: (tenantId) => storage.get(tenantId),
    logger: logger.child({ component: "restore-mode" }),
    processStartedAt: startedAt,
  });
  installDeletionEnforcement(restoreMode.guard);
  configureRestoreModeRuntime({ providerDb });
  const stopRestoreModeWatch = restoreMode.guard.start();
  const jobHold = new RestoreModeJobHold(
    providerDb,
    () => restoreMode.guard.restoreMode(),
    logger.child({ component: "restore-mode" }),
  );
  // New job starts paused for an update (#46, job-pause.ts): queues are taken off, and in
  // drain mode running jobs checkpoint and stop. Finishing and watching what runs stays on.
  const jobPause = new JobPauseGate({
    read: () => readJobStartPause(providerDb.$client),
    logger: logger.child({ component: "job-pause" }),
    ungated: new Set([
      FILE_SHARE_QUEUES.finish,
      FILE_SHARE_QUEUES.monitor,
      FILE_SHARE_QUEUES.purge,
      ENDPOINT_QUEUES.monitor,
    ]),
    // Restore mode holds every job created before it began, on every queue.
    hold: (queue, job) => jobHold.holdIfBeforeRestore(queue, job),
  });

  const keyrings = new TenantCache<TenantKeyring>((tenantId) =>
    loadTenantKeyring({ db, tenantId, keyProvider }),
  );
  // A tenant's targets come from `storage_targets` (falling back to the
  // installation default, default-storage.ts); resolving them also mirrors the wrapped DEKs so
  // every target is self-sufficient for a standalone restore.
  const storage = new TenantCache<StorageTargets>(async (tenantId) => {
    const run = tenantRunner(db, tenantId);
    const keys = await keyrings.get(tenantId);
    const tenantLogger = logger.child({ tenantId });
    const resolved = await resolveTenantStorage({
      run,
      tenantId,
      secretReader: new PgSecretReader(run, tenantId, keys),
      defaults: () => installationDefault.current(),
      defaultWriteOnce: () => installationDefault.writeOnce(),
      logger: tenantLogger,
    });
    // Every write of the tenant's data records the database's progress first (progress markers).
    const targets = withTenantProgressMarkers(resolved, {
      tenantId,
      providerDb,
      installationId: () => restoreMode.store.installationId(),
      version: process.env.RESTOW_VERSION ?? null,
      // A marker value of this installation taken already: the storage is ahead; restore
      // mode comes on and the value is lifted above the storage's.
      onCollision: async (id, target, seq, ours) => {
        await restoreMode.guard.markerCollision(id, target, seq, ours);
      },
      // The first allocation for the tenant in this process waits for one comparison of its
      // targets (the original backends: the comparison only reads).
      beforeFirstAllocation: (id, compare) =>
        restoreMode.guard.compareBeforeFirstAllocation(id, compare),
    });
    // A stored key that differs from the database's is never overwritten; it is reported.
    await mirrorTenantKeys({
      run,
      tenantId,
      storage: targets,
      logger: tenantLogger,
      unwraps: async (wrapped) => {
        await keyProvider.unwrapDek(wrapped);
        return true;
      },
      report: (finding) => reportKeyMirrorFinding(providerDb, finding, tenantLogger),
      resolve: (input) => resolveKeyMirrorFinding(providerDb, input, tenantLogger),
    });
    return targets;
  });

  const runtime: WorkerRuntime = {
    db,
    defaultStorage,
    defaultStorageGeneration: () => installationDefault.generation(),
    keyrings,
    storage,
    logger,
    tenantLimiter: new TenantConcurrencyLimiter(config.tenantConcurrency),
    shutdownSignal: shutdown.signal,
    updateDrain: jobPause,
    now: () => new Date(),
    cancelPollMs: config.cancelPollMs,
    progress: {
      flushEveryItems: config.progressFlushEveryItems,
      flushIntervalMs: config.progressFlushIntervalMs,
    },
    // Restore mode coming on stops a running job of the restored dump and ends it for good.
    restoreModeHold: jobHold,
    // An interrupted job that made progress keeps its attempts (#47).
    continueInterrupted: (queue, pgBossJobId) => grantContinuation(providerDb, queue, pgBossJobId),
    // job.completed / job.failed for the tenant's webhooks (RMM tickets), and
    // the bell plus notification rules for failed jobs and finished restores.
    onJobFinished: async (tenantId, job) => {
      await emitJobWebhook(db, tenantId, job);
      await withTenantTx(db, tenantId, (tx) => raiseJobFinished(tx, tenantId, job));
    },
  };
  // Archive capture from the mailbox (docs/ARCHIVE.md "Erfassungswege"): idle unless the
  // gate archive.mailboxCapture is open (an extension decides, ee/ by the license). The same
  // gate decides whether chat webhooks carry the branding (branding.provider, branding.tenant).
  const featureGate = extensionFeatureGate({ providerDb });

  // Deliveries are claimed across tenants: the dispatcher runs on the installation pool.
  const webhookDispatcher = webhooksHandler.start(
    { ...runtime, db: providerDb },
    webhookOptionsFromEnv(),
    featureGate,
    config.masterKey,
  );
  configureArchiveHandler({ providerDb, gate: featureGate });
  const archiveCapture = new ArchiveCaptureService({
    db,
    providerDb,
    keyrings,
    storage,
    logger: logger.child({ component: "archive-capture" }),
    gate: featureGate,
    shutdownSignal: shutdown.signal,
    updateDrain: jobPause,
  });

  // pg-boss owns its schema as the installation role; jobs are enqueued by the
  // API and the scheduler on the application role, which may insert into it
  // and nothing else (packages/db roles.ts `grantQueueAccess`, below).
  const boss = new PgBoss({
    connectionString: config.databaseProviderUrl,
    max: config.dbPool.queue,
  });
  boss.on("error", (error) => {
    logger.error("pg-boss error", { errorMessage: error.message });
  });
  // The scheduler sets up the same schema and queues at the same time on a
  // fresh installation; a conflict between the two is retried, not fatal.
  const onSetupRetry = (info: { attempt: number; code: string | null; delayMs: number }) =>
    logger.info("job queue setup raced with another process, retrying", info);
  await retryConcurrentSetup(() => boss.start(), { onRetry: onSetupRetry });
  // Every queue below is consumed through the gate; it knows the pause before the first one.
  const gatedBoss = jobPause.wrap(boss);
  await jobPause.refresh();
  // pg-boss has just created or upgraded its schema: the application role gets
  // its enqueue-only access to it (again).
  await grantQueueAccess(providerDb.$client, roles.tenant.name);

  // Every queue exists with its policy before any producer or worker touches
  // it; updateQueue keeps the settings current across upgrades.
  for (const queue of QUEUE_NAMES) {
    const options = pgBossQueueOptions(queue);
    await retryConcurrentSetup(
      async () => {
        await boss.createQueue(queue, options);
        await boss.updateQueue(queue, options);
      },
      { onRetry: onSetupRetry },
    );
  }
  // Before the first job: is any tenant's storage ahead of the database (a restored dump)?
  await checkAtStart(restoreMode.guard, providerDb, logger.child({ component: "restore-mode" }));
  const consumed = consumedHandlers(registry.list(), excluded);
  logger.info("worker started", {
    queues: [...QUEUE_NAMES].filter((queue) => !excluded.has(queue)),
    excludedQueues: [...excluded],
    node: node.nodeName,
    handlers: registry.queues(),
    storageTarget: config.storage.target,
    defaultCopies: defaultStorage.copies.length,
    concurrency: config.concurrency,
    tenantConcurrency: config.tenantConcurrency,
    dbPool: config.dbPool,
  });
  const poolWarning = workerPoolWarning({
    concurrency: config.concurrency,
    poolMax: config.dbPool.app,
  });
  if (poolWarning) {
    logger.warn(poolWarning, { concurrency: config.concurrency, dbPoolMax: config.dbPool.app });
  }

  for (const handler of consumed) {
    const slots = handler.concurrency ?? config.concurrency;
    for (let slot = 0; slot < slots; slot++) {
      await gatedBoss.work(
        handler.queue,
        { batchSize: 1, includeMetadata: true, pollingIntervalSeconds: config.pollSeconds },
        createWorkHandler(runtime, handler),
      );
    }
    logger.info("queue ready", {
      queue: handler.queue,
      slots,
      priority: queuePriority(handler.queue),
    });
  }
  const idle = QUEUE_NAMES.filter((queue) => !registry.get(queue) && !excluded.has(queue));
  if (idle.length > 0) {
    logger.warn("queues without a handler in this build", { queues: idle });
  }

  // Endpoint backup (docs/AGENT.md): retention, repository checks, restore tests and the
  // alerts of servers and clients, in their own queues next to the tenant queues.
  await registerEndpointJobs(
    gatedBoss,
    { db, providerDb, runtime },
    { pollingIntervalSeconds: config.pollSeconds },
  );

  // The lab API of the boot probe (docs/BAREMETAL.md 12.3): on the main host, with a token only.
  const labOptions = labApiOptionsFromEnv();
  const labServer =
    !node.nodeId && labOptions
      ? await startLabApi({ db, providerDb, runtime }, labOptions).catch((error: unknown) => {
          logger.error("lab API could not listen", { errorMessage: safeErrorMessage(error) });
          return null;
        })
      : null;
  if (labServer) {
    logger.info("lab API ready", { port: LAB_API_PORT, concurrency: labOptions?.concurrency });
  } else if (process.env.RESTOW_LAB_TOKEN?.trim() && !labOptions) {
    logger.warn("RESTOW_LAB_TOKEN is shorter than 32 characters; the lab API stays off");
  }

  // File shares (docs/FILESHARES.md 8): queued runs, the dispatcher that starts runners through
  // the mounter, the monitor, retention, checks, restore checks, the catalog and the purge. The
  // mounter runs on the main host only, so a worker node leaves them to the main host's worker.
  if (!node.nodeId) {
    await registerFileShareJobs(
      gatedBoss,
      {
        db,
        providerDb,
        runtime,
        startsPaused: () => jobPause.paused(),
        // Restore mode: runs from the restored dump are held, never started (file-shares/hold.ts).
        holdRunsBefore: async () => {
          const state = await restoreMode.guard.restoreMode();
          return state.active ? state.holdJobsBefore : null;
        },
        runner: runnerClientFromEnv(process.env, { demo: process.env.RESTOW_DEMO === "true" }),
      },
      { pollingIntervalSeconds: config.pollSeconds },
    );
  }

  // Proxmox VE guests (docs/PVE.md): job planning, retention, verify and restore checks,
  // one pass every five minutes in one worker at a time.
  startPveMaintenance({ db, providerDb, runtime, startsPaused: () => jobPause.paused() });

  // Repository scans and repairs an administrator queued (docs/STORAGE.md, "Repository
  // repair"): one pass every 15 seconds in one worker at a time.
  startRepositoryRepairs({ db, providerDb, runtime });

  // Repository copies (docs/STORAGE.md, "restic repositories on copies"): the restic
  // repositories of containers, machines and file shares on every copy target, after each
  // backup and once a day; one pass every five minutes in one worker at a time.
  startRepositoryCopies({ db, providerDb, runtime, startsPaused: () => jobPause.paused() });

  // Ransomware detection (docs/RANSOMWARE.md): every new restore point of every kind is judged
  // against its object's baseline and the signatures, one pass every two minutes. Retention of an
  // object waits for its judgement and holds while it has an unresolved suspicious restore point.
  startSuspicionScan({ db, providerDb, runtime });

  // Health checks of the database connections the Restow server runs, their evaluation (also of
  // the agents' checks) and the alerts (docs/DATABASES.md 8): one pass a minute in one worker at a
  // time. No checks with credentials while restore mode is on.
  startDatabaseHealth(
    {
      db,
      providerDb,
      logger: logger.child({ component: "database-health" }),
      now: () => new Date(),
      privateNetworksAllowed:
        process.env.RESTOW_DB_ALLOW_PRIVATE_NETWORKS?.trim().toLowerCase() === "true",
      publicChecksPerTenantHour: positiveInt(
        process.env,
        "RESTOW_DB_HEALTH_PUBLIC_CHECKS_PER_TENANT_HOUR",
        DEFAULT_PUBLIC_CHECKS_PER_TENANT_HOUR,
      ),
      restoreModeActive: async () => (await restoreMode.guard.restoreMode()).active,
      readCredentials: workerCredentialsReader(db, keyrings),
      ownSystemIdentifier: ownSystemIdentifierOf(providerDb),
      ownDatabaseTargets: ownDatabaseTargetsOf([config.databaseUrl, config.databaseProviderUrl]),
    },
    runtime.shutdownSignal,
  );

  // Backup and restore runs of the database connections (docs/DATABASES.md 4.3, 16 "D3"): one
  // planning pass a minute in one worker at a time; the server's runs on the queue `db`,
  // DB_CONCURRENCY (default 2) at once per worker process. Nothing starts in restore mode.
  const databaseRunDeps: DatabaseRunDeps = {
    db,
    providerDb,
    logger: logger.child({ component: "database-runs" }),
    now: () => new Date(),
    keyrings,
    primaryStorage: async (tenantId) => (await runtime.storage.get(tenantId)).primary,
    primaryWriteOnce: async (tenantId) => primaryWriteOnce(await runtime.storage.get(tenantId)),
    privateNetworksAllowed:
      process.env.RESTOW_DB_ALLOW_PRIVATE_NETWORKS?.trim().toLowerCase() === "true",
    restoreModeActive: async () => (await restoreMode.guard.restoreMode()).active,
    readCredentials: workerCredentialsReader(db, keyrings),
    ownSystemIdentifier: ownSystemIdentifierOf(providerDb),
    ownDatabaseTargets: ownDatabaseTargetsOf([config.databaseUrl, config.databaseProviderUrl]),
    enqueue: async (payload) => {
      await boss.send(DATABASE_RUN_QUEUE, payload, { singletonKey: payload.runId });
    },
  };
  await retryConcurrentSetup(async () => {
    await boss.createQueue(DATABASE_RUN_QUEUE, DATABASE_RUN_QUEUE_OPTIONS);
    await boss.updateQueue(DATABASE_RUN_QUEUE, DATABASE_RUN_QUEUE_OPTIONS);
  });
  for (let slot = 0; slot < positiveInt(process.env, "DB_CONCURRENCY", 2); slot++) {
    await boss.work(
      DATABASE_RUN_QUEUE,
      { batchSize: 1, pollingIntervalSeconds: 5 },
      async ([job]) => {
        const data = (job?.data ?? {}) as { tenantId?: unknown; runId?: unknown };
        if (isUuid(data.tenantId) && isUuid(data.runId)) {
          await runDatabaseJob(databaseRunDeps, { tenantId: data.tenantId, runId: data.runId });
        }
      },
    );
  }
  startDatabaseRuns(databaseRunDeps, runtime.shutdownSignal);

  // 0.3.5: fold the per-snapshot manifest mirror of 0.3.4 into versions, in the background
  // (manifest-conversion.ts); ends by itself once nothing is left.
  startManifestConversion({ db, providerDb, runtime });

  // Nightly seal of every audit chain (own cron queue, one catch-up run now).
  // Every chain, the installation chain included: on the installation pool.
  await registerAuditAnchor(boss, {
    db: providerDb,
    logger: logger.child({ task: "audit-anchor" }),
  });

  // Liveness for /readyz: reported once the queues are consumed, every 30 seconds, and
  // removed again on a graceful shutdown (docs/ARCHITECTURE.md, Health).
  let stopping = false;
  // The CPUs' busy share is measured from one heartbeat to the next.
  const sampleHost = hostSampler();
  const heartbeat = new ServiceHeartbeatReporter({
    // Installation-level (packages/db roles.ts): the installation pool.
    store: heartbeatStore(providerDb),
    role: "worker",
    details: () => ({
      state: stopping ? "stopping" : "running",
      queues: consumed.map((handler) => handler.queue),
      // The capacity map's server column (host-metrics.ts).
      host: sampleHost(),
      concurrency: mapSlots(consumed, config.concurrency),
    }),
    onError: (error) => {
      logger.warn("heartbeat failed", { errorMessage: safeErrorMessage(error) });
    },
  });
  await heartbeat.start();
  jobPause.start();
  archiveCapture.start();
  // Jobs a killed worker left active go back to their queue (reconcile.ts, #46).
  const stopReconciler = startJobReconciler(providerDb, {
    selfStartedAt: startedAt,
    logger: logger.child({ component: "reconcile" }),
    // A job it ends for good is announced like one a worker finished (webhook, bell).
    onJobFinished: runtime.onJobFinished,
    // Restore mode: orphans from before the restored dump are cancelled, not requeued.
    hold: jobHold,
  });

  const stop = async (signal: NodeJS.Signals): Promise<void> => {
    if (stopping) {
      return;
    }
    stopping = true;
    logger.info("worker shutting down", { signal, timeoutMs: config.shutdownTimeoutMs });
    // Tell running jobs to checkpoint and return; pg-boss then waits for them
    // (up to the timeout) before failing whatever is still active for retry.
    shutdown.abort("shutdown");
    jobPause.stop();
    stopReconciler();
    stopRestoreModeWatch();
    labServer?.close();
    try {
      await heartbeat.beat();
      await boss.stop({ graceful: true, wait: true, timeout: config.shutdownTimeoutMs });
      await webhookDispatcher.stop();
      await archiveCapture.stop();
      await heartbeat.stop();
      await Promise.all([db.$client.end(), providerDb.$client.end()]);
      logger.info("worker stopped", { signal });
      process.exit(0);
    } catch (error) {
      logger.error("shutdown failed", {
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      process.exit(1);
    }
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, (received) => {
      void stop(received);
    });
  }
  // A node stops working once the main host is being updated to another release or was
  // updated past its image; it starts again into the idle state above (restart: unless-stopped)
  // until the hold is gone or it is updated as well.
  if (node.nodeId) {
    startNodeWatch({
      check: () => nodeHold(providerDb.$client, ownVersion),
      onHold: (hold) => {
        logger.error("the main host is being or was updated to another release; stopping work", {
          reason: hold.reason,
          applied: hold.applied,
          shipped: hold.shipped,
          updateTo: hold.updateTo,
        });
        void stop("SIGTERM");
      },
      onError: (error) =>
        logger.warn("the node's hold could not be checked", {
          errorMessage: safeErrorMessage(error),
        }),
    });
  }
}

/** True when this module is the process entrypoint (not imported by a test). */
function isEntrypoint(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && import.meta.url === pathToFileURL(entry).href;
}

if (isEntrypoint()) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `${JSON.stringify({ level: "error", message: "worker failed to start", errorMessage: message })}\n`,
    );
    process.exit(1);
  });
}
