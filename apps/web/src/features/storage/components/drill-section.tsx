import { Check, Circle, ShieldAlert, TriangleAlert, X } from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";

import { ConfirmDialog } from "@/components/kit";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { toast } from "@/components/ui/sonner";
import { formatBytes, formatDateTime, formatRelative } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { Tone } from "../presenters";
import { storageErrorKey } from "../presenters";
import type {
  AutomaticDrillKind,
  DrillKind,
  DrillStateDto,
  GuidedDrillKind,
  GuidedStepDto,
  StorageTargetDto,
} from "../types";
import { useCancelDrill, useConfirmDrillStep, useRequestDrill } from "../use-storage";
import { TONE_TEXT, ToneLine } from "./status";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A drill that has not run for this long (the worker runs it weekly or monthly) is late. */
const LATE_MS: Record<AutomaticDrillKind, number> = {
  delete_attempt: 8 * DAY_MS,
  server_lost: 32 * DAY_MS,
  copy_instead: 32 * DAY_MS,
  whole_object: 95 * DAY_MS,
};
/** A guided drill is due every six months (packages/core GUIDED_DRILL_EVERY_MS). */
export const GUIDED_DUE_MS = 182 * DAY_MS;
const GUIDED: readonly string[] = ["new_instance", "disk_failure", "silence"];
export function isGuided(kind: DrillKind): kind is GuidedDrillKind {
  return GUIDED.includes(kind);
}
/** The order on the card. */
const ORDER: readonly DrillKind[] = [
  "delete_attempt",
  "server_lost",
  "whole_object",
  "copy_instead",
  "new_instance",
  "disk_failure",
  "silence",
];
/** Which steps the person confirms; the others Restow sees in the node's status. */
const CONFIRMED: Record<GuidedDrillKind, readonly string[]> = {
  new_instance: ["prepared", "restore_points", "sample", "cleaned_up"],
  disk_failure: ["mail_received"],
  silence: ["mail_received"],
};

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
  if (isGuided(kind)) {
    return guidedLines(kind, drill, language, stepLabel, now);
  }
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
  } else if (
    last.startedAt &&
    now.getTime() - new Date(last.startedAt).getTime() > LATE_MS[kind as AutomaticDrillKind]
  ) {
    lines.push({ key: "drill.late", tone: "warning", values: { when: when(last.startedAt) } });
  }
  return lines;
}

/**
 * The lines of a guided drill: the run going on (and until when a silence lasts), else its last
 * run; and a hint with the button when it never passed or the last pass is over six months old.
 */
function guidedLines(
  kind: GuidedDrillKind,
  drill: DrillStateDto,
  language: string,
  stepLabel: (step: string) => string,
  now: Date,
): DrillLine[] {
  const when = (iso: string | null) => (iso ? (formatRelative(iso, language) ?? iso) : "");
  const base = `drill.${kind}`;
  const lines: DrillLine[] = [];
  const running = drill.running;
  if (running) {
    lines.push({
      key: "drill.running",
      tone: "neutral",
      values: { when: when(running.startedAt), by: running.requestedBy ?? "" },
    });
    if (running.pauseEnds && new Date(running.pauseEnds).getTime() > now.getTime()) {
      lines.push({
        key: "drill.silence.pausedUntil",
        tone: "neutral",
        values: { until: formatDateTime(running.pauseEnds, language) ?? running.pauseEnds },
      });
    }
    return lines;
  }
  const last = drill.last;
  if (!last) {
    lines.push({ key: `${base}.never`, tone: "neutral" });
  } else if (last.status === "passed") {
    lines.push({ key: `${base}.passed`, tone: "ok", values: { when: when(last.startedAt) } });
  } else if (last.status === "failed") {
    lines.push({
      key: `${base}.failed`,
      tone: "destructive",
      values: {
        when: when(last.startedAt),
        steps: last.steps
          .filter((step) => step.result === "failed")
          .map((step) => stepLabel(step.step))
          .join(", "),
      },
    });
  } else if (last.status === "cancelled") {
    lines.push({ key: "drill.cancelled", tone: "neutral", values: { when: when(last.startedAt) } });
  } else {
    lines.push({
      key: `${base}.error`,
      tone: "warning",
      values: { when: when(last.startedAt), error: last.errorMessage ?? "" },
    });
  }
  if (last && last.status !== "passed" && drill.lastPassedAt) {
    lines.push({
      key: "drill.lastPassed",
      tone: "neutral",
      values: { when: when(drill.lastPassedAt) },
    });
  }
  if (!drill.lastPassedAt) {
    lines.push({ key: "drill.guidedNever", tone: "warning" });
  } else if (now.getTime() - new Date(drill.lastPassedAt).getTime() > GUIDED_DUE_MS) {
    lines.push({
      key: "drill.guidedDue",
      tone: "warning",
      values: { when: when(drill.lastPassedAt) },
    });
  }
  return lines;
}

const STEP_ICON = {
  open: Circle,
  ok: Check,
  failed: X,
  error: TriangleAlert,
} as const;
const STEP_TEXT = {
  open: TONE_TEXT.neutral,
  ok: TONE_TEXT.ok,
  failed: TONE_TEXT.destructive,
  error: TONE_TEXT.warning,
} as const;

/** The steps of a running guided drill, with "Done" and "Did not work" where the person answers. */
function GuidedChecklist({
  target,
  kind,
  steps,
}: {
  target: StorageTargetDto;
  kind: GuidedDrillKind;
  steps: GuidedStepDto[];
}) {
  const { t, i18n } = useTranslation("storage");
  const { t: tc } = useTranslation();
  const confirm = useConfirmDrillStep();
  const [notes, setNotes] = React.useState<Record<string, string>>({});
  const answer = (step: string, result: "ok" | "failed") =>
    confirm.mutate(
      { targetId: target.id, kind, step, result, note: notes[step] ?? "" },
      { onError: (error) => toast.error(tc(storageErrorKey(error))) },
    );
  return (
    <ol className="space-y-2 rounded-md border p-2" data-slot="guided-steps">
      {steps.map((step) => {
        const Icon = STEP_ICON[step.result];
        const byPerson = CONFIRMED[kind].includes(step.step);
        const pending = confirm.isPending && confirm.variables?.step === step.step;
        return (
          <li key={step.step} className="space-y-1" data-step={step.step} data-result={step.result}>
            <div className="flex items-start gap-1.5 text-xs">
              <Icon
                aria-hidden="true"
                className={cn("mt-0.5 size-4 shrink-0", STEP_TEXT[step.result])}
              />
              <div className="space-y-0.5">
                <p className="font-medium">{t(`drill.guided.${kind}.${step.step}.label`)}</p>
                <p className="text-muted-foreground">
                  {t(`drill.guided.${kind}.${step.step}.help`)}
                </p>
                {step.result !== "open" ? (
                  <p className="text-muted-foreground">
                    {t(byPerson ? "drill.guided.confirmedBy" : "drill.guided.seen", {
                      when: formatDateTime(step.at ?? null, i18n.language) ?? "",
                      by: step.by ?? "",
                      answer: step.answer,
                    })}
                  </p>
                ) : byPerson ? null : (
                  <p className="text-muted-foreground">{t("drill.guided.waits")}</p>
                )}
              </div>
            </div>
            {byPerson && step.result === "open" && target.canManage ? (
              <div className="flex flex-wrap items-center gap-2 pl-6">
                <Input
                  className="h-8 max-w-xs text-xs"
                  value={notes[step.step] ?? ""}
                  placeholder={t("drill.guided.note")}
                  aria-label={t("drill.guided.note")}
                  onChange={(event) => setNotes({ ...notes, [step.step]: event.target.value })}
                />
                <Button
                  size="sm"
                  variant="outline"
                  loading={pending}
                  onClick={() => answer(step.step, "ok")}
                >
                  {t("drill.guided.done")}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={pending}
                  onClick={() => answer(step.step, "failed")}
                >
                  {t("drill.guided.notWorked")}
                </Button>
              </div>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}

export function DrillSection({ target }: { target: StorageTargetDto }) {
  const { t, i18n } = useTranslation("storage");
  const { t: tc } = useTranslation();
  const request = useRequestDrill();
  const cancel = useCancelDrill();
  const drills = target.drills;
  const kinds = ORDER.filter((kind) => drills?.[kind]);
  if (!drills || kinds.length === 0) {
    return null;
  }
  const run = (kind: DrillKind) =>
    request.mutate(
      { targetId: target.id, kind },
      {
        onSuccess: () =>
          toast.success(t(isGuided(kind) ? "drill.guided.started" : "drill.requested")),
        onError: (error) => toast.error(tc(storageErrorKey(error))),
      },
    );
  return (
    <section aria-label={t("drill.title")} className="space-y-2" data-slot="drills">
      {kinds.map((kind) => {
        const drill = drills[kind] as DrillStateDto;
        const lines = drillLines(kind, drill, i18n.language, (step) =>
          isGuided(kind) ? t(`drill.guided.${kind}.${step}.label`) : t(`drill.step.${step}`),
        );
        if (isGuided(kind)) {
          return (
            <div key={kind} className="space-y-1" data-drill={kind}>
              {lines.map((line) => (
                <ToneLine key={line.key} tone={line.tone} className="text-xs">
                  {t(line.key, line.values)}
                </ToneLine>
              ))}
              {drill.running ? (
                <>
                  <GuidedChecklist target={target} kind={kind} steps={drill.running.steps} />
                  {target.canManage ? (
                    <ConfirmDialog
                      trigger={
                        <Button variant="ghost" size="sm">
                          {t("drill.guided.cancel")}
                        </Button>
                      }
                      title={t("drill.guided.cancelTitle")}
                      description={t("drill.guided.cancelDescription")}
                      confirmLabel={t("drill.guided.cancel")}
                      destructive
                      pending={cancel.isPending}
                      error={cancel.error ? tc(storageErrorKey(cancel.error)) : undefined}
                      onConfirm={async () => {
                        await cancel.mutateAsync({ targetId: target.id, kind });
                      }}
                    />
                  ) : null}
                </>
              ) : target.canManage ? (
                <ConfirmDialog
                  trigger={
                    <Button variant="ghost" size="sm">
                      <ShieldAlert />
                      {t(`drill.${kind}.run`)}
                    </Button>
                  }
                  title={t(`drill.${kind}.startTitle`)}
                  description={t(`drill.${kind}.startDescription`)}
                  confirmLabel={t("drill.guided.start")}
                  pending={request.isPending && request.variables?.kind === kind}
                  error={
                    request.error && request.variables?.kind === kind
                      ? tc(storageErrorKey(request.error))
                      : undefined
                  }
                  onConfirm={async () => {
                    await request.mutateAsync({ targetId: target.id, kind });
                    toast.success(t("drill.guided.started"));
                  }}
                />
              ) : null}
            </div>
          );
        }
        return (
          <div key={kind} className="space-y-1" data-drill={kind}>
            {lines.map((line) => (
              <ToneLine key={line.key} tone={line.tone} className="text-xs">
                {t(line.key, line.values)}
              </ToneLine>
            ))}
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
