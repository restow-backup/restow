import { CalendarRange, X } from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

/**
 * Narrow the list to a date window, behind one button next to the search field so it costs the
 * list no height: mail by when it arrived, appointments by when they start, files by when they
 * changed. Both days count. "Across the period" searches every restore point of the window
 * instead of only the selected one, so what was deleted in between shows too. With a window set
 * the button names it and has its own clear button.
 */
export function DateRangeFilter({
  from,
  to,
  across,
  disabled = false,
  onChange,
}: {
  from: string | null;
  to: string | null;
  across: "point" | "period";
  disabled?: boolean;
  onChange: (from: string | null, to: string | null, across?: "period" | null) => void;
}) {
  const { t, i18n } = useTranslation("restore");
  const language = i18n.resolvedLanguage ?? i18n.language;
  const [open, setOpen] = React.useState(false);
  const active = from !== null || to !== null;
  const day = (value: string) =>
    new Date(`${value}T12:00:00`).toLocaleDateString(language, { dateStyle: "medium" });
  const label = !active
    ? t("explorer.range.label")
    : from && to
      ? t("explorer.range.buttonBetween", { from: day(from), to: day(to) })
      : from
        ? t("explorer.range.buttonSince", { from: day(from) })
        : t("explorer.range.buttonUntil", { to: day(to as string) });
  return (
    <div className="flex shrink-0 items-center" data-slot="date-range-filter">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            variant={active ? "secondary" : "outline"}
            size="sm"
            className={active ? "rounded-r-none" : undefined}
            disabled={disabled}
            data-slot="date-range-trigger"
          >
            <CalendarRange />
            <span className="max-w-56 truncate">{label}</span>
            {active && across === "period" ? (
              <span className="text-xs text-muted-foreground">
                {t("explorer.range.periodShort")}
              </span>
            ) : null}
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-80 space-y-3">
          <p className="text-sm font-medium">{t("explorer.range.label")}</p>
          <div className="flex flex-wrap items-end gap-2">
            <div className="space-y-1">
              <Label htmlFor="restore-range-from" className="text-xs text-muted-foreground">
                {t("explorer.range.from")}
              </Label>
              <Input
                id="restore-range-from"
                type="date"
                className="h-8 w-36"
                value={from ?? ""}
                max={to ?? undefined}
                onChange={(event) => onChange(event.target.value || null, to)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="restore-range-to" className="text-xs text-muted-foreground">
                {t("explorer.range.to")}
              </Label>
              <Input
                id="restore-range-to"
                type="date"
                className="h-8 w-36"
                value={to ?? ""}
                min={from ?? undefined}
                onChange={(event) => onChange(from, event.target.value || null)}
              />
            </div>
          </div>
          <div className="flex items-start gap-2">
            <Checkbox
              id="restore-range-across"
              checked={across === "period"}
              disabled={from === null || to === null}
              onCheckedChange={(checked) => onChange(from, to, checked === true ? "period" : null)}
            />
            <Label
              htmlFor="restore-range-across"
              className="text-xs font-normal leading-snug text-muted-foreground"
            >
              {t("explorer.range.across")}
            </Label>
          </div>
        </PopoverContent>
      </Popover>
      {active ? (
        <Button
          variant="secondary"
          size="icon-sm"
          className="h-8 rounded-l-none border-l border-background"
          onClick={() => onChange(null, null, null)}
          aria-label={t("explorer.range.clear")}
          disabled={disabled}
        >
          <X />
        </Button>
      ) : null}
    </div>
  );
}
