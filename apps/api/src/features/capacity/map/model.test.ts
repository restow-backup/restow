import { describe, expect, it } from "vitest";
import {
  buildCapacityMap,
  buildTenantStates,
  MAP_SOURCE_NODES,
  MAP_TARGET_NODES,
  type MapInput,
  type MapRun,
  type MapTarget,
  SERVER_NODE_ID,
  WAIT_WARNING_MS,
} from "./model.js";

const NOW = new Date("2026-12-17T10:00:00Z");

function target(partial: Partial<MapTarget> & Pick<MapTarget, "id">): MapTarget {
  return {
    name: partial.id,
    role: "primary",
    kind: "local",
    tenantId: null,
    usedBytes: 0,
    totalBytes: null,
    fullInDays: null,
    status: "ok",
    copyOf: null,
    copy: null,
    ...partial,
  };
}

function run(partial: Partial<MapRun> & Pick<MapRun, "id" | "tenantId">): MapRun {
  return {
    category: "backup",
    sourceKind: "server",
    subject: { key: `endpoint:${partial.id}`, name: `srv-${partial.id}` },
    targetId: "installation_default",
    bps: 1_000_000,
    ...partial,
  };
}

function input(partial: Partial<MapInput> = {}): MapInput {
  return {
    now: NOW,
    scope: "all",
    focus: null,
    tenants: new Map([
      ["t1", "Kanzlei Berger"],
      ["t2", "Praxis Wolf"],
    ]),
    sources: [
      { tenantId: "t1", kind: "server", count: 3 },
      { tenantId: "t2", kind: "server", count: 2 },
      { tenantId: "t1", kind: "m365", count: 40 },
    ],
    runs: [],
    targets: [target({ id: "installation_default", kind: "installation_default", name: null })],
    primaryOf: new Map([
      ["t1", "installation_default"],
      ["t2", "installation_default"],
    ]),
    server: {
      cpuPercent: 40,
      memoryPercent: 50,
      slots: 6,
      workers: 1,
      waiting: 0,
      oldestWaitMs: null,
    },
    fullSoon: [],
    ...partial,
  };
}

const node = (map: ReturnType<typeof buildCapacityMap>, id: string) =>
  map.nodes.find((n) => n.id === id);

describe("buildCapacityMap over all tenants", () => {
  it("draws one source node per kind, summed over tenants, and the server between", () => {
    const map = buildCapacityMap(
      input({
        runs: [
          run({ id: "a", tenantId: "t1", bps: 3_000_000 }),
          run({ id: "b", tenantId: "t2", bps: 1_000_000 }),
        ],
      }),
    );
    expect(map.nodes.filter((n) => n.column === "source").map((n) => [n.id, n.count])).toEqual([
      ["source:kind:m365", 40],
      ["source:kind:server", 5],
    ]);
    expect(node(map, "source:kind:server")).toMatchObject({
      running: 2,
      bps: 4_000_000,
      status: "running",
    });
    expect(node(map, SERVER_NODE_ID)).toMatchObject({ running: 2, bps: 4_000_000 });
    expect(map.flows).toEqual([
      expect.objectContaining({
        from: "source:kind:server",
        to: SERVER_NODE_ID,
        category: "backup",
        runs: 2,
        bps: 4_000_000,
      }),
      expect.objectContaining({
        from: SERVER_NODE_ID,
        to: "target:installation_default",
        category: "backup",
        runs: 2,
        bps: 4_000_000,
      }),
    ]);
    expect(map.totals).toEqual({ running: 2, waiting: 0, bps: 4_000_000 });
  });

  it("points restores and checks from the target back through the server to the source", () => {
    const map = buildCapacityMap(
      input({
        runs: [
          run({ id: "r", tenantId: "t1", category: "restore", bps: 500 }),
          run({ id: "c", tenantId: "t1", category: "check", bps: null }),
        ],
      }),
    );
    const ids = map.flows.map((f) => f.id).sort();
    expect(ids).toEqual([
      "check:server>source:kind:server",
      "check:target:installation_default>server",
      "restore:server>source:kind:server",
      "restore:target:installation_default>server",
    ]);
    expect(map.flows.find((f) => f.category === "check")?.bps).toBeNull();
  });

  it("folds targets beyond the limit into one node, installation targets first", () => {
    const own = Array.from({ length: MAP_TARGET_NODES + 4 }, (_, i) =>
      target({ id: `own${i}`, tenantId: "t1", usedBytes: i }),
    );
    const map = buildCapacityMap(
      input({
        targets: [target({ id: "installation_default", kind: "installation_default" }), ...own],
        runs: [run({ id: "x", tenantId: "t1", targetId: "own11", bps: 9 })],
      }),
    );
    const targets = map.nodes.filter((n) => n.column === "target");
    expect(targets).toHaveLength(MAP_TARGET_NODES + 1);
    expect(targets[0]?.id).toBe("target:installation_default");
    // The busy one is drawn although it came last.
    expect(targets.some((n) => n.id === "target:own11")).toBe(true);
    expect(node(map, "target:more")).toMatchObject({ kind: "more", more: 5 });
  });

  it("keeps the run's flow when its target is folded", () => {
    const own = Array.from({ length: MAP_TARGET_NODES + 2 }, (_, i) =>
      target({ id: `own${i}`, tenantId: "t2" }),
    );
    const busy = own.map((t, i) =>
      run({ id: `r${i}`, tenantId: "t2", targetId: t.id, bps: 100 - i }),
    );
    const map = buildCapacityMap(input({ targets: own, runs: busy }));
    expect(map.flows.find((f) => f.to === "target:more")).toMatchObject({ runs: 2, bps: 92 + 91 });
  });

  it("draws copies from their primary with their state, and no rate", () => {
    const map = buildCapacityMap(
      input({
        targets: [
          target({ id: "installation_default", kind: "installation_default" }),
          target({
            id: "installation_default:copy:1",
            role: "copy",
            kind: "s3",
            copyOf: "installation_default",
            copy: { current: 10, behind: 2, failed: 0, pending: 1 },
          }),
        ],
      }),
    );
    expect(map.flows).toEqual([
      expect.objectContaining({
        from: "target:installation_default",
        to: "copy:installation_default:copy:1",
        category: "copy",
        bps: null,
        runs: 13,
        state: "behind",
      }),
    ]);
    expect(node(map, "copy:installation_default:copy:1")?.status).toBe("attention");
    expect(map.bottlenecks).toEqual([
      expect.objectContaining({ kind: "copy_behind", severity: "warning", count: 2 }),
    ]);
  });
});

describe("buildCapacityMap focused on a tenant", () => {
  it("draws the busiest sources one by one and leaves the rest in their group", () => {
    const runs = Array.from({ length: MAP_SOURCE_NODES + 3 }, (_, i) =>
      run({ id: `m${i}`, tenantId: "t1", bps: 1000 + i }),
    );
    runs.push(run({ id: "other", tenantId: "t2", bps: 1 }));
    const map = buildCapacityMap(
      input({ scope: "tenant", focus: { id: "t1", name: "Kanzlei Berger" }, runs }),
    );
    const single = map.nodes.filter((n) => n.id.startsWith("source:run:"));
    expect(single).toHaveLength(MAP_SOURCE_NODES);
    expect(single[0]?.name).toBe(`srv-m${MAP_SOURCE_NODES + 2}`);
    // The three slowest go through the group; the other tenant's run is not on the map.
    expect(node(map, "source:kind:server")).toMatchObject({ count: 3, running: 3 });
    expect(map.totals.running).toBe(MAP_SOURCE_NODES + 3);
  });

  it("shows the installation default the tenant uses, and not another tenant's targets", () => {
    const map = buildCapacityMap(
      input({
        focus: { id: "t2", name: "Praxis Wolf" },
        targets: [
          target({ id: "installation_default", kind: "installation_default" }),
          target({ id: "own-t1", tenantId: "t1" }),
        ],
      }),
    );
    expect(map.nodes.filter((n) => n.column === "target").map((n) => n.id)).toEqual([
      "target:installation_default",
    ]);
  });
});

describe("bottlenecks", () => {
  it("names a repository that runs full soon, critical within two weeks, most pressing first", () => {
    const map = buildCapacityMap(
      input({
        fullSoon: [
          { tenantId: "t1", inDays: 41 },
          { tenantId: "t2", inDays: 9 },
          { tenantId: "t2", inDays: 200 },
        ],
      }),
    );
    expect(map.bottlenecks.map((b) => [b.kind, b.severity, b.tenant?.name, b.days])).toEqual([
      ["full_soon", "critical", "Praxis Wolf", 9],
      ["full_soon", "warning", "Kanzlei Berger", 41],
    ]);
    expect(map.bottlenecks[0]?.nodeId).toBe("target:installation_default");
  });

  it("names waiting jobs, high load and a failing target", () => {
    const map = buildCapacityMap(
      input({
        server: {
          cpuPercent: 95,
          memoryPercent: 40,
          slots: 6,
          workers: 1,
          waiting: 4,
          oldestWaitMs: WAIT_WARNING_MS + 60_000,
        },
        targets: [target({ id: "installation_default", status: "error" })],
      }),
    );
    expect(map.bottlenecks.map((b) => b.kind)).toEqual(["target_error", "waiting", "server_load"]);
    expect(map.bottlenecks[1]).toMatchObject({ count: 4, minutes: 16 });
    expect(node(map, SERVER_NODE_ID)?.status).toBe("attention");
  });

  it("marks the server as an error when no worker answers", () => {
    const map = buildCapacityMap(
      input({
        server: {
          cpuPercent: null,
          memoryPercent: null,
          slots: null,
          workers: 0,
          waiting: 0,
          oldestWaitMs: null,
        },
      }),
    );
    expect(node(map, SERVER_NODE_ID)?.status).toBe("error");
  });
});

describe("the tenant picker's states", () => {
  it("names the worst of each tenant: error, attention, running, idle", () => {
    const copy = { current: 3, behind: 0, failed: 0, pending: 0 };
    const states = buildTenantStates({
      tenantIds: ["broken", "copyFailed", "failing", "full", "behind", "busy", "quiet"],
      runs: [{ tenantId: "busy" }, { tenantId: "busy" }, { tenantId: "failing" }],
      targets: [
        target({ id: "a", tenantId: "broken", status: "error" }),
        target({ id: "b", tenantId: "copyFailed", role: "copy", copy: { ...copy, failed: 1 } }),
        target({ id: "c", tenantId: "behind", role: "copy", copy: { ...copy, behind: 2 } }),
        // The installation default belongs to no tenant.
        target({ id: "d", tenantId: null, status: "error" }),
      ],
      fullSoon: [
        { tenantId: "full", inDays: 30 },
        { tenantId: "quiet", inDays: 400 },
      ],
      failing: new Map([["failing", 2]]),
    });
    expect(states.map((entry) => [entry.id, entry.state])).toEqual([
      ["broken", "error"],
      ["copyFailed", "error"],
      ["failing", "error"],
      ["full", "attention"],
      ["behind", "attention"],
      ["busy", "running"],
      ["quiet", "idle"],
    ]);
    expect(states.find((entry) => entry.id === "busy")).toMatchObject({ running: 2, failing: 0 });
    expect(states.find((entry) => entry.id === "failing")).toMatchObject({
      running: 1,
      failing: 2,
    });
  });
});
