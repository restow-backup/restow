import { Archive, CalendarDays, Contact, FileText, Folder, Info, Mail } from "lucide-react";
import type * as React from "react";
import { useTranslation } from "react-i18next";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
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

function sortedAreas(areas: readonly SummaryArea[]): SummaryArea[] {
  return [...areas].sort(
    (a, b) => areaRank(a.area) - areaRank(b.area) || a.area.localeCompare(b.area),
  );
}

/**
 * Next to the explorer's title, on the same line: what the chosen restore point holds, area by
 * area (mails, appointments, contacts, files, with their size), and what Microsoft 365 itself
 * reported when it was made. Compact on purpose, so it costs the panes no height; the details
 * (folders, what the source had deleted, when it was measured, why the sizes differ from the
 * admin center) open from the info button.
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
  if (snapshotId === null || summary.isError || !summary.data) {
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
  const { t } = useTranslation("restore");
  const files = summary.object.kind === "onedrive" || summary.object.kind === "site";
  const current = files ? "files" : (path.split("/")[0] ?? "");
  const areas = sortedAreas(summary.areas);
  return (
    <section
      aria-label={t("explorer.summary.label")}
      className="flex max-w-full flex-col gap-1.5 rounded-lg border border-border bg-card px-3 py-2"
      data-slot="restore-point-summary"
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        {areas.map((area) => (
          <AreaFigure key={area.area} area={area} active={area.area === current} />
        ))}
        {areas.length === 0 ? (
          <span className="text-sm text-muted-foreground">{t("explorer.summary.empty")}</span>
        ) : null}
        <SummaryDetails summary={summary} areas={areas} files={files} />
      </div>
      <SourceLine summary={summary} />
    </section>
  );
}

function AreaFigure({ area, active }: { area: SummaryArea; active: boolean }) {
  const { t, i18n } = useTranslation("restore");
  const language = i18n.resolvedLanguage ?? i18n.language;
  const Icon = AREA_ICONS[area.area] ?? Folder;
  const known = KNOWN_AREAS.has(area.area);
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 whitespace-nowrap text-sm tabular-nums",
        active ? "font-semibold text-foreground" : "text-foreground/80",
      )}
      aria-current={active ? "true" : undefined}
      title={known ? t(`explorer.summary.areas.${area.area}`) : area.area}
    >
      <Icon className={cn("size-4", active ? "text-primary" : "text-muted-foreground")} />
      {t(known ? `explorer.summary.count.${area.area}` : "explorer.summary.count.other", {
        count: area.items,
        formatted: formatInteger(area.items, language),
      })}
      <span className="font-normal text-muted-foreground">{formatBytes(area.bytes, language)}</span>
    </span>
  );
}

/** The details behind the info button: restore point, folders, deletions, the note on sizes. */
function SummaryDetails({
  summary,
  areas,
  files,
}: {
  summary: SnapshotSummary;
  areas: readonly SummaryArea[];
  files: boolean;
}) {
  const { t, i18n } = useTranslation("restore");
  const language = i18n.resolvedLanguage ?? i18n.language;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          className="size-6"
          aria-label={t("explorer.summary.details")}
          data-slot="restore-point-summary-details"
        >
          <Info />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-96 space-y-2 text-sm">
        <p className="font-medium">
          {t("explorer.summary.heading", {
            sequence: summary.snapshot.sequence,
            date: formatDateTime(summary.snapshot.completedAt, language) ?? "",
          })}
        </p>
        <ul className="space-y-1">
          {areas.map((area) => (
            <li key={area.area} className="tabular-nums">
              {t(
                KNOWN_AREAS.has(area.area)
                  ? `explorer.summary.count.${area.area}`
                  : "explorer.summary.count.other",
                { count: area.items, formatted: formatInteger(area.items, language) },
              )}
              <span className="text-muted-foreground">
                {" · "}
                {t("explorer.summary.size", {
                  bytes: formatBytes(area.bytes, language),
                  folders: area.folders,
                })}
                {area.deletedItems > 0
                  ? ` · ${t("explorer.summary.deleted", {
                      count: area.deletedItems,
                      formatted: formatInteger(area.deletedItems, language),
                    })}`
                  : ""}
              </span>
            </li>
          ))}
        </ul>
        <p className="text-xs text-muted-foreground">
          {t(files ? "explorer.summary.noteFiles" : "explorer.summary.note")}
        </p>
      </PopoverContent>
    </Popover>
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
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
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
