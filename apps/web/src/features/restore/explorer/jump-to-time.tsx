import { CalendarClock } from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { fetchSnapshotAt, type ListedSnapshot } from "@/features/restore/api";
import { restorePointTime } from "@/features/restore/explorer/restore-point-label";
import { formatDateTime } from "@/lib/format";

/**
 * Point-in-time restore: pick a date and time, and the explorer opens the restore point that was
 * in effect then, the newest one completed at or before it. Older restore points than the loaded
 * ones are asked from the API.
 */
export function JumpToTime({
  objectId,
  restorePoints,
  complete,
  onChange,
}: {
  objectId: string;
  /** Newest first, as loaded for the timeline. */
  restorePoints: readonly ListedSnapshot[];
  /** Whether the loaded list holds every restore point (else older ones are asked for). */
  complete: boolean;
  onChange: (restorePointId: string) => void;
}) {
  const { t, i18n } = useTranslation("restore");
  const language = i18n.resolvedLanguage ?? i18n.language;
  const [open, setOpen] = React.useState(false);
  const [value, setValue] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState<string | null>(null);

  const jump = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!value) {
      return;
    }
    const instant = new Date(value);
    if (Number.isNaN(instant.getTime())) {
      return;
    }
    const when = (point: ListedSnapshot) => formatDateTime(restorePointTime(point), language);
    let found =
      restorePoints.find((point) => Date.parse(restorePointTime(point)) <= instant.getTime()) ??
      null;
    if (!found && !complete) {
      setBusy(true);
      try {
        found = await fetchSnapshotAt(objectId, instant.toISOString());
      } catch {
        setMessage(t("explorer.jump.failed"));
        return;
      } finally {
        setBusy(false);
      }
    }
    if (found) {
      onChange(found.id);
      setMessage(t("explorer.jump.found", { date: when(found), sequence: found.sequence }));
      return;
    }
    const oldest = restorePoints[restorePoints.length - 1];
    setMessage(
      oldest
        ? t("explorer.jump.noneBefore", { date: when(oldest) })
        : t("explorer.restorePoint.none"),
    );
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setMessage(null);
      }}
    >
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" className="h-7 shrink-0" data-slot="jump-to-time">
          <CalendarClock />
          <span className="hidden sm:inline">{t("explorer.jump.trigger")}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 space-y-3">
        <form className="space-y-2" onSubmit={jump}>
          <Label htmlFor="restore-jump-at">{t("explorer.jump.label")}</Label>
          <p className="text-xs text-muted-foreground">{t("explorer.jump.description")}</p>
          <div className="flex gap-2">
            <Input
              id="restore-jump-at"
              type="datetime-local"
              className="h-8"
              value={value}
              onChange={(event) => setValue(event.target.value)}
            />
            <Button type="submit" size="sm" loading={busy} disabled={!value}>
              {t("explorer.jump.go")}
            </Button>
          </div>
        </form>
        {message ? (
          <p className="text-xs" role="status">
            {message}
          </p>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
