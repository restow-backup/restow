import type { NodeStatus } from "./node.js";

/**
 * What Restow makes of a storage node's signed status (docs/STORAGE-NODE.md, section 11): the
 * findings that become alerts at the repository, and the forecast "full in N days". Pure, so the
 * worker that fetches the status and the API that shows it agree.
 *
 * Thresholds (the draft's proposal): space used 80 % (warning) and 90 % (error), full in less than
 * 14 days, any clock jump waiting for confirmation, the node's time more than 10 minutes from
 * Restow's, certificates refused since the last sample, a status that does not verify, a node
 * that cannot be reached.
 */

export const NODE_SPACE_WARNING = 0.8;
export const NODE_SPACE_ERROR = 0.9;
export const NODE_FULL_SOON_DAYS = 14;
export const NODE_CLOCK_OFFSET_SECONDS = 10 * 60;
/** A fallback after an update is reported for this long after it happened. */
export const NODE_FALLBACK_DAYS = 14;

export type NodeFindingCode =
  | "unreachable"
  | "status_unsigned"
  | "space_high"
  | "space_critical"
  | "full_soon"
  | "clock_pending"
  | "clock_offset"
  | "clock_not_saved"
  | "certificates_refused"
  | "scan_failed"
  // The appliance's disks (agent/internal/appliance/pool, Status.Findings).
  | "pool_missing"
  | "pool_degraded"
  | "pool_unmirrored"
  | "disk_errors"
  | "scrub_uncorrectable"
  | "scrub_overdue"
  | "disk_smart"
  // The appliance's service can write outside its data area (agent/internal/store confine.go).
  | "confinement_broken"
  // The appliance's updates (agent/internal/appliance/nodeupdate): a version fell back.
  | "update_fallback";

const APPLIANCE_CODES: ReadonlySet<string> = new Set([
  "pool_missing",
  "pool_degraded",
  "pool_unmirrored",
  "disk_errors",
  "scrub_uncorrectable",
  "scrub_overdue",
  "disk_smart",
  "confinement_broken",
]);

export interface NodeFinding {
  readonly code: NodeFindingCode;
  readonly level: "warning" | "error";
  /** Numbers and short texts the message is built from; never keys or contents. */
  readonly values: Readonly<Record<string, number | string>>;
}

/** The part of the previous sample a finding compares with. */
export interface PreviousNodeSample {
  readonly startedAt: string | null;
  readonly refusedCertificates: number | null;
}

export interface NodeFindingInput {
  readonly status: NodeStatus | null;
  /** Why the status could not be fetched or verified, when it could not. */
  readonly error: { readonly code: string; readonly message: string } | null;
  readonly now: Date;
  readonly previous?: PreviousNodeSample | null;
  /** From {@link daysUntilFull}; null when there is too little history. */
  readonly fullInDays?: number | null;
}

/** The share of the space in use, or null when the node reports none. */
export function nodeSpaceUsed(status: Pick<NodeStatus, "space">): number | null {
  const space = status.space;
  if (!space || space.totalBytes <= 0) {
    return null;
  }
  return (space.totalBytes - space.freeBytes) / space.totalBytes;
}

export function nodeFindings(input: NodeFindingInput): NodeFinding[] {
  if (!input.status) {
    const unsigned = input.error?.code === "node_status_signature";
    return [
      {
        code: unsigned ? "status_unsigned" : "unreachable",
        level: "error",
        values: { error: (input.error?.message ?? "no answer").slice(0, 300) },
      },
    ];
  }
  const status = input.status;
  const findings: NodeFinding[] = [];
  const used = nodeSpaceUsed(status);
  if (used !== null && used >= NODE_SPACE_ERROR) {
    findings.push({
      code: "space_critical",
      level: "error",
      values: { percent: Math.round(used * 100) },
    });
  } else if (used !== null && used >= NODE_SPACE_WARNING) {
    findings.push({
      code: "space_high",
      level: "warning",
      values: { percent: Math.round(used * 100) },
    });
  }
  if (
    input.fullInDays !== undefined &&
    input.fullInDays !== null &&
    input.fullInDays < NODE_FULL_SOON_DAYS
  ) {
    findings.push({
      code: "full_soon",
      level: "warning",
      values: { days: Math.max(0, Math.floor(input.fullInDays)) },
    });
  }
  if (status.clock.pendingSeconds > 0) {
    findings.push({
      code: "clock_pending",
      level: "warning",
      values: { hours: Math.round(status.clock.pendingSeconds / 3600) },
    });
  }
  const nodeTime = Date.parse(status.time);
  if (Number.isFinite(nodeTime)) {
    const offset = Math.round((nodeTime - input.now.getTime()) / 1000);
    if (Math.abs(offset) > NODE_CLOCK_OFFSET_SECONDS) {
      findings.push({
        code: "clock_offset",
        level: "warning",
        values: { minutes: Math.round(offset / 60) },
      });
    }
  }
  if (status.clock.saveError) {
    findings.push({
      code: "clock_not_saved",
      level: "warning",
      values: { error: status.clock.saveError.slice(0, 300) },
    });
  }
  const previous = input.previous;
  if (
    previous &&
    previous.startedAt === status.startedAt &&
    previous.refusedCertificates !== null &&
    status.interface.refusedCertificates > previous.refusedCertificates
  ) {
    findings.push({
      code: "certificates_refused",
      level: "warning",
      values: { count: status.interface.refusedCertificates - previous.refusedCertificates },
    });
  }
  // The appliance judges its own disks; one finding per code (several failing disks are one).
  const seen = new Set<string>();
  for (const finding of status.applianceFindings ?? []) {
    if (!APPLIANCE_CODES.has(finding.code) || seen.has(finding.code)) {
      continue;
    }
    seen.add(finding.code);
    findings.push({
      code: finding.code as NodeFindingCode,
      level: finding.level === "error" ? "error" : "warning",
      values: { text: finding.text.slice(0, 300) },
    });
  }
  const fallback = status.update?.lastFallback;
  const fallbackAt = fallback ? Date.parse(fallback.at) : Number.NaN;
  if (
    fallback &&
    Number.isFinite(fallbackAt) &&
    input.now.getTime() - fallbackAt < NODE_FALLBACK_DAYS * 86_400_000
  ) {
    findings.push({
      code: "update_fallback",
      level: "warning",
      values: {
        version: fallback.version.slice(0, 64),
        running: (status.update?.running ?? status.version).slice(0, 64),
      },
    });
  }
  if (status.occupancyError) {
    findings.push({
      code: "scan_failed",
      level: "warning",
      values: { error: status.occupancyError.slice(0, 300) },
    });
  }
  return findings;
}

/**
 * Days until the node is full at the growth of the given samples (least squares over the bytes in
 * use), or null with less than a day of history or no growth.
 */
export function daysUntilFull(
  samples: readonly { readonly at: Date; readonly usedBytes: number }[],
  totalBytes: number,
): number | null {
  if (samples.length < 2 || totalBytes <= 0) {
    return null;
  }
  const first = samples.reduce((a, b) => (a.at < b.at ? a : b));
  const last = samples.reduce((a, b) => (a.at > b.at ? a : b));
  const spanDays = (last.at.getTime() - first.at.getTime()) / 86_400_000;
  if (spanDays < 1) {
    return null;
  }
  const points = samples.map((sample) => ({
    x: (sample.at.getTime() - first.at.getTime()) / 86_400_000,
    y: sample.usedBytes,
  }));
  const n = points.length;
  const meanX = points.reduce((sum, p) => sum + p.x, 0) / n;
  const meanY = points.reduce((sum, p) => sum + p.y, 0) / n;
  const sxx = points.reduce((sum, p) => sum + (p.x - meanX) ** 2, 0);
  const sxy = points.reduce((sum, p) => sum + (p.x - meanX) * (p.y - meanY), 0);
  const perDay = sxx > 0 ? sxy / sxx : 0;
  if (perDay <= 0) {
    return null;
  }
  return Math.max(0, (totalBytes - last.usedBytes) / perDay);
}

/** The findings newly present compared with the previous sample's codes: what to announce. */
export function newFindings(
  current: readonly NodeFinding[],
  previousCodes: readonly string[] | null,
): NodeFinding[] {
  const before = new Set(previousCodes ?? []);
  // certificates_refused is new by construction (it compares with the previous sample).
  return current.filter(
    (finding) => finding.code === "certificates_refused" || !before.has(finding.code),
  );
}
