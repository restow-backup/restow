import { useTranslation } from "react-i18next";

import { formatBytes, formatDateTime, formatRelative } from "@/lib/format";
import type { Tone } from "../presenters";
import type { NodeStatusDto } from "../types";
import { ToneLine } from "./status";

/** A line of the node's status: its text key, values and tone. */
export interface NodeStatusLine {
  key: string;
  tone: Tone;
  values?: Record<string, string | number>;
}

/** How the node runs decides what it protects against (docs/STORAGE-NODE.md, sections 0 and 14). */
export function deliveryKey(delivery: string | null): string {
  return delivery === "iso"
    ? "node.status.deliveryIso"
    : delivery === "image"
      ? "node.status.deliveryImage"
      : "node.status.deliveryBinary";
}

/**
 * The lines of a storage node's status on its repository card: how it runs, when Restow last
 * verified its status, space, locks, clock, the server's last write, and every open finding.
 */
export function nodeStatusLines(status: NodeStatusDto, language: string): NodeStatusLine[] {
  const lines: NodeStatusLine[] = [];
  const checked = formatRelative(status.sampledAt, language) ?? status.sampledAt;
  if (!status.ok) {
    lines.push({
      key: status.findings.includes("status_unsigned")
        ? "node.status.unsigned"
        : "node.status.unreachable",
      tone: "destructive",
      values: { when: checked, error: status.error?.message ?? "" },
    });
    return lines;
  }
  lines.push({
    key: deliveryKey(status.delivery),
    tone: "neutral",
    values: { version: status.version ?? "" },
  });
  lines.push({ key: "node.status.checked", tone: "neutral", values: { when: checked } });
  if (status.appliance) {
    const { poolState, profile, disks, missing } = status.appliance;
    lines.push({
      key: "node.status.pool",
      tone:
        poolState === "ok"
          ? "neutral"
          : poolState === "degraded" || poolState === "missing"
            ? "destructive"
            : "warning",
      values: { state: poolState, profile: profile ?? "", disks, missing },
    });
  }
  if (status.space && status.space.totalBytes > 0) {
    const used = status.space.totalBytes - status.space.freeBytes;
    const percent = Math.round((used / status.space.totalBytes) * 100);
    lines.push({
      key: "node.status.space",
      tone: percent >= 90 ? "destructive" : percent >= 80 ? "warning" : "neutral",
      values: {
        used: formatBytes(used, language),
        total: formatBytes(status.space.totalBytes, language),
        percent,
      },
    });
  }
  if (status.occupancy && status.occupancy.lockedBytes > 0 && status.occupancy.lockedUntil) {
    lines.push({
      key: "node.status.locked",
      tone: "neutral",
      values: {
        bytes: formatBytes(status.occupancy.lockedBytes, language),
        until:
          formatDateTime(status.occupancy.lockedUntil, language) ?? status.occupancy.lockedUntil,
      },
    });
  }
  if (status.clockPendingSeconds > 0) {
    lines.push({
      key: "node.status.clockPending",
      tone: "warning",
      values: { hours: Math.round(status.clockPendingSeconds / 3600) },
    });
  } else if (status.findings.includes("clock_offset")) {
    lines.push({ key: "node.status.clockOffset", tone: "warning" });
  }
  if (status.lastWrite) {
    lines.push({
      key: "node.status.lastWrite",
      tone: "neutral",
      values: { when: formatRelative(status.lastWrite, language) ?? status.lastWrite },
    });
  }
  if (status.findings.includes("certificates_refused")) {
    lines.push({
      key: "node.status.certificatesRefused",
      tone: "warning",
      values: { count: status.refusedCertificates },
    });
  }
  if (status.findings.includes("full_soon")) {
    lines.push({ key: "node.status.fullSoon", tone: "warning" });
  }
  const update = status.update;
  if (update?.lastFallback && status.findings.includes("update_fallback")) {
    lines.push({
      key: "node.status.updateFallback",
      tone: "destructive",
      values: {
        version: update.lastFallback.version,
        when: formatDateTime(update.lastFallback.at, language) ?? update.lastFallback.at,
      },
    });
  }
  if (update?.staged) {
    lines.push({
      key: update.window === "off" ? "node.status.updateStagedManual" : "node.status.updateStaged",
      tone: "neutral",
      values: { version: update.staged, window: update.window ?? "" },
    });
  }
  if (update?.lastError) {
    lines.push({
      key: "node.status.updateFailed",
      tone: "warning",
      values: { error: update.lastError },
    });
  }
  if (status.mail && !status.mail.configured) {
    lines.push({ key: "node.status.mailOff", tone: "neutral" });
  } else if (status.mail?.lastError) {
    lines.push({
      key: "node.status.mailFailed",
      tone: "warning",
      values: { error: status.mail.lastError },
    });
  }
  return lines;
}

/** The node's status page: its address with the port the node reports. */
export function statusPageUrl(
  nodeUrl: string | undefined,
  port: number | null | undefined,
): string | null {
  if (!nodeUrl || !port) {
    return null;
  }
  try {
    const url = new URL(nodeUrl);
    url.port = String(port);
    return url.origin;
  } catch {
    return null;
  }
}

export function NodeStatusSection({
  status,
  nodeUrl,
}: {
  status: NodeStatusDto | null | undefined;
  nodeUrl?: string;
}) {
  const { t, i18n } = useTranslation("storage");
  if (status === undefined) {
    return null;
  }
  if (status === null) {
    return (
      <ToneLine tone="neutral" className="text-xs">
        {t("node.status.notYet")}
      </ToneLine>
    );
  }
  return (
    <div className="space-y-1.5" data-slot="node-status">
      {nodeStatusLines(status, i18n.language).map((line) => (
        <ToneLine key={line.key} tone={line.tone}>
          {t(line.key, line.values)}
        </ToneLine>
      ))}
      {statusPageUrl(nodeUrl, status.statusPort) ? (
        <a
          className="text-xs text-primary underline-offset-4 hover:underline"
          href={statusPageUrl(nodeUrl, status.statusPort) ?? undefined}
          target="_blank"
          rel="noreferrer noopener"
        >
          {t("node.status.statusPage")}
        </a>
      ) : null}
    </div>
  );
}
