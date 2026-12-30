import { ShieldAlert } from "lucide-react";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/sonner";
import { formatRelative } from "@/lib/format";
import type { Tone } from "../presenters";
import { storageErrorKey } from "../presenters";
import type { NodeDrillDto } from "../types";
import { useRequestNodeDrill } from "../use-storage";
import { ToneLine } from "./status";

/** A drill that has not run for this long (the worker runs it weekly) is said to be late. */
const LATE_MS = 8 * 24 * 60 * 60 * 1000;

export interface NodeDrillLine {
  key: string;
  tone: Tone;
  values?: Record<string, string | number>;
}

/**
 * The lines of a storage node's emergency drill (docs/STORAGE-NODE.md 13): the last delete
 * attempt and what the node did, the last pass when the last run was not one, a request that
 * waits, and a drill that is late.
 */
export function nodeDrillLines(
  drill: NodeDrillDto,
  language: string,
  stepLabel: (step: string) => string = (step) => step,
  now: Date = new Date(),
): NodeDrillLine[] {
  const when = (iso: string | null) => (iso ? (formatRelative(iso, language) ?? iso) : "");
  const lines: NodeDrillLine[] = [];
  const last = drill.last;
  if (!last) {
    lines.push({
      key: drill.queued ? "node.drill.firstQueued" : "node.drill.never",
      tone: "neutral",
    });
    return lines;
  }
  if (last.status === "passed") {
    lines.push({
      key: "node.drill.passed",
      tone: "ok",
      values: {
        when: when(last.startedAt),
        seconds: Math.max(1, Math.round((last.durationMs ?? 0) / 1000)),
      },
    });
  } else if (last.status === "failed") {
    lines.push({
      key: "node.drill.failed",
      tone: "destructive",
      values: {
        when: when(last.startedAt),
        steps: last.steps
          .filter((step) => step.result === "failed")
          .map((step) => stepLabel(step.step))
          .join(", "),
      },
    });
  } else {
    lines.push({
      key: "node.drill.error",
      tone: "warning",
      values: { when: when(last.startedAt), error: last.errorMessage ?? "" },
    });
  }
  if (last.status !== "passed" && drill.lastPassedAt) {
    lines.push({
      key: "node.drill.lastPassed",
      tone: "neutral",
      values: { when: when(drill.lastPassedAt) },
    });
  }
  if (drill.queued) {
    lines.push({ key: "node.drill.queued", tone: "neutral" });
  } else if (last.startedAt && now.getTime() - new Date(last.startedAt).getTime() > LATE_MS) {
    lines.push({ key: "node.drill.late", tone: "warning", values: { when: when(last.startedAt) } });
  }
  return lines;
}

export function NodeDrillSection({
  targetId,
  drill,
  canManage,
}: {
  targetId: string;
  drill: NodeDrillDto | null | undefined;
  canManage: boolean;
}) {
  const { t, i18n } = useTranslation("storage");
  const { t: tc } = useTranslation();
  const request = useRequestNodeDrill();
  if (!drill) {
    return null;
  }
  const run = () =>
    request.mutate(targetId, {
      onSuccess: () => toast.success(t("node.drill.requested")),
      onError: (error) => toast.error(tc(storageErrorKey(error))),
    });
  return (
    <section aria-label={t("node.drill.title")} className="space-y-1.5" data-slot="node-drill">
      {nodeDrillLines(drill, i18n.language, (step) => t(`node.drill.step.${step}`)).map((line) => (
        <ToneLine key={line.key} tone={line.tone} className="text-xs">
          {t(line.key, line.values)}
        </ToneLine>
      ))}
      {canManage && !drill.queued ? (
        <Button variant="ghost" size="sm" onClick={run} loading={request.isPending}>
          {request.isPending ? null : <ShieldAlert />}
          {t("node.drill.run")}
        </Button>
      ) : null}
    </section>
  );
}
