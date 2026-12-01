import { CalendarRange, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/**
 * Narrow the list to a date window: mail by when it arrived, appointments by when they start,
 * files by when they changed. Both days count. "Across the period" searches every restore point
 * of the window instead of only the selected one, so what was deleted in between shows too.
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
  const { t } = useTranslation("restore");
  const active = from !== null || to !== null;
  return (
    <fieldset className="min-w-0 space-y-1.5" disabled={disabled} data-slot="date-range-filter">
      <legend className="flex items-center gap-1.5 text-sm font-medium">
        <CalendarRange className="size-4 text-muted-foreground" aria-hidden="true" />
        {t("explorer.range.label")}
      </legend>
      <div className="flex flex-wrap items-end gap-2">
        <div className="space-y-1">
          <Label htmlFor="restore-range-from" className="text-xs text-muted-foreground">
            {t("explorer.range.from")}
          </Label>
          <Input
            id="restore-range-from"
            type="date"
            className="h-8 w-40"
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
            className="h-8 w-40"
            value={to ?? ""}
            min={from ?? undefined}
            onChange={(event) => onChange(from, event.target.value || null)}
          />
        </div>
        {active ? (
          <Button variant="ghost" size="sm" onClick={() => onChange(null, null, null)}>
            <X />
            {t("explorer.range.clear")}
          </Button>
        ) : null}
      </div>
      <div className="flex items-start gap-2">
        <Checkbox
          id="restore-range-across"
          checked={across === "period"}
          disabled={disabled || from === null || to === null}
          onCheckedChange={(checked) => onChange(from, to, checked === true ? "period" : null)}
        />
        <Label
          htmlFor="restore-range-across"
          className="text-xs font-normal leading-snug text-muted-foreground"
        >
          {t("explorer.range.across")}
        </Label>
      </div>
    </fieldset>
  );
}
