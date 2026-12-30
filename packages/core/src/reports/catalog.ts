/**
 * What reports and notifications can react to and contain
 * (docs/ARCHITECTURE.md, Reports and notifications). The event names are the
 * ones the worker writes to the in-app notifications as well, so the bell,
 * the rules and the delivery log speak the same language. The UI and the
 * mail texts translate them (packages/i18n, namespace `reports`).
 */

/** Events the product raises. Each one belongs to a group the rule editor shows together. */
export const REPORT_EVENTS = [
  "backup.failed",
  "backup.overdue",
  "backup.succeeded",
  "backup.suspicious",
  "backup.unusual_change",
  "backup.suspicious_hold",
  "restore.failed",
  "restore.completed",
  "archive.failed",
  "directory.failed",
  "object.inactive",
  "object.inactive_many",
  "verify.red",
  "verify.yellow",
  "verify.recovered",
  "verify.completed",
  "boot_test.failed",
  "boot_test.unproven",
  "boot_test.skipped",
  "scrub.corrupt",
  "scrub.repaired",
  "endpoint.stale",
  "endpoint.suspicious_snapshot",
  "endpoint.storage_quota",
  "endpoint.repository_locked",
  "endpoint.recovery.started",
  "endpoint.recovery_code.rejected",
  "endpoint.rebound",
  "endpoint.recovery.failed",
  "baremetal.red",
  "baremetal.recovered",
  "baremetal.overdue",
  "endpoint.sql_red",
  "endpoint.sql_recovered",
  "endpoint.sql_overdue",
  "database.unreachable",
  "database.reachable",
  "endpoint.backups_deletion_scheduled",
  "endpoint.backups_deleted",
  "file_share.storage_quota",
  "file_share.repository_locked",
  "backup.unusually_large",
  "backup.unusually_large_notice",
  "storage.copy_behind",
  "storage.node_alert",
  "storage.drill_alert",
  "source.app_secret_expiring",
  "update.available",
  "installation.disk_low",
  "installation.disk_reserve_released",
  "installation.disk_reserve_restored",
  "installation.app_secret_expiring",
  "installation.restore_mode",
  "installation.key_mirror_conflict",
  "notification.delivery_failed",
] as const;

export type ReportEvent = (typeof REPORT_EVENTS)[number];

export type ReportEventLevel = "info" | "warning" | "error";

/**
 * The events of the signed webhook stream (`X-Restow-Event`), sent with their own payload to
 * every webhook that has them in its event list (apps/api lib/webhooks.ts, apps/worker
 * handlers/webhooks.ts). Their names are a public contract and never change; each one carries
 * one or more events of the catalog, see `webhookEvent` below and {@link webhookEventRow}.
 */
export type WebhookEvent = "job.failed" | "job.completed" | "verify.completed";

export interface ReportEventInfo {
  readonly group: "jobs" | "recoverability" | "storage" | "system";
  readonly level: ReportEventLevel;
  /**
   * The webhook stream event that also carries this event, when there is one: a webhook that
   * subscribed to it gets that payload for this event as long as its column has the event on.
   */
  readonly webhookEvent?: WebhookEvent;
  /**
   * A security or data-loss event (0.5.0): always sent at once (never held for a digest),
   * always delivered to the provider's mandatory recipients (the floor) whatever their column
   * says, and always written to the bell, whose column cannot switch it off.
   */
  readonly critical?: true;
}

export const REPORT_EVENT_INFO: Readonly<Record<ReportEvent, ReportEventInfo>> = {
  // Any failed run of the webhook stream that is no restore, archive or directory sync counts
  // as a failed backup there (webhookEventRow).
  "backup.failed": { group: "jobs", level: "error", webhookEvent: "job.failed" },
  // No successful backup of a mailbox, OneDrive, IMAP account, server or client for longer than
  // its jobs' schedules allow (twice the longest planned gap; apps/worker overdue.ts).
  "backup.overdue": { group: "jobs", level: "warning" },
  // A backup run finished. On the webhook stream it is `job.completed`, the name that event had
  // before the catalog knew it (an alias, never renamed on the wire): every finished run that is
  // no restore counts as one there.
  "backup.succeeded": { group: "jobs", level: "info", webhookEvent: "job.completed" },
  // What a backup saw looks like ransomware at work (docs/RANSOMWARE.md): mass changes far above
  // the object's baseline, mass deletions or extension renames, known ransomware extensions or
  // ransom notes, sampled files that look encrypted. Once per object and episode.
  "backup.suspicious": { group: "recoverability", level: "error", critical: true },
  // 0.5.4: a backup changed far more than the object usually does, without any sign of what
  // ransomware does to content (no encrypted-looking samples, known extensions, notes, renames,
  // mass deletions or incompressible data): a backlog, a migration or a large upload look the
  // same. A warning without a retention hold, once per object and episode.
  "backup.unusual_change": { group: "recoverability", level: "warning" },
  // Retention of an object with a suspicious restore point is still paused after
  // `retentionHold.reminderDays` (14), and every that many days after: nobody resolved it.
  "backup.suspicious_hold": { group: "recoverability", level: "warning" },
  "restore.failed": { group: "jobs", level: "error", webhookEvent: "job.failed" },
  "restore.completed": { group: "jobs", level: "info", webhookEvent: "job.completed" },
  "archive.failed": { group: "jobs", level: "error", webhookEvent: "job.failed" },
  "directory.failed": { group: "jobs", level: "warning", webhookEvent: "job.failed" },
  // Restow stopped backing up an object because the source says it is gone, disabled,
  // unlicensed or locked (core directory/inactive.ts): once per object and transition, until an
  // admin confirms it ("Yes, intended"). A notice; apps/worker inactive-notices.ts.
  "object.inactive": { group: "jobs", level: "info" },
  // The same for many objects of a tenant at once (more than 10, or more than 20% of its active
  // objects in one sync or day): one warning instead of a notice per object, since a mass change
  // at the source (licences removed, a wrong sync scope) is worth a look before confirming.
  "object.inactive_many": { group: "jobs", level: "warning" },
  "verify.red": { group: "recoverability", level: "error", critical: true },
  "verify.yellow": { group: "recoverability", level: "warning" },
  "verify.recovered": { group: "recoverability", level: "info" },
  // A restore check finished, whatever its rating (the same name on the webhook stream).
  "verify.completed": {
    group: "recoverability",
    level: "info",
    webhookEvent: "verify.completed",
  },
  // A boot test of a Proxmox VE restore point failed: the restore, the start or the boot of the
  // temporary guest did not work (docs/PVE.md, "Boot test").
  "boot_test.failed": { group: "recoverability", level: "error" },
  // A boot test's temporary VM started and kept running, but its QEMU guest agent never
  // answered: no proof that the system inside works.
  "boot_test.unproven": { group: "recoverability", level: "warning" },
  // A guest's job boot-tests it, but no boot test came to a result for longer than its schedule
  // allows (two days after every backup, eight weekly): each was skipped or could not be carried
  // out. Once per guest until a boot test comes to a result again.
  "boot_test.skipped": { group: "recoverability", level: "warning" },
  "scrub.corrupt": { group: "storage", level: "error", critical: true },
  "scrub.repaired": { group: "storage", level: "info" },
  // An endpoint (server or client, docs/AGENT.md) went silent or missed its backups.
  "endpoint.stale": { group: "jobs", level: "warning" },
  // A snapshot no backup run reported, or one dated in the future, appeared in an endpoint's
  // repository: retention leaves it alone, and the machine may be compromised.
  "endpoint.suspicious_snapshot": { group: "storage", level: "error", critical: true },
  // An endpoint's repository (or all of a tenant's) reached 90 % of its storage budget, or
  // an upload was refused because the budget is used up.
  "endpoint.storage_quota": { group: "storage", level: "warning" },
  // Retention and checks of an endpoint's repository kept finding it locked.
  "endpoint.repository_locked": { group: "jobs", level: "warning" },
  // Bare metal recovery (docs/BAREMETAL.md 12.6), security events the tenant's admins hear of at
  // once: a recovery code was redeemed (a session waits for release or reads the backups), a code
  // that is expired, used or revoked was tried (a sign of theft), a machine got a new agent secret
  // through a rebind token (the previous installation lost its access).
  "endpoint.recovery.started": { group: "recoverability", level: "error" },
  "endpoint.recovery_code.rejected": { group: "recoverability", level: "error" },
  "endpoint.rebound": { group: "recoverability", level: "error" },
  // A bare metal recovery ended as failed: reported so by the ISO, not released within 30 minutes,
  // or silent past its expiry.
  "endpoint.recovery.failed": { group: "recoverability", level: "error" },
  // Bare metal (docs/BAREMETAL.md 12.6): stage 1 or the boot probe rated a machine red (once per
  // episode), a red one is no longer red, or its green boot probe is older than 8 days (once).
  "baremetal.red": { group: "recoverability", level: "error" },
  "baremetal.recovered": { group: "recoverability", level: "info" },
  "baremetal.overdue": { group: "recoverability", level: "warning" },
  // The check of a SQL Server database restored from the repository found damage (CHECKDB, a
  // damaged backup, another SHA-256), a red database is green again, or no check of a backed-up
  // database was green for more than 8 days (W2a, docs/BAREMETAL-WINDOWS.md 5.1.7). Once each.
  "endpoint.sql_red": { group: "jobs", level: "error" },
  "endpoint.sql_recovered": { group: "jobs", level: "info" },
  "endpoint.sql_overdue": { group: "jobs", level: "warning" },
  // The module "Databases" (0.6.0, docs/DATABASES.md 2.4, 8): three health checks of a database
  // connection failed in a row (not reachable, the sign-in refused, another instance or
  // certificate), and the first good check after that episode. Once each per episode. Not
  // critical: reachability is no rating, the backups that exist stay good.
  "database.unreachable": { group: "jobs", level: "warning" },
  "database.reachable": { group: "jobs", level: "info" },
  // A provider owner asked to delete every backup of a revoked machine (0.5.0, apps/api
  // features/endpoints/removal.ts): they go in seven days unless someone cancels. Critical, so
  // the provider's mandatory recipients learn of it at once and can still stop it.
  "endpoint.backups_deletion_scheduled": { group: "storage", level: "warning", critical: true },
  // ... and the worker deleted them (apps/worker endpoints/removal.ts).
  "endpoint.backups_deleted": { group: "storage", level: "info" },
  // A file share's repository (or all of a tenant's shares) reached 80 % of its storage budget,
  // or the budget is used up and new backups are refused (docs/FILESHARES.md 7.4).
  "file_share.storage_quota": { group: "storage", level: "warning" },
  // Retention and checks of a file share's repository kept finding it locked.
  "file_share.repository_locked": { group: "jobs", level: "warning" },
  // A backup run would have added far more than its object usually does, or left its storage
  // target too little free space: the size and space guard held it before it filled the storage
  // (0.5.0, #99; @restow/db run-size.ts). Once per hold; every later run of the object waits for
  // an administrator. Critical: backups of the object stop until someone decides.
  "backup.unusually_large": { group: "storage", level: "warning", critical: true },
  // A backup run passed its size limit and went on: the size check of its object is in `warn`
  // mode, the default (#99, maintainer decision). Once per run. Not critical: nothing stopped,
  // the administrator decides whether the run's object should hold such runs from now on.
  "backup.unusually_large_notice": { group: "storage", level: "warning" },
  // The copy of a restic repository (a container's, a machine's or a file share's) on a copy
  // target is more than two days behind, or its copying keeps failing (0.5.0, apps/worker
  // repository-copies): once per repository, copy target and episode. Not critical: the primary
  // still holds every backup.
  "storage.copy_behind": { group: "storage", level: "warning" },
  // A storage node reports something new (0.7.0, docs/STORAGE-NODE.md 11; apps/worker
  // storage-nodes.ts): it does not answer, its status does not verify, its space runs short, its
  // clock jumped or differs, certificates were refused. `details.code` names it; once per
  // finding and episode. The level of the row is the finding's (an unreachable node is an error).
  "storage.node_alert": { group: "storage", level: "warning" },
  // An emergency drill of a storage target failed or could not be made (0.7.0,
  // docs/STORAGE-NODE.md 13; apps/worker storage-drills.ts): a storage node did not refuse the
  // weekly delete attempt, or a restore point did not read from a primary or a copy without the
  // server. `details.code` (`drill_failed`, `drill_error`) and `details.drill` name it; a failure
  // every time, a drill that could not be made once per episode. The row's level is an error for
  // a failure.
  "storage.drill_alert": { group: "storage", level: "warning" },
  // The client secret (or certificate) of a Microsoft 365 source's own app registration ends
  // within 30 days, within 7, or has ended (entra/expiry.ts; apps/worker source-app-expiry.ts):
  // once per stage and date, `details.stage` names it. A tenant event in `jobs`, so the tenant's
  // own administrators see it; the bell row is an error once it has ended.
  "source.app_secret_expiring": { group: "jobs", level: "warning" },
  "update.available": { group: "system", level: "info" },
  // The disk under the database or under the installation's local default repository runs low
  // (apps/api features/updates/disk-watch.ts, docs/DATABASE.md "Disk space"): once per episode.
  "installation.disk_low": { group: "system", level: "warning", critical: true },
  // The emergency disk reserve was freed because the disk under the data volume was almost full
  // (0.5.0, #98; apps/api features/updates/disk-reserve.ts): once per release, also one the
  // container's start made while the database was down. Critical: the next step is the operator's.
  "installation.disk_reserve_released": { group: "system", level: "error", critical: true },
  // ... and written again once the disk had room (once per recreation).
  "installation.disk_reserve_restored": { group: "system", level: "info" },
  // The same for the central backup app registration (Settings, Microsoft 365, or the
  // environment): apps/api features/updates/secret-watch.ts, once per stage and date.
  "installation.app_secret_expiring": { group: "system", level: "warning" },
  // Restore mode came on by itself: a storage target shows progress the database does not have
  // (a database dump was restored). Nothing is deleted until a provider owner ends it
  // (docs/STORAGE.md, "Restore mode and progress markers"); once per restore mode.
  "installation.restore_mode": { group: "system", level: "error" },
  // A wrapped tenant key in storage differs from the database's under the same version: never
  // overwritten, reported once per stored content (apps/worker handlers/framework.ts).
  "installation.key_mirror_conflict": { group: "system", level: "error" },
  // A notification could not be delivered (0.5.0, docs/NOTIFICATIONS.md): a mail the transport
  // refused or that failed after every retry, a mail transport that is down, a webhook that keeps
  // failing. Raised once per episode, through every channel but the one that failed; it always
  // reaches the bell and the provider's mandatory recipients, and is never held for a digest.
  "notification.delivery_failed": { group: "system", level: "error" },
};

/** The event of a failed delivery (see {@link REPORT_EVENT_INFO}). */
export const DELIVERY_FAILED_EVENT = "notification.delivery_failed" satisfies ReportEvent;

/** The security and data-loss events ({@link ReportEventInfo.critical}), in catalog order. */
export const CRITICAL_REPORT_EVENTS: readonly ReportEvent[] = REPORT_EVENTS.filter(
  (event) => REPORT_EVENT_INFO[event].critical === true,
);

export function isCriticalReportEvent(event: string): boolean {
  return (CRITICAL_REPORT_EVENTS as readonly string[]).includes(event);
}

/**
 * The events the floor (the provider's owners and mandatory recipients) always gets and the bell
 * always shows: the critical ones and the failed delivery. They are always sent at once.
 */
export const FLOOR_REPORT_EVENTS: readonly ReportEvent[] = [
  ...CRITICAL_REPORT_EVENTS,
  DELIVERY_FAILED_EVENT,
];

export function isFloorReportEvent(event: string): boolean {
  return (FLOOR_REPORT_EVENTS as readonly string[]).includes(event);
}

/**
 * The events whose mail must not wait a minute (0.5.2): signs of an attack or of a stolen recovery
 * code, the freed disk reserve, a failed delivery. Every other alert mail that goes out at once is
 * held briefly and bundled per recipient (rules.ts, ALERT_BUNDLE_HOLD_MINUTES); these skip the
 * hold and the spacing, and take the alerts already waiting for the same recipient along.
 */
export const URGENT_REPORT_EVENTS: readonly ReportEvent[] = [
  "backup.suspicious",
  "endpoint.suspicious_snapshot",
  "endpoint.recovery.started",
  "endpoint.recovery_code.rejected",
  "endpoint.rebound",
  "installation.disk_reserve_released",
  DELIVERY_FAILED_EVENT,
];

export function isUrgentReportEvent(event: string): boolean {
  return (URGENT_REPORT_EVENTS as readonly string[]).includes(event);
}

/**
 * Events about the installation, not about one tenant's data. They are raised
 * once for the whole installation and reach the rules of every tenant that
 * lists them, but only provider administrators may put them into a rule (a
 * tenant's own administrators are not told about the operator's updates).
 */
export const INSTALLATION_REPORT_EVENTS: readonly ReportEvent[] = [
  "update.available",
  "installation.disk_low",
  "installation.disk_reserve_released",
  "installation.disk_reserve_restored",
  "installation.app_secret_expiring",
  "installation.restore_mode",
  "installation.key_mirror_conflict",
];

export function isInstallationReportEvent(event: string): boolean {
  return (INSTALLATION_REPORT_EVENTS as readonly string[]).includes(event);
}

export function isReportEvent(value: string): value is ReportEvent {
  return (REPORT_EVENTS as readonly string[]).includes(value);
}

/**
 * Events every successful run raises. The bell writes them only when its column has them on
 * (a row per backup would bury everything else), and a channel that existed before they did
 * starts without them.
 */
export const ROUTINE_REPORT_EVENTS: readonly ReportEvent[] = [
  "backup.succeeded",
  "verify.completed",
];

// ---------------------------------------------------------------------------
// The webhook stream, derived from the catalog
// ---------------------------------------------------------------------------

/** The events a webhook can subscribe to, in catalog order: those some catalog event names. */
export const WEBHOOK_EVENTS: readonly [WebhookEvent, ...WebhookEvent[]] = [
  ...new Set(
    REPORT_EVENTS.flatMap((event) => {
      const wire = REPORT_EVENT_INFO[event].webhookEvent;
      return wire ? [wire] : [];
    }),
  ),
] as [WebhookEvent, ...WebhookEvent[]];

export function isWebhookEvent(value: string): value is WebhookEvent {
  return (WEBHOOK_EVENTS as readonly string[]).includes(value);
}

/** The catalog events `wire` carries. */
export function reportEventsOfWebhookEvent(wire: WebhookEvent): ReportEvent[] {
  return REPORT_EVENTS.filter((event) => REPORT_EVENT_INFO[event].webhookEvent === wire);
}

/**
 * The catalog event one delivery of the webhook stream is about, read from its payload: the
 * row of the matrix that decides whether a webhook gets it. `job.failed` and `job.completed`
 * go by the run's queue (`data.job.queue`): a restore (of a mailbox, a file share or a
 * machine) is a restore, an archive or directory sync is one of those, everything else counts
 * as a backup.
 */
export function webhookEventRow(wire: WebhookEvent, data: Record<string, unknown>): ReportEvent {
  if (wire === "verify.completed") {
    return "verify.completed";
  }
  const job = data.job;
  const queue =
    job !== null &&
    typeof job === "object" &&
    typeof (job as { queue?: unknown }).queue === "string"
      ? (job as { queue: string }).queue
      : "";
  const restore = queue === "restore" || queue.endsWith("restore");
  if (wire === "job.completed") {
    return restore ? "restore.completed" : "backup.succeeded";
  }
  return FAILED_JOB_EVENTS[queue] ?? (restore ? "restore.failed" : "backup.failed");
}

// ---------------------------------------------------------------------------
// Channels: which events each one gets
// ---------------------------------------------------------------------------

/** The quick choices of a channel's column: errors only, errors and warnings, everything. */
export type ChannelPreset = "errors" | "warnings" | "all";

const PRESET_LEVELS: Readonly<Record<ChannelPreset, readonly ReportEventLevel[]>> = {
  errors: ["error"],
  warnings: ["error", "warning"],
  all: ["error", "warning", "info"],
};

/** The events of `preset`, among `events` (the catalog by default). */
export function presetEvents(
  preset: ChannelPreset,
  events: readonly ReportEvent[] = REPORT_EVENTS,
): ReportEvent[] {
  const levels = PRESET_LEVELS[preset];
  return events.filter((event) => levels.includes(REPORT_EVENT_INFO[event].level));
}

/**
 * What the bell shows while a tenant never chose (`tenants.bell_events` null): every event but
 * the routine ones, exactly what it showed before it had a column.
 */
export const DEFAULT_BELL_EVENTS: readonly ReportEvent[] = REPORT_EVENTS.filter(
  (event) => !ROUTINE_REPORT_EVENTS.includes(event),
);

/**
 * The bell's column: what the tenant chose, or the default. Unknown names are dropped. The
 * critical events and the failed delivery are always on (0.5.0): nobody can switch them off.
 */
export function bellEventsOf(stored: readonly string[] | null | undefined): ReportEvent[] {
  return stored
    ? REPORT_EVENTS.filter((event) => stored.includes(event) || isFloorReportEvent(event))
    : [...DEFAULT_BELL_EVENTS];
}

/** The bell's events its column cannot switch off ({@link FLOOR_REPORT_EVENTS}). */
export const BELL_LOCKED_EVENTS: readonly ReportEvent[] = FLOOR_REPORT_EVENTS;

/** The catalog events of a stored event list, in catalog order (webhook and recipient lists). */
export function catalogEventsOf(stored: readonly string[]): ReportEvent[] {
  return REPORT_EVENTS.filter((event) => stored.includes(event));
}

/** The webhook stream events of a webhook's stored list. */
export function webhookEventsOf(stored: readonly string[]): WebhookEvent[] {
  return WEBHOOK_EVENTS.filter((event) => stored.includes(event));
}

/** Formats whose requests are chat messages (mirrors the `webhook_format` enum). */
const CHAT_FORMATS: readonly string[] = ["discord", "slack", "teams"];

/**
 * The event list a new webhook starts with: a chat webhook (Discord, Slack, Teams) gets errors
 * and warnings, so a successful run does not post to the channel; a signed JSON webhook gets
 * everything, as before the matrix. The webhook stream events those events name are subscribed.
 */
export function defaultWebhookEvents(format: string): string[] {
  const events = presetEvents(CHAT_FORMATS.includes(format) ? "warnings" : "all");
  return withWebhookStream(events, []);
}

/** `events` plus the webhook stream events that carry any of `added`, plus `keep`. */
function withWebhookStream(
  events: readonly ReportEvent[],
  keep: readonly WebhookEvent[],
  added: readonly ReportEvent[] = events,
): string[] {
  const wires = new Set<WebhookEvent>(keep);
  for (const event of added) {
    const wire = REPORT_EVENT_INFO[event].webhookEvent;
    if (wire) wires.add(wire);
  }
  return [...catalogEventsOf(events), ...WEBHOOK_EVENTS.filter((wire) => wires.has(wire))];
}

/**
 * A webhook's stored list after its column in the matrix changed to `next`. An event switched on
 * also subscribes the webhook stream event that carries it (ticking "Backup succeeded" makes the
 * posts come); a stream event stays subscribed while one of its events is on, and goes with the
 * last. Events left as they were change nothing, so a webhook that only rules send to does not
 * start getting the stream.
 */
export function webhookColumnUpdate(
  stored: readonly string[],
  next: readonly ReportEvent[],
): string[] {
  const before = catalogEventsOf(stored);
  const nextEvents = catalogEventsOf(next);
  const kept = webhookEventsOf(stored).filter((wire) =>
    nextEvents.some((event) => REPORT_EVENT_INFO[event].webhookEvent === wire),
  );
  const added = nextEvents.filter((event) => !before.includes(event));
  return withWebhookStream(nextEvents, kept, added);
}

/**
 * A webhook's stored list after its stream subscription was set to `wires` (the webhook API,
 * which speaks stream events): a newly subscribed stream event switches its catalog events on;
 * an unsubscribed one only stops the stream, the events stay on for the rules that send there.
 */
export function webhookSubscriptionUpdate(
  stored: readonly string[],
  wires: readonly WebhookEvent[],
): string[] {
  const before = webhookEventsOf(stored);
  const events = new Set<ReportEvent>(catalogEventsOf(stored));
  for (const wire of wires) {
    if (!before.includes(wire)) {
      for (const event of reportEventsOfWebhookEvent(wire)) events.add(event);
    }
  }
  return [
    ...catalogEventsOf([...events]),
    ...WEBHOOK_EVENTS.filter((wire) => wires.includes(wire)),
  ];
}

/** Blocks a summary report can be built from. */
export const REPORT_SECTIONS = ["backups", "readiness", "failures", "storage", "restores"] as const;

export type ReportSection = (typeof REPORT_SECTIONS)[number];

export function isReportSection(value: string): value is ReportSection {
  return (REPORT_SECTIONS as readonly string[]).includes(value);
}

/**
 * The calendar cadences of a summary report (0.5.0): the previous day, the previous Monday to
 * Sunday, the previous calendar month, in the rule's time zone (reports/period.ts).
 */
export const REPORT_CADENCES = ["daily", "weekly", "monthly"] as const;

export type ReportCadence = (typeof REPORT_CADENCES)[number];

export function isReportCadence(value: unknown): value is ReportCadence {
  return typeof value === "string" && (REPORT_CADENCES as readonly string[]).includes(value);
}

/** The cron a calendar cadence fires on (07:00 in the rule's time zone). */
export const REPORT_CADENCE_CRON: Readonly<Record<ReportCadence, string>> = {
  daily: "0 7 * * *",
  weekly: "0 7 * * 1",
  monthly: "0 7 1 * *",
};

/** The `periodDays` a calendar cadence stands for (the log and older clients read it). */
export const REPORT_CADENCE_DAYS: Readonly<Record<ReportCadence, number>> = {
  daily: 1,
  weekly: 7,
  monthly: 30,
};

/** A recipient's entries for the summary reports (no events): `report.<cadence>`. */
export const SUMMARY_ENTRIES = ["report.daily", "report.weekly", "report.monthly"] as const;

export type SummaryEntry = (typeof SUMMARY_ENTRIES)[number];

export function isSummaryEntry(value: string): value is SummaryEntry {
  return (SUMMARY_ENTRIES as readonly string[]).includes(value);
}

/** The cadence of a summary entry. */
export function cadenceOfSummaryEntry(entry: SummaryEntry): ReportCadence {
  return entry.slice("report.".length) as ReportCadence;
}

/** Periods a summary report can cover, in days. */
export const REPORT_PERIOD_DAYS = [1, 7, 30, 90] as const;

/** Upper bounds that keep a rule readable and a delivery run small. */
export const MAX_REPORT_RECIPIENTS = 20;
export const MAX_REPORT_THROTTLE_MINUTES = 7 * 24 * 60;

/**
 * The deadline an event rule may set for `backup.overdue` ("no successful backup for X
 * hours"), from a day to 30 days. It replaces the bound the jobs' schedules give, for that
 * rule's alerts only (the database checks the same range, report_rules_overdue_after_ck).
 */
export const MIN_OVERDUE_DEADLINE_HOURS = 24;
export const MAX_OVERDUE_DEADLINE_HOURS = 30 * 24;

/** Job queues whose failure raises an event, and the event it raises. */
export const FAILED_JOB_EVENTS: Readonly<Record<string, ReportEvent>> = {
  backup: "backup.failed",
  restore: "restore.failed",
  archive: "archive.failed",
  directory: "directory.failed",
};
