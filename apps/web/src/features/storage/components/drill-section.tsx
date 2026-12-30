import { ShieldAlert } from "lucide-react";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/sonner";
import { formatBytes, formatRelative } from "@/lib/format";
import type { Tone } from "../presenters";
import { storageErrorKey } from "../presenters";
import type { DrillKind, DrillStateDto, StorageTargetDto } from "../types";
import { useRequestDrill } from "../use-storage";
import { ToneLine } from "./status";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A drill that has not run for this long (the worker runs it weekly or monthly) is late. */
const LATE_MS: Record<DrillKind, number> = {
  delete_attempt: 8 * DAY_MS,
  server_lost: 32 * DAY_MS,
  copy_instead: 32 * DAY_MS,
  whole_object: 95 * DAY_MS,
};
/** The order on the card. */
const ORDER: readonly DrillKind[] = [
  "delete_attempt",
  "server_lost",
  "whole_object",
  "copy_instead",
];

export interface DrillLine {
  key: string;
  tone: Tone;
  values?: Record<string, string | number>;
}

/**
 * The lines of one emergency drill of a storage target (docs/STORAGE-NODE.md 13): its last run and
 * what the target did, the last pass when the last run was not one, a request that waits, and a
 * drill that is late. Green only for a passed run: that is the proof.
 */
export function drillLines(
  kind: DrillKind,
  drill: DrillStateDto,
  language: string,
  stepLabel: (step: string) => string = (step) => step,
  now: Date = new Date(),
): DrillLine[] {
  const when = (iso: string | null) => (iso ? (formatRelative(iso, language) ?? iso) : "");
  const base = `drill.${kind}`;
  const lines: DrillLine[] = [];
  const last = drill.last;
  if (!last) {
    lines.push({ key: drill.queued ? "drill.firstQueued" : `${base}.never`, tone: "neutral" });
    return lines;
  }
  const values: Record<string, string | number> = {
    when: when(last.startedAt),
    seconds: Math.max(1, Math.round((last.durationMs ?? 0) / 1000)),
    size: formatBytes(last.bytes ?? 0, language),
  };
  if (last.status === "passed") {
    lines.push({ key: `${base}.passed`, tone: "ok", values });
  } else if (last.status === "failed") {
    lines.push({
      key: `${base}.failed`,
      tone: "destructive",
      values: {
        ...values,
        steps: last.steps
          .filter((step) => step.result === "failed")
          .map((step) => stepLabel(step.step))
          .join(", "),
      },
    });
  } else if (last.status === "skipped") {
    lines.push({ key: `${base}.skipped`, tone: "neutral", values });
  } else {
    lines.push({
      key: `${base}.error`,
      tone: "warning",
      values: { ...values, error: last.errorMessage ?? "" },
    });
  }
  if (last.status !== "passed" && drill.lastPassedAt) {
    lines.push({
      key: "drill.lastPassed",
      tone: "neutral",
      values: { when: when(drill.lastPassedAt) },
    });
  }
  if (drill.queued) {
    lines.push({ key: "drill.queued", tone: "neutral" });
  } else if (last.startedAt && now.getTime() - new Date(last.startedAt).getTime() > LATE_MS[kind]) {
    lines.push({ key: "drill.late", tone: "warning", values: { when: when(last.startedAt) } });
  }
  return lines;
}

export function DrillSection({ target }: { target: StorageTargetDto }) {
  const { t, i18n } = useTranslation("storage");
  const { t: tc } = useTranslation();
  const request = useRequestDrill();
  const drills = target.drills;
  const kinds = ORDER.filter((kind) => drills?.[kind]);
  if (!drills || kinds.length === 0) {
    return null;
  }
  const run = (kind: DrillKind) =>
    request.mutate(
      { targetId: target.id, kind },
      {
        onSuccess: () => toast.success(t("drill.requested")),
        onError: (error) => toast.error(tc(storageErrorKey(error))),
      },
    );
  return (
    <section aria-label={t("drill.title")} className="space-y-2" data-slot="drills">
      {kinds.map((kind) => {
        const drill = drills[kind] as DrillStateDto;
        return (
          <div key={kind} className="space-y-1" data-drill={kind}>
            {drillLines(kind, drill, i18n.language, (step) => t(`drill.step.${step}`)).map(
              (line) => (
                <ToneLine key={line.key} tone={line.tone} className="text-xs">
                  {t(line.key, line.values)}
                </ToneLine>
              ),
            )}
            {target.canManage && !drill.queued ? (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => run(kind)}
                loading={request.isPending && request.variables?.kind === kind}
              >
                {request.isPending && request.variables?.kind === kind ? null : <ShieldAlert />}
                {t(`drill.${kind}.run`)}
              </Button>
            ) : null}
          </div>
        );
      })}
    </section>
  );
}
