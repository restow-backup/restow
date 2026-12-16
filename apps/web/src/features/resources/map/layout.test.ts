import { describe, expect, it } from "vitest";
import type { CapacityMapFlow, CapacityMapFlowCategory, CapacityMapNode } from "./api.js";
import { layoutMap, motionOf, STAGE_TOP, strokeWidthOf } from "./layout.js";

const node = (id: string, column: CapacityMapNode["column"]): CapacityMapNode => ({
  id,
  column,
  kind: column === "server" ? "server" : column === "source" ? "server" : "local",
  name: id,
  tenant: null,
  count: null,
  running: 0,
  bps: 0,
  status: "idle",
  fill: null,
  more: null,
  server: null,
});

const flow = (
  from: string,
  to: string,
  category: CapacityMapFlowCategory,
  extra: Partial<CapacityMapFlow> = {},
): CapacityMapFlow => ({
  id: `${category}:${from}>${to}`,
  from,
  to,
  category,
  bps: 10e6,
  runs: 1,
  state: "running",
  ...extra,
});

const ALL = new Set<CapacityMapFlowCategory>(["backup", "restore", "check", "copy"]);

const nodes = [
  node("source:a", "source"),
  node("source:b", "source"),
  node("source:c", "source"),
  node("server", "server"),
  node("target:x", "target"),
  node("copy:y", "copy"),
];

describe("layoutMap", () => {
  it("puts the columns left to right and centres them on the tallest", () => {
    const layout = layoutMap({ nodes, flows: [] }, ALL);
    const at = (id: string) => layout.nodes.find((entry) => entry.node.id === id);
    const [a, b, c, server, target, copy] = [
      "source:a",
      "source:b",
      "source:c",
      "server",
      "target:x",
      "copy:y",
    ].map(at);
    expect(a?.y).toBe(STAGE_TOP);
    expect((b?.y ?? 0) - (a?.y ?? 0)).toBe((a?.height ?? 0) + 16);
    // Every column's middle is the middle of the three sources.
    const middle = ((a?.y ?? 0) + (c?.y ?? 0) + (c?.height ?? 0)) / 2;
    for (const entry of [server, target, copy]) {
      expect((entry?.y ?? 0) + (entry?.height ?? 0) / 2).toBeCloseTo(middle);
    }
    expect(a?.x).toBeLessThan(server?.x ?? 0);
    expect(server?.x).toBeLessThan(target?.x ?? 0);
    expect(target?.x).toBeLessThan(copy?.x ?? 0);
    expect(layout.height).toBeGreaterThan((c?.y ?? 0) + (c?.height ?? 0));
  });

  it("draws a restore from right to left and turns its motion around", () => {
    const layout = layoutMap(
      {
        nodes,
        flows: [flow("source:a", "server", "backup"), flow("target:x", "server", "restore")],
      },
      ALL,
    );
    const backup = layout.flows.find((entry) => entry.flow.category === "backup");
    const restore = layout.flows.find((entry) => entry.flow.category === "restore");
    expect(backup?.reverse).toBe(false);
    expect(restore?.reverse).toBe(true);
    // The restore's curve still starts on the server's right edge.
    const server = layout.nodes.find((entry) => entry.node.id === "server");
    expect(restore?.d.startsWith(`M${(server?.x ?? 0) + (server?.width ?? 0)} `)).toBe(true);
  });

  it("shares a side out among its flows in the order of their other ends", () => {
    const layout = layoutMap(
      {
        nodes,
        flows: [flow("source:c", "server", "backup"), flow("source:a", "server", "check")],
      },
      ALL,
    );
    const endY = (category: string) => {
      const d = layout.flows.find((entry) => entry.flow.category === category)?.d ?? "";
      return Number(d.trim().split(" ").at(-1));
    };
    // The flow from the top source meets the server above the one from the bottom source.
    expect(endY("check")).toBeLessThan(endY("backup"));
  });

  it("leaves out the hidden kinds and flows whose nodes are not on the map", () => {
    const layout = layoutMap(
      {
        nodes,
        flows: [
          flow("source:a", "server", "backup"),
          flow("target:x", "copy:y", "copy", { bps: null, state: "current" }),
          flow("source:gone", "server", "backup"),
        ],
      },
      new Set<CapacityMapFlowCategory>(["backup"]),
    );
    expect(layout.flows.map((entry) => entry.flow.id)).toEqual(["backup:source:a>server"]);
  });
});

describe("strokeWidthOf and motionOf", () => {
  it("widens with the rate, between 2 and 12 px", () => {
    expect(strokeWidthOf(null)).toBe(2);
    expect(strokeWidthOf(0)).toBe(2);
    expect(strokeWidthOf(100e6)).toBe(8);
    expect(strokeWidthOf(10e9)).toBe(12);
  });

  it("runs a measured flow, slows one without a rate or a copy behind, stills a copy at rest", () => {
    expect(motionOf(flow("a", "b", "backup"))).toBe("flow");
    expect(motionOf(flow("a", "b", "backup", { bps: null }))).toBe("slow");
    expect(motionOf(flow("a", "b", "copy", { bps: null, state: "behind" }))).toBe("slow");
    expect(motionOf(flow("a", "b", "copy", { bps: null, state: "failed" }))).toBe("still");
    expect(motionOf(flow("a", "b", "copy", { bps: null, state: "current" }))).toBe("still");
  });
});
