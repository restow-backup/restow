/**
 * Storage nodes, watched (docs/STORAGE-NODE.md, section 11): every ten minutes the worker fetches
 * the signed status of every storage node that is a primary or a copy, checks the signature
 * against the certificate kept at pairing (packages/core node.ts), and writes a sample
 * (`storage_node_samples`, 30 days). What the sample finds (packages/core node-status.ts) is
 * compared with the previous sample of the target: a finding that was not there before is
 * announced once as `storage.node_alert`, so an episode raises one alert, not one every ten
 * minutes. A node that does not answer once is noted but not announced; twice in a row it is.
 *
 * Runs with the endpoint monitor every five minutes; a node sampled less than ten minutes ago is
 * skipped. At most {@link MAX_NODES_PER_PASS} nodes per pass, the longest unsampled first.
 */
import {
  daysUntilFull,
  type NodeStatus,
  NodeStorageBackend,
  newFindings,
  nodeFindings,
  openStorageTarget,
  type SecretReader,
} from "@restow/core";
import { STORAGE_NODE_SAMPLE_RETENTION_DAYS, storageNodeSamples, storageTargets } from "@restow/db";
import { and, desc, eq, gte, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { EndpointJobDeps } from "./endpoints/common.js";
import { PgSecretReader, tenantRunner, withTenantTx } from "./handlers/framework.js";
import type { TenantTx } from "./progress.js";
import { raiseEvents } from "./reporting.js";

const MINUTE_MS = 60_000;
/** How often a node is asked. */
export const NODE_SAMPLE_EVERY_MS = 10 * MINUTE_MS;
export const MAX_NODES_PER_PASS = 50;
/** How long one node may take to answer. */
const NODE_TIMEOUT_MS = 20_000;
/** The growth that the forecast is drawn from. */
const FORECAST_DAYS = 7;
/** Stored for a node that did not answer once: noted, not announced. */
export const UNREACHABLE_ONCE = "unreachable_once";

export const NODE_ALERT_EVENT = "storage.node_alert";

export interface NodeSampleSummary {
  sampled: number;
  alerts: number;
  removed: number;
}

/** Fetches one node's status; replaced in tests. */
export type NodeStatusFetcher = (
  target: { id: string; kind: string; config: unknown; secretRef: string | null },
  secrets: SecretReader,
) => Promise<NodeStatus>;

export const fetchNodeStatus: NodeStatusFetcher = async (target, secrets) => {
  const opened = await openStorageTarget(target, secrets);
  const backend = opened.backend as NodeStorageBackend;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      backend.status(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              Object.assign(new Error("the node did not answer in time"), { code: "ETIMEDOUT" }),
            ),
          NODE_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (backend instanceof NodeStorageBackend) {
      backend.close();
    }
  }
};

/** The status as stored: without the bytes per area, which name other tenants on a shared node. */
export function storedStatus(status: NodeStatus): Record<string, unknown> {
  const occupancy = status.occupancy ? { ...status.occupancy, byPrefix: undefined } : undefined;
  return JSON.parse(JSON.stringify({ ...status, occupancy })) as Record<string, unknown>;
}

function errorOf(error: unknown): { code: string; message: string } {
  const record = (typeof error === "object" && error !== null ? error : {}) as {
    code?: unknown;
    message?: unknown;
  };
  return {
    code: typeof record.code === "string" ? record.code.slice(0, 64) : "error",
    message: (typeof record.message === "string" ? record.message : String(error)).slice(0, 300),
  };
}

/** The English line of an alert (the UI shows its own from `details.code`). */
export function alertMessage(
  target: string,
  code: string,
  values: Record<string, unknown>,
): string {
  switch (code) {
    case "unreachable":
      return `The storage node ${target} does not answer: ${values.error ?? ""}`;
    case "status_unsigned":
      return `The storage node ${target} answered with a status that is not signed by the certificate paired with this instance. Check whether the node at that address is still the paired one.`;
    case "space_high":
    case "space_critical":
      return `The storage node ${target} is ${values.percent} % full.`;
    case "full_soon":
      return `At its current growth, the storage node ${target} is full in about ${values.days} days.`;
    case "clock_pending":
      return `The system clock of the storage node ${target} is about ${values.hours} hours ahead of the node's own time. Locks hold until it is confirmed at the node (restow-store clock confirm).`;
    case "clock_offset":
      return `The time of the storage node ${target} differs from this server's by ${values.minutes} minutes.`;
    case "clock_not_saved":
      return `The storage node ${target} cannot save its time: ${values.error ?? ""}`;
    case "certificates_refused":
      return `The storage node ${target} refused ${values.count} connections with certificates that are not paired with it.`;
    case "pool_missing":
    case "pool_degraded":
    case "pool_unmirrored":
    case "disk_errors":
    case "scrub_uncorrectable":
    case "scrub_overdue":
    case "disk_smart":
      return `The storage node ${target} reports about its disks: ${values.text ?? code}`;
    case "confinement_broken":
      return `The storage node ${target} reports: ${values.text ?? code}`;
    case "scan_failed":
      return `The storage node ${target} could not count what it holds: ${values.error ?? ""}`;
    case "update_fallback":
      return `The storage node ${target} did not start version ${values.version} cleanly and runs ${values.running} again; it does not try that version again.`;
    default:
      return `The storage node ${target} reports: ${code}`;
  }
}

interface DueTarget {
  id: string;
  tenantId: string;
  name: string | null;
  config: unknown;
  secretRef: string | null;
}

/** The node targets due for a sample, the longest unsampled first. */
async function dueTargets(deps: EndpointJobDeps, now: Date, limit: number): Promise<DueTarget[]> {
  const cutoff = new Date(now.getTime() - NODE_SAMPLE_EVERY_MS);
  const rows = await deps.providerDb
    .select({
      id: storageTargets.id,
      tenantId: storageTargets.tenantId,
      name: storageTargets.name,
      config: storageTargets.config,
      secretRef: storageTargets.secretRef,
      // Qualified by hand: inside the subquery a bare "id" would be the sample's own.
      last: sql<Date | null>`(select max(s.sampled_at) from storage_node_samples s where s.target_id = "storage_targets"."id")`,
    })
    .from(storageTargets)
    .where(
      and(
        eq(storageTargets.kind, "node"),
        inArray(storageTargets.role, ["primary", "copy"]),
        // Not while the drill "silence" pauses it: the node must not hear from Restow.
        or(isNull(storageTargets.pausedUntil), lte(storageTargets.pausedUntil, now)),
      ),
    );
  return rows
    .filter((row) => row.tenantId !== null && (!row.last || new Date(row.last) <= cutoff))
    .sort(
      (a, b) =>
        (a.last ? new Date(a.last).getTime() : 0) - (b.last ? new Date(b.last).getTime() : 0),
    )
    .slice(0, limit)
    .map((row) => ({ ...row, tenantId: row.tenantId as string }));
}

async function previousSample(tx: TenantTx, targetId: string) {
  const [row] = await tx
    .select()
    .from(storageNodeSamples)
    .where(eq(storageNodeSamples.targetId, targetId))
    .orderBy(desc(storageNodeSamples.sampledAt))
    .limit(1);
  return row ?? null;
}

async function forecast(tx: TenantTx, targetId: string, now: Date, status: NodeStatus) {
  const space = status.space;
  if (!space) {
    return null;
  }
  const since = new Date(now.getTime() - FORECAST_DAYS * 24 * 60 * MINUTE_MS);
  const rows = await tx
    .select({ at: storageNodeSamples.sampledAt, used: storageNodeSamples.usedBytes })
    .from(storageNodeSamples)
    .where(
      and(eq(storageNodeSamples.targetId, targetId), gte(storageNodeSamples.sampledAt, since)),
    );
  const samples = rows
    .filter((row): row is { at: Date; used: number } => row.used !== null)
    .map((row) => ({ at: row.at, usedBytes: row.used }));
  samples.push({ at: now, usedBytes: space.totalBytes - space.freeBytes });
  return daysUntilFull(samples, space.totalBytes);
}

/** Sample every node that is due, announce what is new, remove samples past their retention. */
export async function sampleStorageNodes(
  deps: EndpointJobDeps,
  now: Date,
  options: { fetch?: NodeStatusFetcher; limit?: number } = {},
): Promise<NodeSampleSummary> {
  const fetch = options.fetch ?? fetchNodeStatus;
  const summary: NodeSampleSummary = { sampled: 0, alerts: 0, removed: 0 };
  for (const target of await dueTargets(deps, now, options.limit ?? MAX_NODES_PER_PASS)) {
    if (deps.runtime.shutdownSignal.aborted) {
      break;
    }
    try {
      const keys = await deps.runtime.keyrings.get(target.tenantId);
      const secrets = new PgSecretReader(
        tenantRunner(deps.db, target.tenantId),
        target.tenantId,
        keys,
      );
      let status: NodeStatus | null = null;
      let error: { code: string; message: string } | null = null;
      try {
        status = await fetch({ ...target, kind: "node" }, secrets);
      } catch (caught) {
        error = errorOf(caught);
      }
      summary.alerts += await withTenantTx(deps.db, target.tenantId, async (tx) => {
        const previous = await previousSample(tx, target.id);
        const fullInDays = status ? await forecast(tx, target.id, now, status) : null;
        const previousStatus = previous?.status as
          | { startedAt?: unknown; interface?: { refusedCertificates?: unknown } }
          | null
          | undefined;
        let findings = nodeFindings({
          status,
          error,
          now,
          fullInDays,
          previous: previousStatus
            ? {
                startedAt:
                  typeof previousStatus.startedAt === "string" ? previousStatus.startedAt : null,
                refusedCertificates:
                  typeof previousStatus.interface?.refusedCertificates === "number"
                    ? previousStatus.interface.refusedCertificates
                    : null,
              }
            : null,
        });
        // One missed answer is noted; the second in a row is announced.
        const firstMiss =
          !status &&
          findings.some((finding) => finding.code === "unreachable") &&
          !previous?.findings.some((code) => code === "unreachable" || code === UNREACHABLE_ONCE);
        const codes = firstMiss ? [UNREACHABLE_ONCE] : findings.map((finding) => finding.code);
        if (firstMiss) {
          findings = [];
        }
        await tx.insert(storageNodeSamples).values({
          tenantId: target.tenantId,
          targetId: target.id,
          sampledAt: now,
          ok: status !== null,
          errorCode: error?.code ?? null,
          errorMessage: error?.message ?? null,
          status: status ? storedStatus(status) : null,
          usedBytes: status?.space ? status.space.totalBytes - status.space.freeBytes : null,
          totalBytes: status?.space?.totalBytes ?? null,
          findings: codes,
        });
        const announce = newFindings(findings, previous?.findings ?? null);
        const targetName = target.name ?? "storage node";
        await raiseEvents(
          tx,
          announce.map((finding) => ({
            tenantId: target.tenantId,
            level: finding.level,
            event: NODE_ALERT_EVENT,
            message: alertMessage(targetName, finding.code, finding.values),
            details: {
              code: finding.code,
              targetId: target.id,
              objectName: targetName,
              ...finding.values,
            },
          })),
          now,
        );
        return announce.length;
      });
      summary.sampled++;
    } catch (caught) {
      deps.runtime.logger.warn("a storage node could not be sampled", {
        targetId: target.id,
        tenantId: target.tenantId,
        errorMessage: errorOf(caught).message,
      });
    }
  }
  const cutoff = new Date(now.getTime() - STORAGE_NODE_SAMPLE_RETENTION_DAYS * 24 * 60 * MINUTE_MS);
  const removed = await deps.providerDb
    .delete(storageNodeSamples)
    .where(lt(storageNodeSamples.sampledAt, cutoff))
    .returning({ id: storageNodeSamples.id });
  summary.removed = removed.length;
  return summary;
}
