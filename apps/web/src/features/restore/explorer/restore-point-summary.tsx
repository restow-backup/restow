import { Archive, CalendarDays, Contact, FileText, Folder, Info, Mail } from "lucide-react";
import type * as React from "react";
import { useTranslation } from "react-i18next";

import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import type { SnapshotSummary, SummaryArea } from "@/features/restore/api";
import { useSnapshotSummary } from "@/features/restore/use-restore-data";
import { formatBytes, formatDateTime, formatInteger } from "@/lib/format";
import { cn } from "@/lib/utils";

const AREA_ICONS: Record<string, React.ComponentType<{ className?: string }>> = {
  mail: Mail,
  calendar: CalendarDays,
  contacts: Contact,
  files: FileText,
};

const KNOWN_AREAS = new Set(["mail", "calendar", "contacts", "files"]);
/** Mail first, as in Outlook; areas Restow does not name come last, by name. */
const AREA_ORDER = ["mail", "files", "calendar", "contacts"];

function areaRank(area: string): number {
  const index = AREA_ORDER.indexOf(area);
  return index < 0 ? AREA_ORDER.length : index;
}

/**
 * Above the explorer's panes: what the chosen restore point holds, area by area (mails,
 * appointments, contacts, files, with their size), and next to it what Microsoft 365 itself
 * reported when it was made. The two are different counts on purpose, and the box says which is
 * which, so a size here is never mistaken for the mailbox size in the admin center or for the
 * space on the storage target.
 */
export function RestorePointSummary({
  snapshotId,
  path,
}: {
  snapshotId: string | null;
  /** The folder being browsed; its area is highlighted. */
  path: string;
}) {
  const summary = useSnapshotSummary(snapshotId);
  if (snapshotId === null) {
    return null;
  }
  if (summary.isPending) {
    return <Skeleton className="h-20 w-full shrink-0 rounded-lg" />;
  }
  if (summary.isError || !summary.data) {
    return null;
  }
  return <RestorePointSummaryCard summary={summary.data} path={path} />;
}

export function RestorePointSummaryCard({
  summary,
  path,
}: {
  summary: SnapshotSummary;
  path: string;
}) {
  const { t, i18n } = useTranslation("restore");
  const language = i18n.resolvedLanguage ?? i18n.language;
  const files = summary.object.kind === "onedrive" || summary.object.kind === "site";
  const current = files ? "files" : (path.split("/")[0] ?? "");
  const when = formatDateTime(summary.snapshot.completedAt, language);
  return (
    <section
      aria-label={t("explorer.summary.label")}
      className="shrink-0 space-y-2 rounded-lg border border-border bg-card px-4 py-3"
      data-slot="restore-point-summary"
    >
      <p className="text-sm font-medium">
        {t("explorer.summary.heading", { sequence: summary.snapshot.sequence, date: when ?? "" })}
      </p>
      <ul className="flex flex-wrap gap-2">
        {[...summary.areas]
          .sort((a, b) => areaRank(a.area) - areaRank(b.area) || a.area.localeCompare(b.area))
          .map((area) => (
            <AreaTile key={area.area} area={area} active={area.area === current} />
          ))}
        {summary.areas.length === 0 ? (
          <li className="text-sm text-muted-foreground">{t("explorer.summary.empty")}</li>
        ) : null}
      </ul>
      <SourceLine summary={summary} />
      <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
        <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
        <span>{t(files ? "explorer.summary.noteFiles" : "explorer.summary.note")}</span>
      </p>
    </section>
  );
}

function AreaTile({ area, active }: { area: SummaryArea; active: boolean }) {
  const { t, i18n } = useTranslation("restore");
  const language = i18n.resolvedLanguage ?? i18n.language;
  const Icon = AREA_ICONS[area.area] ?? Folder;
  const known = KNOWN_AREAS.has(area.area);
  return (
    <li
      className={cn(
        "min-w-40 rounded-md border px-3 py-2",
        active ? "border-primary/50 bg-primary/5" : "border-border",
      )}
      aria-current={active ? "true" : undefined}
    >
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Icon className="size-3.5" aria-hidden="true" />
        {known ? t(`explorer.summary.areas.${area.area}`) : area.area}
      </p>
      <p className="text-base font-semibold tabular-nums">
        {t(known ? `explorer.summary.count.${area.area}` : "explorer.summary.count.other", {
          count: area.items,
          formatted: formatInteger(area.items, language),
        })}
      </p>
      <p className="text-xs text-muted-foreground tabular-nums">
        {t("explorer.summary.size", {
          bytes: formatBytes(area.bytes, language),
          folders: area.folders,
        })}
      </p>
      {area.deletedItems > 0 ? (
        <p className="text-xs text-muted-foreground tabular-nums">
          {t("explorer.summary.deleted", {
            count: area.deletedItems,
            formatted: formatInteger(area.deletedItems, language),
          })}
        </p>
      ) : null}
    </li>
  );
}

function SourceLine({ summary }: { summary: SnapshotSummary }) {
  const { t, i18n } = useTranslation("restore");
  const language = i18n.resolvedLanguage ?? i18n.language;
  const source = summary.source;
  if (summary.object.kind === "imap") {
    return null;
  }
  if (!source) {
    return <p className="text-xs text-muted-foreground">{t("explorer.summary.sourceNone")}</p>;
  }
  const measured = formatDateTime(source.measuredAt, language);
  const lead = measured
    ? t("explorer.summary.sourceAt", { date: measured })
    : t("explorer.summary.source");
  let figures: string | null = null;
  if (source.service === "mailbox" && source.visibleItems !== null) {
    figures = t("explorer.summary.sourceMailbox", {
      visible: formatInteger(source.visibleItems, language),
      hidden: formatInteger(source.hiddenItems ?? 0, language),
    });
  } else if (source.service === "onedrive" && source.quotaUsed !== null) {
    figures = t("explorer.summary.sourceDrive", {
      used: formatBytes(source.quotaUsed, language),
      deleted: formatBytes(source.quotaDeleted ?? 0, language),
    });
  } else if (source.service === "onedrive" && source.rootBytes !== null) {
    figures = t("explorer.summary.sourceDriveRoot", {
      bytes: formatBytes(source.rootBytes, language),
    });
  }
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span>
        <span className="text-muted-foreground">{lead} </span>
        {figures ?? t("explorer.summary.sourceUnknown")}
      </span>
      {source.archive === "present" ? (
        <Badge variant="warning" className="gap-1">
          <Archive className="size-3" aria-hidden="true" />
          {t("explorer.summary.archive")}
        </Badge>
      ) : null}
    </div>
  );
}
