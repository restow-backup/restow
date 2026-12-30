import { apiFetch } from "@/lib/api";

/**
 * Client of /api/v1/reports and /api/v1/notifications
 * (apps/api/src/features/reports/routes.ts). Every request carries the
 * active tenant (apiFetch).
 */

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

/** The event raised when a notification could not be delivered (0.5.0). */
export const DELIVERY_FAILED_EVENT = "notification.delivery_failed" satisfies ReportEvent;

/**
 * The security and data-loss events (mirrors `critical` in packages/core reports/catalog.ts):
 * always in the bell, always sent at once, always to the provider's mandatory recipients.
 * The server says so per event as well (`critical`); this list is for the places that have no
 * catalog at hand.
 */
export const CRITICAL_REPORT_EVENTS: readonly ReportEvent[] = [
  "backup.suspicious",
  "verify.red",
  "scrub.corrupt",
  "endpoint.suspicious_snapshot",
  "endpoint.backups_deletion_scheduled",
  "backup.unusually_large",
  "installation.disk_low",
  "installation.disk_reserve_released",
];

/** How a recipient gets the notifications of one severity (0.5.0). */
export type DeliveryMode = "immediate" | "hourly" | "daily";
export const DELIVERY_MODES: readonly DeliveryMode[] = ["immediate", "hourly", "daily"];
export type DeliveryModes = Record<"error" | "warning" | "info", DeliveryMode>;
export const DELIVERY_LEVELS = ["error", "warning", "info"] as const;

/** The failure episode of an address whose mail does not get through (0.5.0). */
export interface RecipientFailure {
  since: string;
  reason: string;
  detail: string | null;
}

/** The calendar cadences of a summary report (0.5.0). */
export const REPORT_CADENCES = ["daily", "weekly", "monthly"] as const;
export type ReportCadence = (typeof REPORT_CADENCES)[number];

/** A webhook's health as the worker records it after each attempt (0.5.0). */
export interface WebhookHealth {
  status: "ok" | "failing";
  failingSince: string | null;
  consecutiveFailures: number;
  lastError: string | null;
  alertedAt: string | null;
}

/** A failing channel of a rule (0.5.0). */
export interface RuleDeliveryProblem {
  channel: "email" | "webhook";
  /** The address, or the webhook's id. */
  recipient: string;
  since: string;
  reason: string;
}

/**
 * The webhook stream event that also carries a catalog event (mirrors `webhookEvent` in
 * packages/core reports/catalog.ts): the stream's events derive from it
 * (features/integrations/types.ts). `job.completed` is what the stream calls a successful backup.
 */
export const REPORT_EVENT_STREAM: Partial<
  Record<ReportEvent, "job.failed" | "job.completed" | "verify.completed">
> = {
  "backup.failed": "job.failed",
  "backup.succeeded": "job.completed",
  "restore.failed": "job.failed",
  "restore.completed": "job.completed",
  "archive.failed": "job.failed",
  "directory.failed": "job.failed",
  "verify.completed": "verify.completed",
};

export const REPORT_SECTIONS = ["backups", "readiness", "failures", "storage", "restores"] as const;
export type ReportSection = (typeof REPORT_SECTIONS)[number];

export type ReportTrigger = "event" | "schedule";
export type DeliveryStatus = "pending" | "sent" | "failed" | "skipped";
export type ReportChannel = "email" | "in_app" | "webhook";

export interface ReportRule {
  id: string;
  name: string;
  enabled: boolean;
  trigger: ReportTrigger;
  events: ReportEvent[];
  throttleMinutes: number;
  intervalMinutes: number | null;
  cron: string | null;
  timezone: string;
  nextRunAt: string | null;
  lastRunAt: string | null;
  periodDays: number;
  sections: ReportSection[];
  emailRecipients: string[];
  /**
   * Set when the rule carries one category of the tenant's notification recipients
   * (`jobFailures`, `readinessRed`, `weeklyReport`): its addresses are the recipients who
   * chose that category and change only there.
   */
  recipientCategory: string | null;
  inApp: boolean;
  webhookId: string | null;
  language: "de" | "en" | null;
  /**
   * The rule's own deadline for `backup.overdue` in hours (24 to 720); null follows the jobs'
   * schedules (absent from an older server).
   */
  overdueAfterHours?: number | null;
  locked: boolean;
  lastDelivery: { at: string; status: DeliveryStatus } | null;
  /** A schedule rule's calendar cadence (0.5.0); null (or absent) for an own interval or cron. */
  cadence?: ReportCadence | null;
  /** The PDF statistics go along (0.5.0). */
  attachPdf?: boolean;
  /** A summary report, or the customer monthly report (0.5.0). */
  kind?: "summary" | "customer";
  /** The rule's channels that are failing right now (0.5.0). */
  deliveryProblems?: RuleDeliveryProblem[];
  createdAt: string;
  updatedAt: string;
}

export interface ReportRuleInput {
  trigger: ReportTrigger;
  name: string;
  enabled: boolean;
  events: ReportEvent[];
  throttleMinutes: number;
  intervalMinutes: number | null;
  cron: string | null;
  timezone: string;
  periodDays: number;
  sections: ReportSection[];
  emailRecipients: string[];
  inApp: boolean;
  webhookId: string | null;
  language: "de" | "en" | null;
  /** The rule's own deadline for `backup.overdue` in hours; null follows the schedules. */
  overdueAfterHours?: number | null;
  /** A calendar cadence instead of an own interval or cron (schedule rules, 0.5.0). */
  cadence?: ReportCadence | null;
  /** Attach the PDF statistics (schedule rules, 0.5.0). */
  attachPdf?: boolean;
}

export type ReportRulePatch = Partial<Omit<ReportRuleInput, "trigger">>;

export interface ReportDelivery {
  id: string;
  ruleId: string | null;
  ruleName: string;
  kind: "event" | "summary";
  event: ReportEvent | null;
  channel: ReportChannel;
  recipient: string | null;
  status: DeliveryStatus;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  sentAt: string | null;
  target: string | null;
  /** What kind of protected object `target` is (0.5.0; absent from an older server). */
  targetKind?: string | null;
  /** What the alert is about, for links: the protected object, the machine, the run. */
  subject?: {
    objectId: string | null;
    endpointId: string | null;
    /** A VM or container of Proxmox VE (absent from an older server). */
    guestId?: string | null;
    jobId: string | null;
  };
  /** A webhook alert: the webhook and the delivery it was handed to (its outcome is `status`). */
  webhook?: { id: string; deliveryId: string | null } | null;
  /** In the view across tenants: whose alert it is (absent for the provider's own, 0.5.0). */
  tenant?: { id: string; name: string };
  /** Held for the recipient's hourly or daily digest (0.5.0). */
  digest?: "hourly" | "daily" | null;
  /** Shared by the rows one digest mail carried. */
  digestGroup?: string | null;
  /** When a pending row goes out: its digest, or its next attempt. */
  scheduledFor?: string | null;
  /** A tenant's own delivery, or one to the provider's recipients (0.5.0). */
  audience?: "tenant" | "provider";
  /** The tenant a provider delivery is about; null for the installation's own events. */
  aboutTenant?: { id: string; name: string } | null;
}

/** Filters of the delivery log (all optional); `before` pages back. */
export interface DeliveryFilters {
  ruleId?: string | null;
  status?: DeliveryStatus | null;
  before?: string | null;
}

export type EventGroup = "jobs" | "recoverability" | "storage" | "system";
export type EventLevel = "error" | "warning" | "info";

export interface ReportCatalog {
  events: { name: ReportEvent; group: EventGroup; level: string; critical?: boolean }[];
  sections: ReportSection[];
  periods: number[];
  scheduledAvailable: boolean;
  /** The calendar cadences of a summary report (0.5.0). */
  cadences?: ReportCadence[];
  /** A summary report can carry the PDF statistics (0.5.0). */
  pdfAvailable?: boolean;
  /** The customer monthly report is offered (`reports.customer`, 0.5.0). */
  customerAvailable?: boolean;
}

export interface BellNotification {
  id: string;
  tenantId: string | null;
  /** In the lists across tenants: the tenant's name, for the entry and its link. */
  tenant?: { id: string; name: string };
  level: "info" | "warning" | "error";
  event: string;
  message: string;
  details: Record<string, unknown> | null;
  read: boolean;
  createdAt: string;
}

export interface BellList {
  items: BellNotification[];
  unread: number;
  /**
   * Of the unread ones, how many are warnings or errors. The bell badge turns
   * red only for these; absent from a server that predates it, where the
   * newest entries stand in.
   */
  unreadAttention?: number;
}

/** A page of the notification history (GET /notifications/history). */
export interface NotificationPage {
  items: BellNotification[];
  /** Pass as `before` for the next older page; null at the end. */
  next: string | null;
}

export interface NotificationFilters {
  level?: "info" | "warning" | "error" | "attention" | null;
  unread?: boolean;
}

/** One channel of the notification matrix and the events it gets. */
export type MatrixChannel =
  | {
      kind: "bell";
      id: "bell";
      events: ReportEvent[];
      custom: boolean;
      /** Events the bell always shows (0.5.0): the critical ones and failed deliveries. */
      locked?: ReportEvent[];
    }
  | {
      kind: "webhook";
      id: string;
      name: string | null;
      host: string;
      format: "restow" | "discord" | "slack" | "teams";
      active: boolean;
      events: ReportEvent[];
      /** Whether its deliveries keep failing (0.5.0). */
      health?: WebhookHealth;
    }
  | {
      kind: "email";
      id: string;
      email: string;
      name: string | null;
      events: ReportEvent[];
      weeklyReport: boolean;
      /** The summary reports the recipient gets (0.5.0). */
      reports?: { daily: boolean; weekly: boolean; monthly: boolean };
      /** At once or in a digest, per severity (0.5.0). */
      delivery?: DeliveryModes;
      /** The address's failure episode (0.5.0). */
      failure?: RecipientFailure | null;
    };

/** GET /reports/matrix: the rows (events) and the columns (channels) of the matrix. */
export interface NotificationMatrix {
  events: { name: ReportEvent; group: EventGroup; level: EventLevel; critical?: boolean }[];
  channels: MatrixChannel[];
}

/** PUT /reports/matrix: the columns of the channels that changed. */
export interface MatrixUpdate {
  channels: (
    | { kind: "bell"; events: ReportEvent[] }
    | { kind: "webhook"; id: string; events: ReportEvent[] }
    | {
        kind: "email";
        id: string;
        events: ReportEvent[];
        /** Digest mode per severity (0.5.0); left out keeps the recipient's. */
        delivery?: Partial<DeliveryModes>;
        /** The summary reports (0.5.0); left out keeps the recipient's choice. */
        reports?: Partial<{ daily: boolean; weekly: boolean; monthly: boolean }>;
      }
  )[];
}

export const reportKeys = {
  all: (tenantId: string | null) => ["tenant", tenantId, "reports"] as const,
  matrix: (tenantId: string | null) => ["tenant", tenantId, "reports", "matrix"] as const,
  rules: (tenantId: string | null) => ["tenant", tenantId, "reports", "rules"] as const,
  catalog: (tenantId: string | null) => ["tenant", tenantId, "reports", "catalog"] as const,
  deliveries: (tenantId: string | null, filters: DeliveryFilters = {}) =>
    [
      "tenant",
      tenantId,
      "reports",
      "deliveries",
      filters.ruleId ?? null,
      filters.status ?? null,
    ] as const,
  history: (tenantId: string | null, filters: NotificationFilters = {}) =>
    [
      "tenant",
      tenantId,
      "notifications",
      "history",
      filters.level ?? null,
      !!filters.unread,
    ] as const,
  /** Every covered tenant's notifications and deliveries ("All tenants", Service Provider). */
  providerBell: ["provider", "notifications"] as const,
  providerHistory: (filters: NotificationFilters = {}) =>
    ["provider", "notifications", "history", filters.level ?? null, !!filters.unread] as const,
  providerDeliveries: (filters: DeliveryFilters = {}) =>
    ["provider", "deliveries", filters.status ?? null] as const,
  bell: (tenantId: string | null) => ["tenant", tenantId, "notifications"] as const,
  /** The installation-level bell of a provider administrator who has no tenant open. */
  installationBell: ["installation", "notifications"] as const,
};

const base = "/reports";

export const fetchCatalog = () => apiFetch<ReportCatalog>(`${base}/catalog`);
export const fetchMatrix = () => apiFetch<NotificationMatrix>(`${base}/matrix`);
export const saveMatrix = (update: MatrixUpdate) =>
  apiFetch<NotificationMatrix>(`${base}/matrix`, { method: "PUT", body: update });
export const fetchRules = () => apiFetch<ReportRule[]>(`${base}/rules`);
export const createRule = (input: ReportRuleInput) =>
  apiFetch<ReportRule>(`${base}/rules`, { method: "POST", body: input });
export const updateRule = (id: string, patch: ReportRulePatch) =>
  apiFetch<ReportRule>(`${base}/rules/${encodeURIComponent(id)}`, { method: "PATCH", body: patch });
export const deleteRule = (id: string) =>
  apiFetch<void>(`${base}/rules/${encodeURIComponent(id)}`, { method: "DELETE" });
export const testRule = (id: string) =>
  apiFetch<{ queued: number }>(`${base}/rules/${encodeURIComponent(id)}/test`, { method: "POST" });
/** The query string of the delivery filters (empty when there are none). */
export function deliveryQuery(filters: DeliveryFilters, limit?: number): string {
  const params = new URLSearchParams();
  if (filters.ruleId) params.set("ruleId", filters.ruleId);
  if (filters.status) params.set("status", filters.status);
  if (filters.before) params.set("before", filters.before);
  if (limit) params.set("limit", String(limit));
  const query = params.toString();
  return query ? `?${query}` : "";
}

/** Rows per page of the delivery log. */
export const DELIVERY_PAGE = 50;

export const fetchDeliveries = (filters: DeliveryFilters = {}) =>
  apiFetch<ReportDelivery[]>(`${base}/deliveries${deliveryQuery(filters, DELIVERY_PAGE)}`);

/** The delivery log as CSV (through apiFetch, so the active tenant goes along). */
export const DELIVERIES_EXPORT_PATH = `${base}/deliveries/export`;
export const PROVIDER_DELIVERIES_EXPORT_PATH = "/notifications/provider/deliveries/export";

export const fetchProviderDeliveries = (filters: DeliveryFilters = {}) =>
  apiFetch<ReportDelivery[]>(
    `/notifications/provider/deliveries${deliveryQuery(filters, DELIVERY_PAGE)}`,
  );

function historyQuery(filters: NotificationFilters, before: string | null): string {
  const params = new URLSearchParams();
  if (filters.level) params.set("level", filters.level);
  if (filters.unread) params.set("unread", "true");
  if (before) params.set("before", before);
  const query = params.toString();
  return query ? `?${query}` : "";
}

export const fetchHistory = (filters: NotificationFilters, before: string | null) =>
  apiFetch<NotificationPage>(`/notifications/history${historyQuery(filters, before)}`);

/** Every covered tenant's notifications with their tenant ("All tenants", Service Provider). */
export const fetchProviderHistory = (filters: NotificationFilters, before: string | null) =>
  apiFetch<NotificationPage & { unread: number; unreadAttention: number }>(
    `/notifications/provider${historyQuery(filters, before)}`,
  );
export const markProviderBellRead = (body: { ids?: string[]; all?: true }) =>
  apiFetch<{ updated: number }>("/notifications/provider/read", { method: "POST", body });

export const fetchBell = () => apiFetch<BellList>("/notifications");
export const markBellRead = (body: { ids?: string[]; all?: true }) =>
  apiFetch<{ updated: number }>("/notifications/read", { method: "POST", body });

/** Installation-level notifications only: needs no tenant, provider administrators only. */
export const fetchInstallationBell = () => apiFetch<BellList>("/notifications/installation");
export const markInstallationBellRead = (body: { ids?: string[]; all?: true }) =>
  apiFetch<{ updated: number }>("/notifications/installation/read", { method: "POST", body });
