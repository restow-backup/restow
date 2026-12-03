import {
  ARCHIVE_PATH,
  CAPTURE_SECTION_ANCHOR,
  FORWARDING_SECTION_ANCHOR,
  JOURNAL_SECTION_ANCHOR,
} from "@/features/archive/paths";
import { connectionTo } from "@/features/databases/paths";
import { endpointDetailTo } from "@/features/endpoints/paths";
import { FILE_SHARES_PATH } from "@/features/file-shares/paths";
import { installationSectionPath } from "@/features/installation/paths";
import { PROVIDER_API_SECTION_ID } from "@/features/integrations/paths";
import { guestTo } from "@/features/pve/paths";
import { RESTORE_PATHS } from "@/features/restore/navigation";
import { sourceDetailTo } from "@/features/sources/paths";
import { verifyReportTo } from "@/features/verify/paths";
import { WARNINGS_PATH } from "@/features/warnings/paths";
import { tenantPagePath } from "@/lib/tenant-paths";

import { type BellNotification, DELIVERY_FAILED_EVENT } from "./api";
import { REPORTS_PATH } from "./paths";

/**
 * Where a notification leads: the cause behind the line in the bell (the failed run, the
 * machine, the restore check, the storage, the delivery log), so a click opens it instead of
 * only marking it read. Tenant pages are admin pages; a viewer who may not open them gets no
 * target (`canManage` false), only an installation update leads a provider administrator on.
 */
export interface NotificationTarget {
  to: string;
  /** The tenant the target belongs to; under "All tenants" the bell switches into it first. */
  tenantId: string | null;
}

export interface TargetViewer {
  /** Administers the tenant (tenant admin or provider admin): the tenant's pages are open to them. */
  canManage: boolean;
  isProviderAdmin: boolean;
}

const text = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;

/** The ransomware events that point at a restore point (suspicious, its hold, unusual: 0.5.4). */
function isSuspicionEvent(event: string): boolean {
  return event.startsWith("backup.suspicious") || event === "backup.unusual_change";
}

export function notificationTarget(
  item: Pick<BellNotification, "event" | "details" | "tenantId">,
  viewer: TargetViewer,
): NotificationTarget | null {
  const details = item.details ?? {};
  if (item.event === DELIVERY_FAILED_EVENT) {
    return deliveryFailureTarget(item, details, viewer);
  }
  if (item.event.startsWith("update.")) {
    return viewer.isProviderAdmin
      ? { to: installationSectionPath("updates"), tenantId: null }
      : null;
  }
  // A move of the installation's own database, a disk running low and the emergency disk
  // reserve: Installation > Database. (`database.unreachable` and `database.reachable` are about
  // a tenant's database connection, below.)
  if (
    item.event.startsWith("database.move.") ||
    item.event === "installation.disk_low" ||
    item.event.startsWith("installation.disk_reserve_")
  ) {
    return viewer.isProviderAdmin
      ? { to: installationSectionPath("database"), tenantId: null }
      : null;
  }
  // Restore mode after restoring a database dump, and a wrapped key that differs: Installation >
  // Restore mode.
  if (
    item.event === "installation.restore_mode" ||
    item.event === "installation.key_mirror_conflict"
  ) {
    return viewer.isProviderAdmin
      ? { to: installationSectionPath("restore-mode"), tenantId: null }
      : null;
  }
  // The central Microsoft 365 app's credential runs out: Installation > Microsoft 365 app.
  if (item.event === "installation.app_secret_expiring") {
    return viewer.isProviderAdmin
      ? { to: installationSectionPath("microsoft-app"), tenantId: null }
      : null;
  }
  if (!viewer.canManage) {
    return null;
  }
  const tenantId = item.tenantId;
  const at = (to: string): NotificationTarget => ({ to, tenantId });
  // Objects no longer backed up: the tenant's protected objects that wait for a decision.
  if (item.event === "object.inactive" || item.event === "object.inactive_many") {
    // The login question of an IMAP account waits under its own filter.
    const status = details.question === "login" ? "login_question" : "to_confirm";
    return at(
      tenantId
        ? `${tenantPagePath(tenantId, "protection")}?status=${status}`
        : `/protected-objects?status=${status}`,
    );
  }
  // A source's own app credential runs out: the source's page, where its date is noted.
  const sourceId = text(details.sourceId);
  if (item.event === "source.app_secret_expiring" && sourceId) {
    return at(
      tenantId
        ? tenantPagePath(tenantId, "connections", "sources", sourceId)
        : String(sourceDetailTo(sourceId)),
    );
  }
  // A backup held as unusually large (#99): Warnings, where it is decided.
  // A large run that went on (#99, `warn`): Warnings as well, where the notice can switch its
  // object to holding such runs.
  if (item.event === "backup.unusually_large" || item.event === "backup.unusually_large_notice") {
    return at(WARNINGS_PATH);
  }
  // A database connection whose health checks failed or pass again: its page has the history.
  const connectionId = text(details.connectionId);
  if (
    connectionId &&
    (item.event === "database.unreachable" || item.event === "database.reachable")
  ) {
    return at(String(connectionTo(connectionId).to));
  }
  // A server or client: its own page says what happened and what to do.
  const endpointId = text(details.endpointId);
  if (endpointId) {
    return at(String(endpointDetailTo(endpointId)));
  }
  // A VM or container of Proxmox VE: its page has the restore points and the runs.
  const guestId = text(details.pveGuestId);
  if (guestId) {
    return at(String(guestTo(guestId).to));
  }
  // A file share: its restore points, where the suspicious ones are marked.
  const shareId = text(details.fileShareId);
  if (shareId && isSuspicionEvent(item.event)) {
    return at(`${FILE_SHARES_PATH}/${encodeURIComponent(shareId)}?tab=restore-points`);
  }
  // A suspicious mailbox or OneDrive: the explorer at that account, its restore points marked.
  const objectId = text(details.protectedObjectId);
  if (objectId && isSuspicionEvent(item.event)) {
    return at(`${RESTORE_PATHS.explorer}?object=${encodeURIComponent(objectId)}`);
  }
  // An alert of the archive capture: the archive page at the section that shows it.
  if (item.event === "archive.failed") {
    const section =
      details.reason === "capture_error" ||
      details.reason === "backfill_stalled" ||
      details.reason === "capture_gap"
        ? CAPTURE_SECTION_ANCHOR
        : details.reason === "forward_stale"
          ? FORWARDING_SECTION_ANCHOR
          : details.reason === "journal_stale"
            ? JOURNAL_SECTION_ANCHOR
            : null;
    if (section) {
      return at(`${ARCHIVE_PATH}#${section}`);
    }
  }
  if (item.event.startsWith("verify.")) {
    const reportId = text(details.reportId);
    return at(reportId ? String(verifyReportTo(reportId)) : "/verify");
  }
  if (item.event.startsWith("scrub.")) {
    return tenantId ? at(tenantPagePath(tenantId, "storage")) : null;
  }
  if (item.event === "report.ready") {
    return at(REPORTS_PATH);
  }
  const jobId = text(details.jobId);
  if (jobId) {
    return at(`/history/${encodeURIComponent(jobId)}`);
  }
  if (item.event === "backup.overdue") {
    return at("/verify?state=red");
  }
  return null;
}

/**
 * A notification that could not be delivered (0.5.0) leads to the channel that failed: the
 * webhook's page, the tenant's recipients, the provider's recipients, or the notification mail
 * itself when the transport as a whole is down. The installation's pages are for provider
 * administrators only.
 */
function deliveryFailureTarget(
  item: Pick<BellNotification, "tenantId">,
  details: Record<string, unknown>,
  viewer: TargetViewer,
): NotificationTarget | null {
  const scope = text(details.scope);
  const audience = text(details.audience) ?? (item.tenantId ? "tenant" : "provider");
  const tenantId = item.tenantId;
  if (scope === "transport") {
    return viewer.isProviderAdmin ? { to: installationSectionPath("mail"), tenantId: null } : null;
  }
  // One of the provider's own webhooks (0.6.0): Installation › Provider API.
  if (text(details.providerWebhookId)) {
    return viewer.isProviderAdmin
      ? { to: installationSectionPath(PROVIDER_API_SECTION_ID), tenantId: null }
      : null;
  }
  const webhookId = text(details.webhookId);
  if (scope === "webhook" || webhookId) {
    if (!viewer.canManage || !tenantId || !webhookId) return null;
    return {
      to: tenantPagePath(tenantId, "integrations", "webhooks", webhookId),
      tenantId,
    };
  }
  if (audience === "provider" || !tenantId) {
    return viewer.isProviderAdmin
      ? { to: installationSectionPath("notifications"), tenantId: null }
      : null;
  }
  return viewer.canManage ? { to: tenantPagePath(tenantId, "notifications"), tenantId } : null;
}
