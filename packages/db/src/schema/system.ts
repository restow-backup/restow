import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { timestamps } from "./_shared.js";
import type { GlobalAgentPolicyRecord } from "./backup-jobs.js";
import type { PveInstallationSettings } from "./pve.js";

/** Editions of the installed license (data model only: the license module
 *  under ee/licensing reads and writes it; the core apps never do). */
export const editionEnum = pgEnum("edition", ["community", "business", "service_provider"]);

/** Operating mode chosen in the setup wizard. */
export const operatingModeEnum = pgEnum("operating_mode", ["local", "public"]);

/**
 * Notification mail transport: an SMTP server, Microsoft 365 (Graph sendMail as
 * an app) or Google Workspace (Gmail API as a service account with domain-wide
 * delegation).
 */
export const mailTransportEnum = pgEnum("mail_transport", ["smtp", "graph", "google"]);

/** Release channel of the update check: `beta` also offers pre-releases. */
export const updateChannelEnum = pgEnum("update_channel", ["stable", "beta"]);

/**
 * The installed license (data model only). Kept in the one schema of the
 * installation so that installing or removing a key never needs a migration
 * and both builds share one migration set; the license module under
 * ee/licensing and ee/api is the only code that reads or writes it. Only the
 * verified terms of a key are stored, never a secret.
 */
export const license = pgTable("license", {
  id: uuid("id").primaryKey().defaultRandom(),
  edition: editionEnum("edition").notNull().default("community"),
  // The key's limits (0.6.0, docs/LICENSING.md "Limits"): the most counted mailboxes and the
  // most customer tenants it covers; null: no limit (every key issued before 0.6.0). They only
  // stop adding more, never what is protected.
  mailboxLimit: integer("mailbox_limit"),
  tenantLimit: integer("tenant_limit"),
  multiTenant: boolean("multi_tenant").notNull().default(false),
  licensee: text("licensee"),
  installationId: text("installation_id").notNull(),
  // Ed25519 signature of the license key, verified before the row was written.
  signature: text("signature"),
  issuedAt: timestamp("issued_at", { withTimezone: true }),
  // The update terms of the key (0.4.5, ee/licensing entitlement.ts): the major version
  // series it covers without an update period (null: "1", every key issued before), the
  // last day of its update period (null: none), and the id of the vendor key it was
  // signed with (null: the original one). Rows are never rewritten: every installed key
  // stays as the history, the active one is the key in effect.
  series: text("series"),
  updatesUntil: date("updates_until", { mode: "string" }),
  signingKeyId: text("signing_key_id"),
  // The licence a key belongs to over its upgrades and which upgrade it is (0.6.0): a key of a
  // licence with a lower revision than one installed before is refused.
  licenseId: text("license_id"),
  revision: integer("revision"),
  // The currently applied license row.
  active: boolean("active").notNull().default(true),
  ...timestamps(),
});

export type MailConfig =
  | {
      transport: "smtp";
      host: string;
      port: number;
      security: "starttls" | "implicit" | "none";
      from: string;
      username?: string;
      // Further From addresses branding may use (0.5.0): exact addresses or `@domain`. The
      // configured `from` is always allowed.
      allowedSenders?: string[];
    }
  | {
      transport: "graph";
      // Sender mailbox in the tenant (Graph sendMail as app).
      sender: string;
      // Entra tenant of the sender mailbox; falls back to GRAPH_MAIL_TENANT_ID when absent.
      tenantId?: string;
      // Which app registration sends: the operator's own one for notifications
      // (`own`, its credential sealed as the installation secret `mail_graph_app`)
      // or the backup app registration (`backup`, the default when absent).
      app?: "backup" | "own";
      // The own app's public facts (never its secret or certificate).
      clientId?: string;
      credentialKind?: "secret" | "certificate";
    }
  | {
      transport: "google";
      // Sender mailbox in the Workspace domain the service account impersonates.
      sender: string;
      // Public facts of the service account; its key is sealed as the
      // installation secret `mail_google_key`.
      serviceAccountEmail: string;
      clientId: string;
    };

/**
 * An episode of the mail transport failing as a whole (0.5.0): not configured, the login refused,
 * the server unreachable, a token that cannot be had. One `notification.delivery_failed` alert per
 * episode (`alertedAt`); the next successful send clears it.
 */
export type MailFailureState = {
  since: string;
  reason: string;
  detail: string | null;
  alertedAt: string | null;
  failedDeliveries: number;
};

/** One release as the update check keeps it (docs/ARCHITECTURE.md, Updates). */
export type StoredUpdateRelease = {
  /** `1.2.3` or `1.2.3-rc.1`, without the `v`. */
  version: string;
  /** The tag as published. */
  tag: string;
  name: string | null;
  publishedAt: string | null;
  url: string | null;
  prerelease: boolean;
  /** Release notes as Markdown source, cut to a fixed length. */
  notes: string | null;
  notesTruncated: boolean;
  /** Image digests the release published for its images (`lab`: the recovery lab's). */
  digests: { app?: string; web?: string; lab?: string; store?: string };
  /**
   * The release date its images carry (the `released:` line of the notes, 0.4.5), ISO-8601
   * UTC; null or absent for releases that publish none (and checks stored before 0.4.5).
   */
  releasedAt?: string | null;
};

/**
 * The cached result of the last update check. A failed check keeps the
 * releases of the last good one (`lastOkAt` says when that was) and adds the
 * reason. `source` and `channel` record what was checked, so a change of
 * either invalidates the cache.
 */
/**
 * An update planned for an exact time (0.4.2, docs/UPDATING.md "At a chosen time"): the api
 * keeps it here and hands it to the updater `leadSeconds` before `startsAt` (as if confirmed
 * then), so nothing pauses before. `at` is the wall-clock time as chosen, in `timeZone`.
 */
export type PlannedUpdate = {
  version: string;
  startsAt: string;
  leadSeconds: number;
  jobs: "wait" | "drain" | "interrupt";
  at: { date: string; time: string };
  timeZone: string;
  requestedBy: { userId: string | null; label: string; ip: string | null };
  plannedAt: string;
};

export type StoredUpdateCheck = {
  source: string;
  channel: "stable" | "beta";
  state: "ok" | "failed";
  checkedAt: string;
  lastOkAt: string | null;
  releases: StoredUpdateRelease[];
  error: {
    code: string;
    status: number | null;
    retryAt: string | null;
    detail: string | null;
  } | null;
};

/**
 * The installation's settings of file share backup (docs/FILESHARES.md 7.4). Every field is
 * optional; a missing one takes its documented default (@restow/core `fileShareSettingsOf`),
 * and the mounter's own caps win over larger values.
 */
export type FileShareInstallationSettings = {
  /** Concurrent runner containers, 1 .. RESTOW_MOUNTER_MAX_RUNNERS (default 2). */
  maxConcurrentRunners?: number;
  /** Memory limit of a runner container in MiB (default 2048). */
  runnerMemoryMiB?: number;
  /** GOMEMLIMIT as a share of `runnerMemoryMiB`, 50 .. 90 percent (default 80). */
  goMemLimitPercent?: number;
  /** The longest a run may take, 1 .. 336 hours (default 72). */
  maxRunHours?: number;
  /** restic's read concurrency when a job sets none, 1 .. 16 (default 4). */
  defaultReadConcurrency?: number;
  /** Tenant admins may add shares on loopback and private addresses (default false). */
  tenantsMayUsePrivateNetworks?: boolean;
  /** What a new share gets as its budget in GiB; 0 = none (default). */
  defaultShareQuotaGib?: number;
  /** The budget of all shares of a tenant together in GiB; 0 = none (default). */
  tenantShareQuotaGib?: number;
  /** Per tenant: its own budget of all its shares in GiB, overriding `tenantShareQuotaGib`. */
  tenantShareQuotaGibByTenant?: Record<string, number>;
  /** Search and version history (8.5). */
  catalog?: { enabled?: boolean; maxEntriesPerShare?: number };
};

/**
 * The low disk space warning (docs/DATABASE.md, "Disk space"): per watched disk
 * (`database`: the file system under PostgreSQL's data, `repository`: the one under
 * the installation's local default repository), whether it was last seen low and
 * when that was reported. A warning is raised once when a disk becomes low, not on
 * every check, and again only after it recovered in between.
 */
export type DiskAlertEntry = {
  low: boolean;
  /** When the disk was first seen low in this episode; null while it is not low. */
  since: string | null;
  /** When the warning for this episode went out; null when none did. */
  notifiedAt: string | null;
  /** Free and total bytes at the last check. */
  freeBytes?: number;
  totalBytes?: number;
  /**
   * The free space at most once an hour over the last two weeks, oldest first (the system disk
   * only, release 0.4.5): the trend the dashboard shows next to a repository on that disk.
   */
  samples?: { at: string; freeBytes: number }[];
};
/**
 * The emergency disk reserve (#98, apps/api features/updates/disk-reserve.ts): the release and
 * the recreation that were announced, by the time the reserve's marker gives for them (a release
 * while the database was down is announced once it is back).
 */
export type DiskReserveAlertEntry = {
  /** `releasedAt` of the release that went out as `installation.disk_reserve_released`. */
  releasedAt: string | null;
  /** `restoredAt` of the recreation that went out as `installation.disk_reserve_restored`. */
  restoredAt: string | null;
};
export type DiskAlertState = Partial<
  Record<"database" | "repository" | "system", DiskAlertEntry>
> & { reserve?: DiskReserveAlertEntry };

/**
 * The last expiry reminder of a Microsoft 365 app credential (0.4.7, @restow/core
 * entra/expiry.ts): for which date, which stage, when. One reminder per stage and date; a mark
 * for another date counts as none, so a new secret or certificate starts over. The per-source
 * mark of the same shape lives in `sources.config.ownApp.expiryAlert`.
 */
export interface AppSecretAlertEntry {
  /** The credential's end the reminder was about (ISO 8601). */
  expiresAt: string;
  stage: "soon30" | "soon7" | "expired";
  /** When it went out (ISO 8601). */
  at: string;
  /**
   * The registration it was about (0.4.7): its client ID and where it came from
   * (`environment` or `database`). Another registration with the same date starts over; a mark
   * without them (written before they were kept) counts as the current one's.
   */
  clientId?: string;
  source?: string;
}
/** `settings.app_secret_alerts`: the central backup app registration's reminder. */
export interface AppSecretAlertState {
  central?: AppSecretAlertEntry;
}

/**
 * Single-row installation configuration written by the setup wizard in one
 * transaction together with the first provider admin. `setupCompletedAt` is the
 * one-way lock of the public wizard: once set it is never cleared, whatever
 * happens to accounts or roles later (lost admins are recovered from the command
 * line, never through the wizard). `passkeyReady` reflects the ongoing check that
 * the domain is cleanly connected (HTTPS, valid cert, matching origin) before
 * passkeys are offered; otherwise the emergency password + TOTP path applies.
 * Secrets in `mailConfig` (e.g. SMTP password) are NOT stored here — only in the
 * encrypted secret store. `singleton` is a unique flag keeping this table to one row.
 */
/**
 * The modules of the installation (0.5.0): what it protects, as the setup wizard asks and
 * Installation > Modules changes later (apps/api features/settings/modules.ts has the list).
 * Only the ids of the modules switched off are stored, so an installation from an earlier release
 * (`{}`) shows every module, and so does a module a later release adds. Switching a module off
 * only hides its place in the web interface; nothing is deleted, stopped or refused.
 */
export type InstallationModules = {
  /** Ids of the modules switched off; an id this release does not know is ignored. */
  hidden?: string[];
};

/**
 * The provider's own prices, per month (0.4.7): per gigabyte or terabyte of stored backups (the
 * deduplicated, compressed bytes on the repositories) and per protected mailbox (the counting
 * rule of the usage figures). A price left out is not shown.
 */
export interface PricingSettings {
  /** ISO 4217 code; EUR when left out. */
  currency?: string;
  storagePrice?: number | null;
  /** The unit `storagePrice` is per: decimal GB (10^9 bytes) or TB (10^12 bytes). */
  storageUnit?: "GB" | "TB";
  /**
   * How the stored bytes are counted before the price applies (0.4.9): exactly, or rounded up to
   * the next full 100 GB or TB (decimal units). `exact` when left out.
   */
  storageBilling?: "exact" | "block_100gb" | "block_1tb";
  mailboxPrice?: number | null;
  /**
   * Per protected unit and month (0.5.0), besides the mailboxes: a server or a client (agent
   * machines by their profile), a Proxmox VE VM or container, a file share. The counting rule of
   * each is apps/api usage/units.ts. Left out or null: the line is not billed.
   */
  serverPrice?: number | null;
  clientPrice?: number | null;
  vmPrice?: number | null;
  containerPrice?: number | null;
  fileSharePrice?: number | null;
}

/** The installation default's write-once finding (@restow/core storage/write-once.ts). */
/**
 * What the worker knows of the recovery lab (docs/BAREMETAL.md 12.3): the last time it asked for a
 * probe, its version and whether `/dev/kvm` works there. A lab without KVM runs no probe.
 */
export type RecoveryLabState = {
  seenAt: string;
  version: string;
  kvm: boolean;
};

export type DefaultStorageWriteOnce = {
  /** `describeStorageLocation` of the location that was probed. */
  location: string;
  writeOnce: boolean;
  refused: ("overwrite" | "delete")[];
  code: string | null;
  checkedAt: string;
};

export const settings = pgTable(
  "settings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Always true; the unique index keeps exactly one settings row.
    singleton: boolean("singleton").notNull().default(true),
    operatingMode: operatingModeEnum("operating_mode"),
    // Origin only, e.g. https://restow.example.com.
    publicUrl: text("public_url"),
    passkeyReady: boolean("passkey_ready").notNull().default(false),
    mailTransport: mailTransportEnum("mail_transport"),
    mailConfig: jsonb("mail_config").$type<MailConfig>(),
    // The operator marked the notification mail as not needed ("Start" checklist, docs/ARCHITECTURE.md):
    // a configured transport that nobody wants tested no longer keeps the checklist open. An
    // installation without a transport needs no mark; its checklist item counts as not needed already.
    mailNotNeeded: boolean("mail_not_needed").notNull().default(false),
    // When the setup wizard finished; null only on a fresh installation.
    setupCompletedAt: timestamp("setup_completed_at", { withTimezone: true }),
    // Operator responsibility notice (the first wizard step, shown once to the
    // provider admin of an installation that predates it). Version of the text
    // that was accepted, when, and from which client address. All null until
    // accepted; a newer text version asks again. The IP is null when it is
    // unknown (behind no proxy header) and in demo mode, which stores none.
    disclaimerVersion: text("disclaimer_version"),
    disclaimerAcceptedAt: timestamp("disclaimer_accepted_at", { withTimezone: true }),
    disclaimerAcceptedIp: text("disclaimer_accepted_ip"),
    // Update check (docs/ARCHITECTURE.md, Updates). Off until an administrator
    // turns it on; the daily check only reads the release list of the source.
    // A null `updateSourceUrl` is the default source (the public releases of
    // the project). The access token for a private source is NOT stored here:
    // it lives in the encrypted secret store (kind `update_source_token`).
    updateCheckEnabled: boolean("update_check_enabled").notNull().default(false),
    updateSourceUrl: text("update_source_url"),
    updateChannel: updateChannelEnum("update_channel").notNull().default("stable"),
    // The cached result of the last check; null before the first one.
    updateCheck: jsonb("update_check").$type<StoredUpdateCheck>(),
    // The newest version an "update available" alert was raised for: one alert per version.
    updateNotifiedVersion: text("update_notified_version"),
    // The last updater journal entry written to the audit log (ids sort chronologically).
    updateAuditCursor: text("update_audit_cursor"),
    // The installation's IANA time zone (0.4.2, docs/UPDATING.md "The installation's time zone"),
    // chosen in the setup wizard or under Installation > Server. Null defers to `RESTOW_TIME_ZONE`,
    // then `TZ`, then Europe/Berlin (@restow/core `resolveInstallationTimeZone`).
    timeZone: text("time_zone"),
    // An update planned for an exact time, until it is handed to the updater (or cancelled).
    plannedUpdate: jsonb("planned_update").$type<PlannedUpdate>(),
    // File share backup (docs/FILESHARES.md 7.4); `{}` takes every default.
    fileShareSettings: jsonb("file_share_settings")
      .$type<FileShareInstallationSettings>()
      .notNull()
      .default({}),
    // The low disk space warning per watched disk (see DiskAlertState); `{}` before the first check.
    diskAlerts: jsonb("disk_alerts").$type<DiskAlertState>().notNull().default({}),
    // The thresholds of the ransomware detection (docs/RANSOMWARE.md) an owner changed; `{}`
    // takes every default (@restow/core `resolveRansomwareSettings`).
    ransomwareDetection: jsonb("ransomware_detection")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    // The installation's agent policy for servers and clients (docs/AGENT.md, "Richtlinien"): its
    // settings and the ones it locks for every tenant and job. `{}` sets nothing, which is what the
    // agents did before policies existed (@restow/core endpoints/agent-policy.ts).
    agentPolicy: jsonb("agent_policy").$type<GlobalAgentPolicyRecord>().notNull().default({}),
    // The write-once finding of the installation default's newest probe (docs/STORAGE.md,
    // "Write-once storage"), with the location it was found on: it applies only while the
    // default still describes that location. Null until the default was probed with 0.5.0.
    defaultStorageWriteOnce: jsonb("default_storage_write_once").$type<DefaultStorageWriteOnce>(),
    // Proxmox VE backups (docs/PVE.md): `{}` takes every default (PveInstallationSettings).
    pveSettings: jsonb("pve_settings").$type<PveInstallationSettings>().notNull().default({}),
    // The space backups keep free on a storage target (#99, @restow/core `RunSpaceOverride`):
    // the installation's default over the built-in one (5 %, at least 20 GiB, at most 500 GiB),
    // and the whole rule on the installation's default target. `{}` takes the built-in default.
    runSpaceRule: jsonb("run_space_rule").$type<Record<string, unknown>>().notNull().default({}),
    // What the provider charges its customers (0.4.7, PricingSettings): only a figure on the
    // tenant overview to keep an eye on; nothing bills or enforces it. `{}` sets no price.
    pricing: jsonb("pricing").$type<PricingSettings>().notNull().default({}),
    // The expiry reminders sent for the central app registration's secret or certificate
    // (apps/api features/updates/secret-watch.ts, see AppSecretAlertState); `{}` before the first.
    appSecretAlerts: jsonb("app_secret_alerts").$type<AppSecretAlertState>().notNull().default({}),
    // The mail transport's failure episode (0.5.0, MailFailureState); null while it works.
    mailFailure: jsonb("mail_failure").$type<MailFailureState>(),
    // The modules of the installation the web interface hides (0.5.0, InstallationModules); `{}`
    // hides none, which is what every installation showed before modules existed.
    modules: jsonb("modules").$type<InstallationModules>().notNull().default({}),
    // The recovery lab of the boot probe (docs/BAREMETAL.md 12.3), as it last asked the worker for
    // work: when, its version and whether it has KVM. Null until a lab asked once.
    recoveryLab: jsonb("recovery_lab").$type<RecoveryLabState>(),
    ...timestamps(),
  },
  (t) => [uniqueIndex("settings_singleton_uq").on(t.singleton)],
);

/** The three process roles of the one Restow image (docs/ARCHITECTURE.md). */
export const serviceRoleEnum = pgEnum("service_role", ["api", "worker", "scheduler"]);

/**
 * What a process reports next to its beat. Free-form beyond the documented
 * keys, and never a secret, a connection string or an IP address.
 */
export type ServiceHeartbeatDetails = {
  // What the process is doing right now: worker `running` or `stopping`, scheduler
  // `leader`, `standby` or `stopping`.
  state?: string;
  // scheduler: whether this instance currently holds the leader lock.
  leader?: boolean;
  // worker: the queues this instance consumes.
  queues?: string[];
  // worker: its host's CPUs, load and memory, and the places it offers to backups, restores
  // and checks together (apps/worker host-metrics.ts), for the capacity map.
  host?: {
    cpus: number;
    /** The CPUs' busy share since the previous heartbeat, 0 to 100 (0.6.3); absent on the first. */
    cpuBusy?: number;
    load1: number;
    memTotal: number;
    memAvailable: number;
  };
  concurrency?: number;
  [key: string]: unknown;
};

/** Name of the constraint that keeps IP addresses out of `service_heartbeats.hostname`. */
export const SERVICE_HEARTBEAT_HOSTNAME_CHECK = "service_heartbeats_hostname_not_ip";

/**
 * Liveness of the running api, worker and scheduler processes: each instance
 * upserts its row (by `instance_id`) on a fixed interval and removes it on a
 * graceful shutdown, so `/readyz` and the system health view can tell a
 * stalled queue from an absent worker. Installation-level, no tenant data and
 * therefore no Row Level Security; the installation role alone reads and
 * writes it (packages/db roles.ts `TABLE_ACCESS`).
 *
 * `hostname` identifies the machine or container for the operator. It is never
 * an IP address: the check constraint refuses IPv4 and IPv6 literals, so a
 * writer stores null when the host has no name.
 */
export const serviceHeartbeats = pgTable(
  "service_heartbeats",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    role: serviceRoleEnum("role").notNull(),
    // Stable for the lifetime of one process (random per start).
    instanceId: text("instance_id").notNull(),
    // The Restow version the process runs (package version or image tag).
    version: text("version").notNull(),
    hostname: text("hostname"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    beatAt: timestamp("beat_at", { withTimezone: true }).notNull().defaultNow(),
    details: jsonb("details").$type<ServiceHeartbeatDetails>().notNull().default({}),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex("service_heartbeats_instance_uq").on(t.instanceId),
    index("service_heartbeats_role_beat_idx").on(t.role, t.beatAt),
    // No dotted IPv4 literal, and no colon: every IPv6 literal has one, no host name does.
    check(
      SERVICE_HEARTBEAT_HOSTNAME_CHECK,
      sql`${t.hostname} !~ '^[0-9]{1,3}([.][0-9]{1,3}){3}$' AND strpos(${t.hostname}, ':') = 0`,
    ),
  ],
);

/** Name of the constraint that keeps `restart_requests.reason` a translation key. */
export const RESTART_REQUEST_REASON_CHECK = "restart_requests_reason_key";

/**
 * Services that need a manual restart, and why: a process records a row when
 * something it changed (or found) takes effect only after that service started
 * again, and the service removes the rows recorded before its own start when it
 * starts (restart-requests.ts). The installation administrators see the open
 * rows on the Updates tab, with the command to run and, where the updater runs,
 * a button that asks it to restart exactly that service.
 *
 * `reason` is a translation key (`updates:restart.reasons.<reason>`), never
 * prose, so the check constraint keeps it to a short lower-case identifier.
 * One row per service and reason: recording the same reason again moves its
 * time forward. Installation-level, no tenant data and therefore no Row Level
 * Security; the installation role alone reads and writes it.
 */
export const restartRequests = pgTable(
  "restart_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    service: serviceRoleEnum("service").notNull(),
    reason: text("reason").notNull(),
    // The database clock, compared with the database clock at the service's next start.
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull().defaultNow(),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex("restart_requests_service_reason_uq").on(t.service, t.reason),
    check(RESTART_REQUEST_REASON_CHECK, sql`${t.reason} ~ '^[a-z][a-z0-9_]{0,63}$'`),
  ],
);

export type License = typeof license.$inferSelect;
export type NewLicense = typeof license.$inferInsert;
export type Settings = typeof settings.$inferSelect;
export type NewSettings = typeof settings.$inferInsert;
export type Edition = (typeof editionEnum.enumValues)[number];
export type ServiceHeartbeat = typeof serviceHeartbeats.$inferSelect;
export type NewServiceHeartbeat = typeof serviceHeartbeats.$inferInsert;
export type ServiceRole = (typeof serviceRoleEnum.enumValues)[number];
export type RestartRequest = typeof restartRequests.$inferSelect;
