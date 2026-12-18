import { apiFetch } from "@/lib/api";

/**
 * The live capacity map (apps/api features/capacity/map/dto.ts): four columns of nodes (sources,
 * the Restow server, storage targets, copy targets) and the work going on between them now. Rates
 * are bytes per second; a rate is null where none is measured yet.
 */

export type CapacityMapCategory = "backup" | "restore" | "check";
export type CapacityMapFlowCategory = CapacityMapCategory | "copy";
export type CapacityMapSourceKind = "m365" | "imap" | "server" | "client" | "file_share" | "pve";
export type CapacityMapColumn = "source" | "server" | "target" | "copy";
export type CapacityMapNodeStatus = "idle" | "running" | "attention" | "error";
export type CapacityMapNodeKind =
  | CapacityMapSourceKind
  | "server"
  | "local"
  | "s3"
  | "installation_default"
  | "more";

export interface CapacityMapTenantRef {
  id: string;
  name: string;
}

/** How a tenant stands, for the tenant picker (apps/api capacity/map/dto.ts, 0.6.3). */
export interface CapacityMapTenantState {
  id: string;
  state: "error" | "attention" | "running" | "idle";
  running: number;
  failing: number;
}

export interface CapacityMapNode {
  id: string;
  column: CapacityMapColumn;
  kind: CapacityMapNodeKind;
  name: string | null;
  tenant: CapacityMapTenantRef | null;
  count: number | null;
  running: number;
  bps: number;
  status: CapacityMapNodeStatus;
  fill: { usedBytes: number; totalBytes: number | null; fullInDays: number | null } | null;
  more: number | null;
  server: {
    cpuPercent: number | null;
    memoryPercent: number | null;
    slots: number | null;
    workers: number;
    waiting: number;
    oldestWaitMinutes: number | null;
  } | null;
}

export interface CapacityMapFlow {
  id: string;
  from: string;
  to: string;
  category: CapacityMapFlowCategory;
  bps: number | null;
  runs: number;
  state: "running" | "current" | "behind" | "failed";
}

export type CapacityMapBottleneckKind =
  | "full_soon"
  | "copy_failed"
  | "copy_behind"
  | "waiting"
  | "server_load"
  | "target_error";

export interface CapacityMapBottleneck {
  kind: CapacityMapBottleneckKind;
  severity: "warning" | "critical";
  tenant: CapacityMapTenantRef | null;
  target: { id: string; name: string | null } | null;
  days: number | null;
  count: number | null;
  minutes: number | null;
  percent: number | null;
  nodeId: string | null;
}

export interface CapacityMap {
  generatedAt: string;
  scope: "all" | "tenant";
  focus: CapacityMapTenantRef | null;
  tenants: CapacityMapTenantRef[];
  /** One per tenant; absent from servers before 0.6.3. */
  tenantStates?: CapacityMapTenantState[];
  nodes: CapacityMapNode[];
  flows: CapacityMapFlow[];
  bottlenecks: CapacityMapBottleneck[];
  bottlenecksTruncated: boolean;
  totals: { running: number; waiting: number; bps: number };
}

/** Every visible tenant, or the one in focus; a provider route that names no tenant in the header. */
export const fetchCapacityMap = (focus: string | null) =>
  apiFetch<CapacityMap>(focus ? `/capacity/map/${encodeURIComponent(focus)}` : "/capacity/map", {
    tenantId: null,
  });

/** How often the map asks again while the page is visible. */
export const CAPACITY_MAP_REFRESH_MS = 3_000;
