import { useNavigate } from "@tanstack/react-router";
import * as React from "react";
import { useTranslation } from "react-i18next";

import { RelativeTime } from "@/components/kit";
import { formatDay } from "@/features/shared/credential-expiry";
import { useSession } from "@/lib/session";
import { cn } from "@/lib/utils";

import type { BellNotification } from "./api";
import { useMarkBellRead, useReportsScope } from "./hooks";
import { notificationTarget } from "./notification-target";

/**
 * The text key of a notification. A red rating because the newest backup is
 * too old reads "Backup too old", not "Restore check failed" (the worker sets
 * `details.redReason`).
 */
export function bellEventKey(item: Pick<BellNotification, "event" | "details">): string {
  if (item.event === "verify.red" && item.details?.redReason === "outdated") {
    return "bellEvents.verify.redOutdated";
  }
  // The disk warning names which disk: the database's, the local repository's or the system disk;
  // one disk that holds several of them is one warning that names them all (0.5.0).
  if (
    item.event === "installation.disk_low" &&
    Array.isArray(item.details?.disks) &&
    item.details.disks.length > 1
  ) {
    return "bellEvents.installation.disk_low_shared";
  }
  if (item.event === "installation.disk_low") {
    return item.details?.disk === "repository" || item.details?.disk === "system"
      ? `bellEvents.installation.disk_low_${item.details.disk}`
      : "bellEvents.installation.disk_low_database";
  }
  // An app credential's expiry names its stage (30 days, 7 days, expired; core entra/expiry.ts).
  if (
    item.event === "installation.app_secret_expiring" ||
    item.event === "source.app_secret_expiring"
  ) {
    const stage = item.details?.stage;
    const base = `bellEvents.${item.event}`;
    return stage === "soon30" || stage === "soon7" || stage === "expired"
      ? `${base}_${stage}`
      : base;
  }
  // The login question of an IMAP account ("was this account shut down?") rides on the
  // `object.inactive` events with `details.question` (apps/worker inactive-notices.ts).
  if (
    (item.event === "object.inactive" || item.event === "object.inactive_many") &&
    item.details?.question === "login"
  ) {
    return item.event === "object.inactive"
      ? "bellEvents.object.login_question"
      : "bellEvents.object.login_question_many";
  }
  // A notification that could not be delivered names what failed (0.5.0): the notification mail
  // as a whole, one address, or a webhook.
  if (item.event === "notification.delivery_failed") {
    const scope = item.details?.scope;
    return scope === "transport" || scope === "webhook"
      ? `bellEvents.notification.delivery_failed_${scope}`
      : "bellEvents.notification.delivery_failed_recipient";
  }
  // A storage node's alert names its finding (apps/worker storage-nodes.ts, core node-status.ts).
  if (item.event === "storage.node_alert" && typeof item.details?.code === "string") {
    return `bellEvents.storage.node_alert_${item.details.code}`;
  }
  // An emergency drill's alert names the drill and whether it failed or could not be made.
  if (
    item.event === "storage.drill_alert" &&
    typeof item.details?.drill === "string" &&
    (item.details?.code === "drill_failed" || item.details?.code === "drill_error")
  ) {
    const how = item.details.code === "drill_failed" ? "failed" : "error";
    return `bellEvents.storage.drill_alert_${item.details.drill}_${how}`;
  }
  // An alert of the archive capture names what stopped (apps/worker archive-capture/alerts.ts).
  const reason = item.details?.reason;
  if (
    item.event === "archive.failed" &&
    (reason === "capture_error" ||
      reason === "forward_stale" ||
      reason === "journal_stale" ||
      reason === "backfill_stalled" ||
      reason === "capture_gap")
  ) {
    return `bellEvents.archive.${reason}`;
  }
  return `bellEvents.${item.event}`;
}

const LEVEL_DOT: Record<BellNotification["level"], string> = {
  info: "bg-muted-foreground/60",
  warning: "bg-warning",
  error: "bg-destructive",
};

/**
 * The object a notification names, with its service when the event says which one (0.5.0):
 * "OneDrive · msp@contoso.example". A person's mailbox and OneDrive share the person's name.
 */
export function notificationObject(
  item: Pick<BellNotification, "details">,
  t: (key: string, options?: { defaultValue?: string }) => string,
): string {
  const name = typeof item.details?.objectName === "string" ? item.details.objectName : "";
  const kind = typeof item.details?.objectKind === "string" ? item.details.objectKind : null;
  if (!name || !kind) {
    return name;
  }
  const service = t(`objectKinds.${kind}`, { defaultValue: "" });
  return service ? `${service} · ${name}` : name;
}

/** The line of a notification in the reader's language. */
export function useNotificationText() {
  const { t, i18n } = useTranslation("reports");
  const language = i18n.resolvedLanguage ?? i18n.language;
  return (item: BellNotification) =>
    t(bellEventKey(item), {
      defaultValue: item.message,
      object: notificationObject(item, t),
      rule: typeof item.details?.ruleName === "string" ? item.details.ruleName : "",
      version: typeof item.details?.version === "string" ? item.details.version : "",
      days: typeof item.details?.days === "number" ? item.details.days : "",
      percent: typeof item.details?.percent === "number" ? item.details.percent : "",
      hours: typeof item.details?.hours === "number" ? item.details.hours : "",
      minutes: typeof item.details?.minutes === "number" ? item.details.minutes : "",
      count: typeof item.details?.count === "number" ? item.details.count : 0,
      date:
        typeof item.details?.expiresAt === "string"
          ? formatDay(item.details.expiresAt, language)
          : "",
      free:
        typeof item.details?.freeBytes === "number"
          ? `${(item.details.freeBytes / 1024 ** 3).toFixed(1)} GiB`
          : "",
      recipient: typeof item.details?.recipient === "string" ? item.details.recipient : "",
      places: Array.isArray(item.details?.disks)
        ? new Intl.ListFormat(language, { type: "conjunction" }).format(
            item.details.disks
              .filter((kind): kind is string => typeof kind === "string")
              .map((kind) =>
                t(`bellEvents.installation.diskPlace.${kind}`, { defaultValue: kind }),
              ),
          )
        : "",
      webhook:
        typeof item.details?.webhookName === "string" && item.details.webhookName
          ? item.details.webhookName
          : typeof item.details?.host === "string"
            ? item.details.host
            : "",
    });
}

/**
 * Opening a notification: it is marked read and, where it has one, its cause opens (the run,
 * the machine, the restore check ...). Under "All tenants" the entry's tenant becomes the
 * active one first, so the page shows that tenant and not the one chosen before.
 */
export function useOpenNotification(onOpened?: () => void) {
  const scope = useReportsScope();
  const session = useSession();
  const markRead = useMarkBellRead();
  const navigate = useNavigate();
  return React.useCallback(
    (item: BellNotification) => {
      if (!item.read) markRead.mutate({ ids: [item.id] });
      const target = notificationTarget(item, {
        canManage: scope.canManage || scope.allTenants,
        isProviderAdmin: scope.isProviderAdmin,
      });
      if (!target) return;
      if (target.tenantId && (scope.allTenants || target.tenantId !== session.activeTenant?.id)) {
        session.setActiveTenant(target.tenantId);
      }
      onOpened?.();
      void navigate({ to: target.to as never });
    },
    [markRead, navigate, onOpened, scope, session],
  );
}

/** One notification as a button: level, line, tenant (across tenants) and time. */
export function NotificationRow({
  item,
  onOpen,
  showTenant,
}: {
  item: BellNotification;
  onOpen: (item: BellNotification) => void;
  showTenant: boolean;
}) {
  const { t } = useTranslation("reports");
  const text = useNotificationText();
  return (
    <button
      type="button"
      data-event={item.event}
      className={cn(
        "flex w-full items-start gap-3 px-4 py-3 text-left text-sm outline-none hover:bg-muted/50 focus-visible:bg-muted/50",
        item.read && "text-muted-foreground",
      )}
      onClick={() => onOpen(item)}
    >
      <span
        aria-hidden="true"
        className={cn("mt-1.5 size-2 shrink-0 rounded-full", LEVEL_DOT[item.level])}
      />
      <span className="min-w-0 flex-1 space-y-0.5">
        <span className={cn("block", !item.read && "font-medium")}>{text(item)}</span>
        <span className="block text-xs text-muted-foreground">
          {showTenant && item.tenant ? (
            <span data-slot="tenant">{item.tenant.name} · </span>
          ) : showTenant && item.tenantId === null ? (
            <span data-slot="tenant">{t("bell.installation")} · </span>
          ) : null}
          <RelativeTime value={item.createdAt} focusable={false} />
          {item.read ? null : <span className="sr-only"> · {t("bell.unread")}</span>}
        </span>
      </span>
    </button>
  );
}
