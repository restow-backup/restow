import { storageNodeSamples } from "@restow/db";
import { desc, eq } from "drizzle-orm";
import type { DbExecutor } from "../../lib/tenant-context.js";

/**
 * The latest sample of each storage node of a tenant (apps/worker storage-nodes.ts), as the
 * repository card shows it: what the node said about itself in its signed status, or why it
 * could not be asked, and the codes of what that sample found (packages/core node-status.ts).
 */
export interface NodeStatusDto {
  sampledAt: string;
  ok: boolean;
  error: { code: string; message: string } | null;
  /** `iso` (immutable appliance), `image` or `binary` (separate storage). */
  delivery: string | null;
  version: string | null;
  /** The node's own time when it answered. */
  time: string | null;
  clockPendingSeconds: number;
  clockBehindSeconds: number;
  minLockSeconds: number | null;
  space: { freeBytes: number; totalBytes: number } | null;
  occupancy: {
    objects: number;
    bytes: number;
    lockedBytes: number;
    lockedUntil: string | null;
    scannedAt: string;
  } | null;
  lastServerContact: string | null;
  lastWrite: string | null;
  refusedLocked: number;
  refusedCertificates: number;
  /** The appliance's data pool (docs/STORAGE-NODE.md 7): its state, profile and disks. */
  appliance: { poolState: string; profile: string | null; disks: number; missing: number } | null;
  /** The port of the node's read-only status page (docs/STORAGE-NODE.md 12), when it is on. */
  statusPort: number | null;
  /** The node's own mail (docs/STORAGE-NODE.md 11): set up, and its last error. */
  mail: { configured: boolean; lastError: string | null } | null;
  /** The appliance's own updates (docs/STORAGE-NODE.md 9). */
  update: {
    running: string | null;
    staged: string | null;
    latest: string | null;
    lastCheck: string | null;
    lastError: string | null;
    lastFallback: { version: string; at: string } | null;
    window: string | null;
    mirror: boolean;
  } | null;
  findings: string[];
}

type Json = Record<string, unknown>;

const obj = (value: unknown): Json | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : null;
const str = (value: unknown): string | null => (typeof value === "string" && value ? value : null);
const num = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

function applianceOf(appliance: Json | null): NodeStatusDto["appliance"] {
  const pool = obj(appliance?.pool);
  if (!pool) {
    return null;
  }
  const devices = Array.isArray(pool.devices) ? pool.devices.map(obj) : [];
  const data = obj(pool.profiles)?.Data;
  return {
    poolState: str(pool.state) ?? "unknown",
    profile: Array.isArray(data) && typeof data[0] === "string" ? data.join("/") : null,
    disks: devices.length,
    missing: devices.filter((device) => device?.missing === true).length,
  };
}

function updateOf(update: Json | null): NodeStatusDto["update"] {
  if (!update) {
    return null;
  }
  const fallback = obj(update.lastFallback);
  const fallbackVersion = str(fallback?.version);
  const fallbackAt = str(fallback?.at);
  return {
    running: str(update.running),
    staged: str(update.staged),
    latest: str(update.latest),
    lastCheck: str(update.lastCheck),
    lastError: str(update.lastError)?.slice(0, 300) ?? null,
    lastFallback:
      fallbackVersion && fallbackAt ? { version: fallbackVersion, at: fallbackAt } : null,
    window: str(update.window),
    mirror: update.mirror === true,
  };
}

export function toNodeStatusDto(row: typeof storageNodeSamples.$inferSelect): NodeStatusDto {
  const status = obj(row.status) ?? {};
  const clock = obj(status.clock) ?? {};
  const space = obj(status.space);
  const occupancy = obj(status.occupancy);
  const iface = obj(status.interface) ?? {};
  return {
    sampledAt: row.sampledAt.toISOString(),
    ok: row.ok,
    error: row.ok ? null : { code: row.errorCode ?? "error", message: row.errorMessage ?? "" },
    delivery: str(status.delivery),
    version: str(status.version),
    time: str(status.time),
    clockPendingSeconds: num(clock.pendingSeconds) ?? 0,
    clockBehindSeconds: num(clock.behindSeconds) ?? 0,
    minLockSeconds: num(status.minLockSeconds),
    space:
      space && num(space.totalBytes) !== null
        ? { freeBytes: num(space.freeBytes) ?? 0, totalBytes: num(space.totalBytes) ?? 0 }
        : null,
    occupancy: occupancy
      ? {
          objects: num(occupancy.objects) ?? 0,
          bytes: num(occupancy.bytes) ?? 0,
          lockedBytes: num(occupancy.lockedBytes) ?? 0,
          lockedUntil: str(occupancy.lockedUntil),
          scannedAt: str(occupancy.scannedAt) ?? row.sampledAt.toISOString(),
        }
      : null,
    lastServerContact: str(iface.lastServerContact),
    lastWrite: str(iface.lastWrite),
    refusedLocked: num(iface.refusedLocked) ?? 0,
    refusedCertificates: num(iface.refusedCertificates) ?? 0,
    statusPort: num(status.statusPort),
    appliance: applianceOf(obj(status.appliance)),
    update: row.ok ? updateOf(obj(status.update)) : null,
    mail: row.ok
      ? {
          configured: obj(status.mail)?.configured === true,
          lastError: str(obj(status.mail)?.lastError),
        }
      : null,
    findings: row.findings,
  };
}

/** The newest sample of every storage node of the tenant, by target. */
export async function latestNodeStatuses(
  tx: DbExecutor,
  tenantId: string,
): Promise<Map<string, NodeStatusDto>> {
  const rows = await tx
    .selectDistinctOn([storageNodeSamples.targetId])
    .from(storageNodeSamples)
    .where(eq(storageNodeSamples.tenantId, tenantId))
    .orderBy(storageNodeSamples.targetId, desc(storageNodeSamples.sampledAt));
  return new Map(rows.map((row) => [row.targetId, toNodeStatusDto(row)]));
}

/** Kept for a target's detail: the newest sample of one node. */
export async function latestNodeStatus(
  tx: DbExecutor,
  targetId: string,
): Promise<NodeStatusDto | null> {
  const [row] = await tx
    .select()
    .from(storageNodeSamples)
    .where(eq(storageNodeSamples.targetId, targetId))
    .orderBy(desc(storageNodeSamples.sampledAt))
    .limit(1);
  return row ? toNodeStatusDto(row) : null;
}
