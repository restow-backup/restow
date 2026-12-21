import {
  CAPACITY_MAP_BOTTLENECKS,
  type CapacityMapBottleneckDto,
  type CapacityMapCategory,
  type CapacityMapDto,
  type CapacityMapFlowDto,
  type CapacityMapNodeDto,
  type CapacityMapNodeStatus,
  type CapacityMapServerDto,
  type CapacityMapSourceKind,
  type CapacityMapTenantRef,
  type CapacityMapTenantStateDto,
} from "./dto.js";

/**
 * The capacity map from what the read layer found (read.ts): pure, so the folding that keeps a
 * map of hundreds of tenants readable, the flows and the bottlenecks are tested without a
 * database.
 */

/** A run going on now. */
export interface MapRun {
  id: string;
  tenantId: string;
  category: CapacityMapCategory;
  sourceKind: CapacityMapSourceKind;
  /** The protected thing the run is for: a machine, a share, a guest, a mailbox. */
  subject: { key: string; name: string };
  /** The target it writes to or reads from (the tenant's primary unless the run names one). */
  targetId: string;
  /** Current rate in bytes per second; null while not measured yet. */
  bps: number | null;
}

export interface MapSourceCount {
  tenantId: string;
  kind: CapacityMapSourceKind;
  count: number;
}

export interface MapCopyState {
  current: number;
  behind: number;
  failed: number;
  pending: number;
}

export interface MapTarget {
  id: string;
  name: string | null;
  role: "primary" | "copy";
  kind: "local" | "s3" | "node" | "installation_default";
  /** The tenant whose target it is; null for the installation default and its copies. */
  tenantId: string | null;
  usedBytes: number;
  totalBytes: number | null;
  fullInDays: number | null;
  status: "ok" | "error" | "unverified";
  /** For a copy target: the primary it copies from. */
  copyOf: string | null;
  copy: MapCopyState | null;
}

export interface MapServer {
  cpuPercent: number | null;
  memoryPercent: number | null;
  slots: number | null;
  workers: number;
  waiting: number;
  oldestWaitMs: number | null;
}

export interface MapInput {
  now: Date;
  scope: "all" | "tenant";
  focus: CapacityMapTenantRef | null;
  /** The tenants the viewer may see, by id. */
  tenants: ReadonlyMap<string, string>;
  sources: readonly MapSourceCount[];
  runs: readonly MapRun[];
  targets: readonly MapTarget[];
  /** Each tenant's primary target (resolved: its own, else the installation default). */
  primaryOf: ReadonlyMap<string, string>;
  server: MapServer;
  /** Tenants whose repository runs full within the horizon, with the days left. */
  fullSoon: readonly { tenantId: string; inDays: number }[];
}

/** Sources with a run drawn one by one when focused on a tenant; the rest stay in their group. */
export const MAP_SOURCE_NODES = 10;
/** Targets and copy targets drawn one by one per column; the rest are folded into "N more". */
export const MAP_TARGET_NODES = 8;
/** A repository that runs full within this many days is a bottleneck; within the second, critical. */
export const FULL_SOON_DAYS = 90;
export const FULL_CRITICAL_DAYS = 14;
/** A job that waits this long for a free place is a bottleneck; this long, critical. */
export const WAIT_WARNING_MS = 15 * 60_000;
export const WAIT_CRITICAL_MS = 60 * 60_000;
/** CPU or memory use from which the server is a bottleneck. */
export const LOAD_WARNING_PERCENT = 90;

export const SERVER_NODE_ID = "server";
const MORE_TARGETS_ID = "target:more";
const MORE_COPIES_ID = "copy:more";
const SOURCE_KINDS: readonly CapacityMapSourceKind[] = [
  "m365",
  "imap",
  "server",
  "client",
  "file_share",
  "pve",
];

const sourceGroupId = (kind: CapacityMapSourceKind) => `source:kind:${kind}`;
const sourceSubjectId = (key: string) => `source:run:${key}`;
const targetNodeId = (target: MapTarget) =>
  `${target.role === "copy" ? "copy" : "target"}:${target.id}`;

function emptyNode(
  partial: Pick<CapacityMapNodeDto, "id" | "column" | "kind"> & Partial<CapacityMapNodeDto>,
): CapacityMapNodeDto {
  return {
    name: null,
    tenant: null,
    count: null,
    running: 0,
    bps: 0,
    status: "idle",
    fill: null,
    more: null,
    server: null,
    ...partial,
  };
}

function tenantRef(input: MapInput, tenantId: string | null): CapacityMapTenantRef | null {
  if (tenantId === null) {
    return null;
  }
  const name = input.tenants.get(tenantId);
  return name === undefined ? null : { id: tenantId, name };
}

/** A target needs attention when it runs full soon or its copies lag. */
function targetAttention(target: MapTarget): boolean {
  return (
    (target.fullInDays !== null && target.fullInDays <= FULL_SOON_DAYS) ||
    (target.copy !== null && (target.copy.behind > 0 || target.copy.failed > 0))
  );
}

function statusOf(running: number, attention: boolean, error: boolean): CapacityMapNodeStatus {
  if (error) return "error";
  if (attention) return "attention";
  return running > 0 ? "running" : "idle";
}

export function buildCapacityMap(
  input: MapInput,
): Omit<CapacityMapDto, "generatedAt" | "tenants" | "tenantStates"> {
  const focusId = input.focus?.id ?? null;
  const inScope = (tenantId: string | null) => focusId === null || tenantId === focusId;
  const runs = input.runs.filter((run) => inScope(run.tenantId));

  // --- Sources: one group per kind; focused, the busiest subjects one by one.
  const shown = new Map<string, string>(); // subject key -> node id
  const sourceNodes: CapacityMapNodeDto[] = [];
  if (focusId !== null) {
    const bySubject = new Map<string, { run: MapRun; bps: number; running: number }>();
    for (const run of runs) {
      const entry = bySubject.get(run.subject.key) ?? { run, bps: 0, running: 0 };
      entry.bps += run.bps ?? 0;
      entry.running += 1;
      bySubject.set(run.subject.key, entry);
    }
    const busiest = [...bySubject.values()]
      .sort((a, b) => b.bps - a.bps || a.run.subject.name.localeCompare(b.run.subject.name))
      .slice(0, MAP_SOURCE_NODES);
    for (const { run } of busiest) {
      const id = sourceSubjectId(run.subject.key);
      shown.set(run.subject.key, id);
      sourceNodes.push(
        emptyNode({
          id,
          column: "source",
          kind: run.sourceKind,
          name: run.subject.name,
          tenant: tenantRef(input, run.tenantId),
        }),
      );
    }
  }
  const counts = new Map<CapacityMapSourceKind, number>();
  for (const source of input.sources) {
    if (inScope(source.tenantId) && source.count > 0) {
      counts.set(source.kind, (counts.get(source.kind) ?? 0) + source.count);
    }
  }
  for (const run of runs) {
    if (!counts.has(run.sourceKind)) counts.set(run.sourceKind, 0);
  }
  for (const kind of SOURCE_KINDS) {
    const count = counts.get(kind);
    if (count === undefined) continue;
    sourceNodes.push(
      emptyNode({
        id: sourceGroupId(kind),
        column: "source",
        kind,
        count,
        tenant: focusId === null ? null : input.focus,
      }),
    );
  }
  const sourceNodeOf = (run: MapRun) => shown.get(run.subject.key) ?? sourceGroupId(run.sourceKind);

  // --- Targets: the installation's first, then the busiest and the ones that need attention.
  const relevantTargets = input.targets.filter((target) => {
    if (focusId === null) return true;
    if (target.tenantId === focusId) return true;
    if (target.tenantId !== null) return false;
    // The installation's targets matter to a tenant that uses them.
    return target.role === "primary"
      ? input.primaryOf.get(focusId) === target.id
      : input.primaryOf.get(focusId) === target.copyOf;
  });
  const runsByTarget = new Map<string, { running: number; bps: number }>();
  for (const run of runs) {
    const entry = runsByTarget.get(run.targetId) ?? { running: 0, bps: 0 };
    entry.running += 1;
    entry.bps += run.bps ?? 0;
    runsByTarget.set(run.targetId, entry);
  }
  const rank = (target: MapTarget) => {
    const load = runsByTarget.get(target.id);
    return [
      target.tenantId === null ? 0 : 1,
      target.status === "error" || targetAttention(target) ? 0 : 1,
      -(load?.bps ?? 0),
      -(load?.running ?? 0),
      target.fullInDays ?? Number.MAX_SAFE_INTEGER,
    ];
  };
  const byRank = (a: MapTarget, b: MapTarget) => {
    const ra = rank(a);
    const rb = rank(b);
    for (let i = 0; i < ra.length; i++) {
      const d = (ra[i] as number) - (rb[i] as number);
      if (d !== 0) return d;
    }
    return (a.name ?? a.id).localeCompare(b.name ?? b.id);
  };

  const targetIdToNode = new Map<string, string>();
  const columnNodes = (role: "primary" | "copy"): CapacityMapNodeDto[] => {
    const all = relevantTargets.filter((target) => target.role === role).sort(byRank);
    const drawn = all.slice(0, MAP_TARGET_NODES);
    const folded = all.slice(MAP_TARGET_NODES);
    const nodes = drawn.map((target) => {
      const id = targetNodeId(target);
      targetIdToNode.set(target.id, id);
      const load = runsByTarget.get(target.id);
      return emptyNode({
        id,
        column: role === "copy" ? "copy" : "target",
        kind: target.kind,
        name: target.name,
        tenant: tenantRef(input, target.tenantId),
        running: load?.running ?? 0,
        bps: load?.bps ?? 0,
        status: statusOf(load?.running ?? 0, targetAttention(target), target.status === "error"),
        fill: {
          usedBytes: target.usedBytes,
          totalBytes: target.totalBytes,
          fullInDays: target.fullInDays,
        },
      });
    });
    if (folded.length > 0) {
      const id = role === "copy" ? MORE_COPIES_ID : MORE_TARGETS_ID;
      let running = 0;
      let bps = 0;
      let attention = false;
      let error = false;
      for (const target of folded) {
        targetIdToNode.set(target.id, id);
        const load = runsByTarget.get(target.id);
        running += load?.running ?? 0;
        bps += load?.bps ?? 0;
        attention ||= targetAttention(target);
        error ||= target.status === "error";
      }
      nodes.push(
        emptyNode({
          id,
          column: role === "copy" ? "copy" : "target",
          kind: "more",
          more: folded.length,
          running,
          bps,
          status: statusOf(running, attention, error),
        }),
      );
    }
    return nodes;
  };
  const targetNodes = columnNodes("primary");
  const copyNodes = columnNodes("copy");

  // --- Flows: one per (from, to, category), summed.
  const flows = new Map<string, CapacityMapFlowDto>();
  const addFlow = (from: string, to: string, category: CapacityMapCategory, bps: number | null) => {
    const id = `${category}:${from}>${to}`;
    const flow =
      flows.get(id) ??
      ({ id, from, to, category, bps: null, runs: 0, state: "running" } as CapacityMapFlowDto);
    flow.runs += 1;
    if (bps !== null) flow.bps = (flow.bps ?? 0) + bps;
    flows.set(id, flow);
  };
  const sourceLoad = new Map<string, { running: number; bps: number }>();
  for (const run of runs) {
    const source = sourceNodeOf(run);
    const target = targetIdToNode.get(run.targetId);
    const load = sourceLoad.get(source) ?? { running: 0, bps: 0 };
    load.running += 1;
    load.bps += run.bps ?? 0;
    sourceLoad.set(source, load);
    if (run.category === "backup") {
      addFlow(source, SERVER_NODE_ID, "backup", run.bps);
      if (target) addFlow(SERVER_NODE_ID, target, "backup", run.bps);
    } else if (run.category === "restore") {
      if (target) addFlow(target, SERVER_NODE_ID, "restore", run.bps);
      addFlow(SERVER_NODE_ID, source, "restore", run.bps);
    } else {
      if (target) addFlow(target, SERVER_NODE_ID, "check", run.bps);
      addFlow(SERVER_NODE_ID, source, "check", run.bps);
    }
  }
  for (const node of sourceNodes) {
    const load = sourceLoad.get(node.id);
    node.running = load?.running ?? 0;
    node.bps = load?.bps ?? 0;
    node.status = statusOf(node.running, false, false);
  }
  for (const target of relevantTargets) {
    if (target.role !== "copy" || target.copy === null) continue;
    const to = targetIdToNode.get(target.id);
    const from = target.copyOf ? targetIdToNode.get(target.copyOf) : undefined;
    if (!to || !from) continue;
    const id = `copy:${from}>${to}`;
    const flow = flows.get(id) ?? {
      id,
      from,
      to,
      category: "copy" as const,
      bps: null,
      runs: 0,
      state: "current" as CapacityMapFlowDto["state"],
    };
    const copy = target.copy;
    flow.runs += copy.current + copy.behind + copy.failed + copy.pending;
    if (copy.failed > 0) flow.state = "failed";
    else if (copy.behind > 0 && flow.state !== "failed") flow.state = "behind";
    flows.set(id, flow);
  }

  // --- The server.
  const running = runs.length;
  const bps = runs.reduce((sum, run) => sum + (run.bps ?? 0), 0);
  const oldestWaitMinutes =
    input.server.oldestWaitMs === null ? null : Math.floor(input.server.oldestWaitMs / 60_000);
  const serverDto: CapacityMapServerDto = {
    cpuPercent: input.server.cpuPercent,
    memoryPercent: input.server.memoryPercent,
    slots: input.server.slots,
    workers: input.server.workers,
    waiting: input.server.waiting,
    oldestWaitMinutes,
  };
  const load = Math.max(input.server.cpuPercent ?? 0, input.server.memoryPercent ?? 0);
  const serverAttention =
    load >= LOAD_WARNING_PERCENT || (input.server.oldestWaitMs ?? 0) >= WAIT_WARNING_MS;
  const serverNode = emptyNode({
    id: SERVER_NODE_ID,
    column: "server",
    kind: "server",
    running,
    bps,
    status: statusOf(running, serverAttention, input.server.workers === 0),
    server: serverDto,
  });

  // --- Bottlenecks.
  const bottlenecks: CapacityMapBottleneckDto[] = [];
  const blank = {
    tenant: null,
    target: null,
    days: null,
    count: null,
    minutes: null,
    percent: null,
    nodeId: null,
  };
  for (const { tenantId, inDays } of input.fullSoon) {
    if (!inScope(tenantId) || inDays > FULL_SOON_DAYS) continue;
    const primary = input.primaryOf.get(tenantId);
    bottlenecks.push({
      ...blank,
      kind: "full_soon",
      severity: inDays <= FULL_CRITICAL_DAYS ? "critical" : "warning",
      tenant: tenantRef(input, tenantId),
      days: inDays,
      nodeId: primary ? (targetIdToNode.get(primary) ?? null) : null,
    });
  }
  for (const target of relevantTargets) {
    const ref = { id: target.id, name: target.name };
    const nodeId = targetIdToNode.get(target.id) ?? null;
    if (target.status === "error") {
      bottlenecks.push({
        ...blank,
        kind: "target_error",
        severity: "critical",
        tenant: tenantRef(input, target.tenantId),
        target: ref,
        nodeId,
      });
    }
    if (target.copy && target.copy.failed > 0) {
      bottlenecks.push({
        ...blank,
        kind: "copy_failed",
        severity: "critical",
        tenant: tenantRef(input, target.tenantId),
        target: ref,
        count: target.copy.failed,
        nodeId,
      });
    } else if (target.copy && target.copy.behind > 0) {
      bottlenecks.push({
        ...blank,
        kind: "copy_behind",
        severity: "warning",
        tenant: tenantRef(input, target.tenantId),
        target: ref,
        count: target.copy.behind,
        nodeId,
      });
    }
  }
  if ((input.server.oldestWaitMs ?? 0) >= WAIT_WARNING_MS) {
    bottlenecks.push({
      ...blank,
      kind: "waiting",
      severity: (input.server.oldestWaitMs ?? 0) >= WAIT_CRITICAL_MS ? "critical" : "warning",
      count: input.server.waiting,
      minutes: oldestWaitMinutes,
      nodeId: SERVER_NODE_ID,
    });
  }
  if (load >= LOAD_WARNING_PERCENT) {
    bottlenecks.push({
      ...blank,
      kind: "server_load",
      severity: "warning",
      percent: Math.round(load),
      nodeId: SERVER_NODE_ID,
    });
  }
  const KIND_ORDER = [
    "target_error",
    "copy_failed",
    "full_soon",
    "waiting",
    "copy_behind",
    "server_load",
  ];
  bottlenecks.sort(
    (a, b) =>
      (a.severity === b.severity ? 0 : a.severity === "critical" ? -1 : 1) ||
      KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) ||
      (a.days ?? 0) - (b.days ?? 0) ||
      (b.count ?? 0) - (a.count ?? 0),
  );

  return {
    scope: input.scope,
    focus: input.focus,
    nodes: [...sourceNodes, serverNode, ...targetNodes, ...copyNodes],
    flows: [...flows.values()],
    bottlenecks: bottlenecks.slice(0, CAPACITY_MAP_BOTTLENECKS),
    bottlenecksTruncated: bottlenecks.length > CAPACITY_MAP_BOTTLENECKS,
    totals: { running, waiting: input.server.waiting, bps },
  };
}

/**
 * How each tenant stands, for the tenant picker (dto.ts `CapacityMapTenantState`), in the order
 * of `tenantIds`. Runs count over every tenant, whatever the map has in focus.
 */
export function buildTenantStates(input: {
  tenantIds: readonly string[];
  runs: readonly Pick<MapRun, "tenantId">[];
  targets: readonly MapTarget[];
  fullSoon: readonly { tenantId: string; inDays: number }[];
  /** Objects whose latest backup in the last 48 hours failed, per tenant. */
  failing: ReadonlyMap<string, number>;
}): CapacityMapTenantStateDto[] {
  const running = new Map<string, number>();
  for (const run of input.runs) running.set(run.tenantId, (running.get(run.tenantId) ?? 0) + 1);
  const broken = new Set<string>();
  const lagging = new Set<string>();
  for (const target of input.targets) {
    if (target.tenantId === null) continue;
    if (target.status === "error" || (target.copy?.failed ?? 0) > 0) broken.add(target.tenantId);
    if ((target.copy?.behind ?? 0) > 0) lagging.add(target.tenantId);
  }
  for (const entry of input.fullSoon) {
    if (entry.inDays <= FULL_SOON_DAYS) lagging.add(entry.tenantId);
  }
  return input.tenantIds.map((id) => {
    const failing = input.failing.get(id) ?? 0;
    const runs = running.get(id) ?? 0;
    return {
      id,
      state: statusOf(runs, lagging.has(id), failing > 0 || broken.has(id)),
      running: runs,
      failing,
    };
  });
}
