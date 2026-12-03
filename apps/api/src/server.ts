import { serve } from "@hono/node-server";
import { config, demoConfigConflict, missingRequiredConfig } from "./config.js";

/**
 * Node entry point for the `api` role. Starts the HTTP server; migrations and the
 * worker/scheduler roles run as separate processes (docs/ARCHITECTURE.md).
 *
 * Required configuration is checked before the app is loaded: without a
 * BETTER_AUTH_SECRET better-auth would fall back to its public default secret,
 * and without the master key no tenant key can be unwrapped. The process exits
 * instead of serving in that state.
 *
 * The same holds for the database roles: an application pool that is a
 * superuser or can bypass Row Level Security would make every tenant policy
 * decorative (packages/db/src/roles.ts), so it is checked before serving.
 */

if (config.dbPoolError) {
  console.error(config.dbPoolError);
  process.exit(1);
}

const missing = missingRequiredConfig(config);
if (missing.length > 0) {
  // Names only — never the values.
  console.error(
    `Missing required configuration: ${missing.join(", ")}. Set it in .env (see .env.example) and restart.`,
  );
  process.exit(1);
}

const demoConflict = demoConfigConflict(config);
if (demoConflict) {
  console.error(demoConflict);
  process.exit(1);
}

// A setup token too short to be a secret would make the setup guessable.
const { setupTokenConfigProblem } = await import("./lib/setup-token.js");
const setupTokenProblem = setupTokenConfigProblem(config.setupToken);
if (setupTokenProblem) {
  console.error(setupTokenProblem);
  process.exit(1);
}

// An entry the edge would reject never makes the api trust anyone; say so.
const { trustedProxies } = await import("./lib/request.js");
const invalidProxies = trustedProxies().invalid;
if (invalidProxies.length > 0) {
  console.warn(
    `RESTOW_EDGE_TRUSTED_PROXIES: ignoring ${invalidProxies.join(", ")} (not an IP address or CIDR range).`,
  );
}

const { assertPoolRoles } = await import("./db.js");
try {
  await assertPoolRoles();
} catch (error) {
  const reason = error instanceof Error ? error.message : String(error);
  console.error(`Database roles could not be verified: ${reason}`);
  process.exit(1);
}

// The Business/Service Provider modules register with the core's extension
// points (extensions.ts) before the app (and better-auth) is built.
await import("./ee.js");
const { app } = await import("./app.js");

// An installation updated from a release that knew no own organisation: when it can
// have only one tenant and has exactly that one, the tenant is marked as the operator's
// own organisation, once, before the first request is served (features/tenants/internal.ts).
// A failure never keeps the api from starting: the dashboard offers the same choice.
try {
  const { adoptSoleTenantAsInternal } = await import("./features/tenants/internal.js");
  const { db: adoptDb, providerDb: adoptProviderDb } = await import("./db.js");
  const adopted = await adoptSoleTenantAsInternal(adoptDb, adoptProviderDb);
  if (adopted) {
    console.log(
      JSON.stringify({
        level: "info",
        component: "tenants",
        message: "the installation's only tenant was marked as its own organisation",
        tenantId: adopted.id,
      }),
    );
  }
} catch (error) {
  console.warn(
    JSON.stringify({
      level: "warn",
      component: "tenants",
      message: "the check for the installation's own organisation failed",
      reason: error instanceof Error ? error.name : "unknown error",
    }),
  );
}

// An installation updated from a release before backup jobs: its schedules and machine
// configurations become jobs, once per tenant, nothing deleted (features/backup-jobs/migration.ts).
// A failure never keeps the api from starting: the old schedules keep running and the step is
// tried again at the next start.
try {
  const { migrateToBackupJobs } = await import("./features/backup-jobs/migration.js");
  const { providerDb: jobsProviderDb } = await import("./db.js");
  const summary = await migrateToBackupJobs(jobsProviderDb, {
    onError: (tenantId, error) =>
      console.warn(
        JSON.stringify({
          level: "warn",
          component: "backup-jobs",
          message: "a tenant could not be moved to backup jobs and keeps its schedules",
          tenantId,
          reason: error instanceof Error ? error.name : "unknown error",
        }),
      ),
  });
  if (summary) {
    console.log(
      JSON.stringify({
        level: "info",
        component: "backup-jobs",
        message: "schedules and machine configurations were turned into backup jobs",
        ...summary,
      }),
    );
  }
} catch (error) {
  console.warn(
    JSON.stringify({
      level: "warn",
      component: "backup-jobs",
      message: "the move to backup jobs failed",
      reason: error instanceof Error ? error.name : "unknown error",
    }),
  );
}

// SQL Server's native backup moves into the module "Databases" (0.6.0, D5): every job with `sql`
// settings left syncs its machines, which turns them into connections as far as the machines
// reported their instances (features/databases/sqlserver.ts). A failure never keeps the api from
// starting; the jobs keep their settings and the step runs again at the next start.
try {
  const { convertSqlJobsAtStart } = await import("./features/databases/sqlserver.js");
  const { db: sqlAppDb, providerDb: sqlProviderDb } = await import("./db.js");
  const converted = await convertSqlJobsAtStart(sqlAppDb, sqlProviderDb, {
    onError: (jobId, error) =>
      console.warn(
        JSON.stringify({
          level: "warn",
          component: "databases",
          message: "a backup job's SQL Server settings could not move into the module yet",
          jobId,
          reason: error instanceof Error ? error.name : "unknown error",
        }),
      ),
  });
  if (converted.jobs > 0) {
    console.log(
      JSON.stringify({
        level: "info",
        component: "databases",
        message: "backup jobs with SQL Server settings synced into the module",
        ...converted,
      }),
    );
  }
} catch (error) {
  console.warn(
    JSON.stringify({
      level: "warn",
      component: "databases",
      message: "the move of SQL Server's settings into the module failed",
      reason: error instanceof Error ? error.name : "unknown error",
    }),
  );
}

// Restart requests for the api (packages/db restart-requests.ts) were recorded before this
// process started, so it already runs with what they asked for: they are followed now. A
// failure never keeps the api from starting; the notice stays until the next start clears it.
try {
  const { clearRestartRequests } = await import("@restow/db");
  const { providerDb: restartProviderDb } = await import("./db.js");
  await clearRestartRequests(restartProviderDb, "api");
} catch (error) {
  console.warn(
    JSON.stringify({
      level: "warn",
      component: "restarts",
      message: "the restart requests for the api could not be cleared",
      reason: error instanceof Error ? error.name : "unknown error",
    }),
  );
}

// Restore mode after restoring a database dump (features/restore-mode, docs/STORAGE.md): every
// storage delete of this process goes through the deletion guard.
{
  const { installDeletionEnforcement } = await import("@restow/core");
  const { apiRestoreModeGuard } = await import("./features/restore-mode/instance.js");
  const guard = apiRestoreModeGuard();
  installDeletionEnforcement(guard);
  guard.start();
}

const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(
    `${config.productName} API (${config.nodeEnv}) listening on http://localhost:${info.port}`,
  );
});

// While no setup has completed, the log names the setup token the wizard asks
// for (lib/setup-token.ts), so the operator, and only someone who can read
// this server's log, can finish it.
const { announceSetupToken } = await import("./routes/setup.js");
await announceSetupToken((line) => console.log(line));

// Endpoint agents upload restic packs of up to 128 MiB (docs/AGENT.md); Node's default
// request timeout of five minutes would cut off a client on a slow uplink.
if ("requestTimeout" in server) {
  server.requestTimeout = 30 * 60 * 1000;
}

// The report outbox dispatcher (features/reports/dispatcher.ts) and the
// listeners contributed by extensions (extensions.ts), next to the HTTP server.
const { backgroundServices } = await import("./extensions.js");
const { reportDispatcherService } = await import("./features/reports/dispatcher.js");
const { createInstallationNotifier } = await import("./features/settings/service.js");
const { NoopNotifier } = await import("./notify.js");
const { providerDb: reportsProviderDb, db: reportsDb } = await import("./db.js");
const { updateService, diskWatch, secretWatch, startDiskReserveGuard } = await import(
  "./features/updates/instance.js"
);
const { mountsService } = await import("./features/mounts/instance.js");
const { pendingMountService } = await import("./features/mounts/pending.js");
const services: { close(): void }[] = [];
const coreServices = [
  reportDispatcherService({
    providerDb: reportsProviderDb,
    db: reportsDb,
    // The demo sends nothing: e-mail and webhook deliveries are logged as skipped.
    demo: config.demo.enabled,
    notifier: async () =>
      config.demo.enabled ? new NoopNotifier() : createInstallationNotifier(reportsProviderDb),
    log: (level, message, fields) =>
      (level === "error" ? console.error : console.log)(
        JSON.stringify({ level, component: "reports", message, ...fields }),
      ),
  }),
  // The daily update check (only when switched on) and the sync with the opt-in updater.
  { name: "updates", start: async () => updateService.start() },
  // The low disk space warning for the database's and the local repository's disk.
  {
    name: "disk-watch",
    start: async () => (config.demo.enabled ? null : diskWatch.start()),
  },
  // The emergency disk reserve (#98): freed below its floor, written again once there is room.
  {
    name: "disk-reserve",
    start: async () => (config.demo.enabled ? null : startDiskReserveGuard()),
  },
  // The expiry reminder of the central Microsoft 365 app's secret or certificate.
  {
    name: "secret-watch",
    start: async () => (config.demo.enabled ? null : secretWatch.start()),
  },
  // The old manifest table's disk space, once the worker's conversion emptied it
  // (lib/legacy-manifest-reclaim.ts): no api restart needed for it.
  {
    name: "legacy-manifest-reclaim",
    start: async () => {
      const { legacyReclaimFromEnvironment, startLegacyManifestReclaim } = await import(
        "./lib/legacy-manifest-reclaim.js"
      );
      const deps = legacyReclaimFromEnvironment(
        reportsProviderDb.$client,
        (level, message, fields) =>
          (level === "warn" ? console.warn : console.log)(
            JSON.stringify({ level, component: "manifest", message, ...fields }),
          ),
      );
      return deps ? { close: startLegacyManifestReclaim(deps) } : null;
    },
  },
  // A network share whose add waits until no job runs (features/mounts/pending.ts).
  pendingMountService(mountsService, {
    log: (level, message, fields) =>
      (level === "error" ? console.error : console.log)(
        JSON.stringify({ level, component: "mounts", message, ...fields }),
      ),
  }),
];
for (const service of [...coreServices, ...backgroundServices()]) {
  const started = await service.start();
  if (started) {
    services.push(started);
  }
}

function shutdown() {
  server.close();
  for (const service of services) {
    service.close();
  }
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
