import { formatBytes } from "@/lib/format";

import { spanOf } from "../presenters.js";
import type {
  CapacityMap,
  CapacityMapBottleneck,
  CapacityMapFlowCategory,
  CapacityMapNode,
} from "./api.js";

/**
 * The words of the capacity map: a node's name and line under it, its facts in the detail panel,
 * a bottleneck as a sentence. Kept apart from the component so each case can be tested.
 *
 * Green is proof (green-is-proof.test.ts): nothing here is "fine" in green. A quiet node is the
 * neutral outline, running work is Lapis (`info`), and only attention and errors have a colour of
 * their own.
 */

type T = (key: string, values?: Record<string, unknown>) => string;

export const FLOW_CATEGORIES: readonly CapacityMapFlowCategory[] = [
  "backup",
  "restore",
  "check",
  "copy",
];

/** The series colour of each kind of flow; a copy's state overrides it (see {@link flowColor}). */
const CATEGORY_COLOR: Record<CapacityMapFlowCategory, string> = {
  backup: "var(--chart-info)",
  restore: "var(--chart-2)",
  check: "var(--chart-4)",
  copy: "var(--chart-3)",
};

export function categoryColor(category: CapacityMapFlowCategory): string {
  return CATEGORY_COLOR[category];
}

/** A copy that failed or lags says so in its colour; one at rest is drawn muted. */
export function flowColor(flow: { category: CapacityMapFlowCategory; state: string }): string {
  if (flow.category === "copy") {
    if (flow.state === "failed") return "var(--chart-destructive)";
    if (flow.state === "behind") return "var(--chart-warning)";
    if (flow.state === "current") return "var(--chart-muted)";
  }
  return CATEGORY_COLOR[flow.category];
}

export function rateText(bps: number, language: string): string {
  return `${formatBytes(Math.max(0, Math.round(bps)), language)}/s`;
}

export function spanText(days: number, t: T): string {
  const span = spanOf(days);
  return t(`span.${span.unit}`, { count: span.count });
}

/** A node's own name, or the name of what it stands for. */
export function nodeName(node: CapacityMapNode, t: T): string {
  if (node.kind === "server")
    return node.column === "server" ? t("map.kind.restow") : (node.name ?? t("map.kind.server"));
  if (node.kind === "more") return t("map.kind.more", { count: node.more ?? 0 });
  // The installation's own copy of its default storage has no name of its own.
  if (node.column === "copy" && node.name === null) return t("map.kind.installation_copy");
  return node.name ?? t(`map.kind.${node.kind}`);
}

/** The line under a node's name. */
export function nodeLine(
  node: CapacityMapNode,
  scope: { all: boolean },
  t: T,
  language: string,
): string {
  if (node.column === "server") {
    const server = node.server;
    if (!server || server.cpuPercent === null || server.memoryPercent === null) {
      return t("map.server.noLoad");
    }
    return t("map.server.load", {
      cpu: `${server.cpuPercent} %`,
      memory: `${server.memoryPercent} %`,
    });
  }
  const parts: string[] = [];
  if (node.column === "source") {
    if (node.running > 0) {
      parts.push(
        node.bps > 0
          ? t("map.sub.running", { count: node.running, rate: rateText(node.bps, language) })
          : t("map.sub.runningNoRate", { count: node.running }),
      );
    } else if (node.count !== null) {
      parts.push(t("map.sub.sources", { count: node.count }));
    } else {
      parts.push(t("map.sub.idle"));
    }
    if (node.name !== null && node.tenant && scope.all) parts.push(node.tenant.name);
    return parts.join(" · ");
  }
  // A target or copy target: its kind, its tenant over all tenants, what goes on there.
  if (node.kind !== "more" && node.name !== null) parts.push(t(`map.kind.${node.kind}`));
  if (scope.all && node.tenant) parts.push(node.tenant.name);
  if (node.running > 0) {
    parts.push(
      node.bps > 0
        ? t("map.sub.running", { count: node.running, rate: rateText(node.bps, language) })
        : t("map.sub.runningNoRate", { count: node.running }),
    );
  }
  return parts.length > 0 ? parts.join(" · ") : t("map.sub.idle");
}

/** The bar of a target (used against its size) or of the server (CPU), in percent; null without one. */
export function barPercent(node: CapacityMapNode): number | null {
  if (node.column === "server") return node.server?.cpuPercent ?? null;
  const fill = node.fill;
  if (!fill || fill.totalBytes === null || fill.totalBytes <= 0) return null;
  return Math.min(100, Math.round((fill.usedBytes / fill.totalBytes) * 100));
}

/** The figures under a node's bar: used and size, and when it runs full. */
export function fillTexts(
  node: CapacityMapNode,
  t: T,
  language: string,
): { used: string; forecast: string | null; soon: boolean } | null {
  if (node.column === "server") {
    const server = node.server;
    if (!server) return null;
    const running = Math.max(0, node.running);
    return {
      used:
        server.slots !== null
          ? t("map.server.slots", { running: Math.min(running, server.slots), slots: server.slots })
          : t("map.sub.runningNoRate", { count: running }),
      forecast: server.waiting > 0 ? t("map.server.waiting", { count: server.waiting }) : null,
      soon: server.waiting > 0,
    };
  }
  const fill = node.fill;
  if (!fill) return null;
  const used = formatBytes(fill.usedBytes, language);
  return {
    used:
      fill.totalBytes !== null
        ? t("map.fill.of", { used, total: formatBytes(fill.totalBytes, language) })
        : t("map.fill.used", { used }),
    forecast:
      fill.fullInDays !== null ? t("map.fill.full", { span: spanText(fill.fullInDays, t) }) : null,
    soon: fill.fullInDays !== null && fill.fullInDays <= 90,
  };
}

export interface Fact {
  key: string;
  label: string;
  value: string;
}

/** What the detail panel lists for a node. */
export function nodeFacts(node: CapacityMapNode, t: T, language: string): Fact[] {
  const facts: Fact[] = [];
  const add = (key: string, value: string) =>
    facts.push({ key, label: t(`map.detail.fact.${key}`), value });
  const unknown = t("map.detail.fact.unknown");
  if (node.column === "server") {
    const server = node.server;
    add("cpu", server?.cpuPercent != null ? `${server.cpuPercent} %` : unknown);
    add("memory", server?.memoryPercent != null ? `${server.memoryPercent} %` : unknown);
    add("running", String(node.running));
    add("slots", server?.slots != null ? String(server.slots) : unknown);
    add("waiting", String(server?.waiting ?? 0));
    if (server?.oldestWaitMinutes != null) {
      add("oldestWait", t("map.detail.fact.minutes", { count: server.oldestWaitMinutes }));
    }
    add("workers", String(server?.workers ?? 0));
    add("rate", node.bps > 0 ? rateText(node.bps, language) : "–");
    return facts;
  }
  if (node.tenant) add("tenant", node.tenant.name);
  if (node.count !== null) add("sources", String(node.count));
  add("running", String(node.running));
  add("rate", node.bps > 0 ? rateText(node.bps, language) : "–");
  if (node.fill) {
    add("used", formatBytes(node.fill.usedBytes, language));
    add(
      "total",
      node.fill.totalBytes !== null ? formatBytes(node.fill.totalBytes, language) : unknown,
    );
    add(
      "full",
      node.fill.fullInDays !== null ? spanText(node.fill.fullInDays, t) : t("map.fill.noForecast"),
    );
  }
  return facts;
}

/** A bottleneck as one sentence; the tenant is shown apart from it. */
export function bottleneckText(bottleneck: CapacityMapBottleneck, t: T): string {
  const target =
    bottleneck.target?.name ??
    (bottleneck.target ? t("map.kind.installation_default") : t("map.kind.restow"));
  switch (bottleneck.kind) {
    case "full_soon":
      return t("map.bottlenecks.full_soon", { target, span: spanText(bottleneck.days ?? 0, t) });
    case "copy_failed":
    case "copy_behind":
      return t(`map.bottlenecks.${bottleneck.kind}`, { target, count: bottleneck.count ?? 0 });
    case "waiting":
      return t("map.bottlenecks.waiting", {
        count: bottleneck.count ?? 0,
        minutes: bottleneck.minutes ?? 0,
      });
    case "server_load":
      return t("map.bottlenecks.server_load", { percent: bottleneck.percent ?? 0 });
    case "target_error":
      return t("map.bottlenecks.target_error", { target });
  }
}

/** The line in the header: what runs, what waits, how much moves. */
export function totalsText(map: Pick<CapacityMap, "totals">, t: T, language: string): string {
  return t("map.totals", {
    running: map.totals.running,
    waiting: map.totals.waiting,
    rate: rateText(map.totals.bps, language),
  });
}
