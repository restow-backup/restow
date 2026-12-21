/**
 * GET /api/v1/capacity/map: the capacity map, live (docs/STORAGE.md, "Capacity map"). Four
 * columns, left to right: the sources, the Restow server, the storage targets and the copy
 * targets; the flows between them are the runs going on now, with their current rate.
 *
 * The map stays readable at any size: over all tenants a source column node stands for one kind
 * of source (all machines, all mailboxes), and only a few targets are drawn one by one, the rest
 * folded into a node "N more". Focused on one tenant, the sources with a run going on are drawn
 * one by one. Names are data; the web labels everything else by `kind`.
 */

export type CapacityMapCategory = "backup" | "restore" | "check";

export type CapacityMapSourceKind = "m365" | "imap" | "server" | "client" | "file_share" | "pve";

export type CapacityMapColumn = "source" | "server" | "target" | "copy";

/** Green is proof in Restow: nothing on the map is ever "ok" in green; see the web. */
export type CapacityMapNodeStatus = "idle" | "running" | "attention" | "error";

export interface CapacityMapTenantRef {
  id: string;
  name: string;
}

/**
 * How a tenant stands, for the tenant picker (0.6.3): `error` when a backup's latest run in the
 * last 48 hours failed, one of its targets reports an error or a copy failed; `attention` when
 * a target runs full within 90 days (model.ts FULL_SOON_DAYS) or copies are behind; `running` while a
 * run goes on; `idle` otherwise. The worst one counts.
 */
export type CapacityMapTenantState = "error" | "attention" | "running" | "idle";

export interface CapacityMapTenantStateDto {
  id: string;
  state: CapacityMapTenantState;
  /** Runs going on now. */
  running: number;
  /** Backed-up objects whose latest backup in the last 48 hours failed. */
  failing: number;
}

export interface CapacityMapFillDto {
  usedBytes: number;
  /** The space the target has; null where it is not known (S3, a shared default). */
  totalBytes: number | null;
  /** When it runs full at the current growth, in days (an estimate); null without one. */
  fullInDays: number | null;
}

export interface CapacityMapServerDto {
  /** The host's load over the last minute against its CPUs, in percent; null when not reported. */
  cpuPercent: number | null;
  /** The host's memory in use, in percent; null when not reported. */
  memoryPercent: number | null;
  /** Runs the workers can take at once (the sum of their concurrency); null when not reported. */
  slots: number | null;
  /** Worker processes that answered within the last two minutes. */
  workers: number;
  /** Jobs that wait for a free place, and how long the oldest has waited. */
  waiting: number;
  oldestWaitMinutes: number | null;
}

export interface CapacityMapNodeDto {
  /** Stable across refreshes, so the web keeps a selection and an animation. */
  id: string;
  column: CapacityMapColumn;
  /** What the node is: a kind of source, the server, a kind of target, or folded ones (`more`). */
  kind:
    | CapacityMapSourceKind
    | "server"
    | "local"
    | "s3"
    | "node"
    | "installation_default"
    | "more";
  /** A source's or a target's own name; null for a group, which the web names by its kind. */
  name: string | null;
  /** The tenant a node belongs to; null for a group over tenants and the installation's own. */
  tenant: CapacityMapTenantRef | null;
  /** Sources in a group node; null for a single one. */
  count: number | null;
  /** Runs going on through this node now, and their summed rate in bytes per second. */
  running: number;
  bps: number;
  status: CapacityMapNodeStatus;
  fill: CapacityMapFillDto | null;
  /** For a `more` node: how many nodes it stands for. */
  more: number | null;
  /** The server node only. */
  server: CapacityMapServerDto | null;
}

export interface CapacityMapFlowDto {
  id: string;
  from: string;
  to: string;
  category: CapacityMapCategory | "copy";
  /** Summed current rate in bytes per second; null where no rate is measured (copies). */
  bps: number | null;
  /** Runs in the flow; for a copy flow the repositories it covers. */
  runs: number;
  /** A copy's state: `behind` and `failed` say what is missing; every other flow is `running`. */
  state: "running" | "current" | "behind" | "failed";
}

export type CapacityMapBottleneckKind =
  | "full_soon"
  | "copy_failed"
  | "copy_behind"
  | "waiting"
  | "server_load"
  | "target_error";

export interface CapacityMapBottleneckDto {
  kind: CapacityMapBottleneckKind;
  severity: "warning" | "critical";
  tenant: CapacityMapTenantRef | null;
  target: { id: string; name: string | null } | null;
  /** `full_soon`: days left. */
  days: number | null;
  /** `copy_*`: repositories affected; `waiting`: jobs waiting. */
  count: number | null;
  /** `waiting`: how long the oldest waits. */
  minutes: number | null;
  /** `server_load`: the higher of CPU and memory use. */
  percent: number | null;
  /** The node to select on the map. */
  nodeId: string | null;
}

export interface CapacityMapDto {
  generatedAt: string;
  /** `all`: every tenant the viewer may enter; `tenant`: one tenant (the installation's only one, or the focus). */
  scope: "all" | "tenant";
  focus: CapacityMapTenantRef | null;
  /** The tenants the viewer may focus on, for the picker. */
  tenants: CapacityMapTenantRef[];
  /** One per tenant of `tenants`, in the same order. */
  tenantStates: CapacityMapTenantStateDto[];
  nodes: CapacityMapNodeDto[];
  flows: CapacityMapFlowDto[];
  /** Most pressing first; at most {@link CAPACITY_MAP_BOTTLENECKS}. */
  bottlenecks: CapacityMapBottleneckDto[];
  bottlenecksTruncated: boolean;
  totals: { running: number; waiting: number; bps: number };
}

export const CAPACITY_MAP_BOTTLENECKS = 20;
