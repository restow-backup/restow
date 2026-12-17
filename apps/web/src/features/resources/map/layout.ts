import type {
  CapacityMap,
  CapacityMapColumn,
  CapacityMapFlow,
  CapacityMapFlowCategory,
  CapacityMapNode,
} from "./api.js";

/**
 * Where the capacity map draws its nodes and flows: a pure function of the server's answer, so it
 * can be tested without a browser. Four columns, left to right; each column is stacked from the
 * top and centred on the tallest, so the server sits in the middle of its sources and targets.
 * A flow is a curve from the right edge of its left node to the left edge of its right node; the
 * flows meeting one side of a node share it out in the order of their other ends, so they do not
 * cross needlessly. Direction is kept apart from geometry: a restore runs from right to left and
 * says so with `reverse`, which turns its animation around.
 */

export const COLUMN_ORDER: readonly CapacityMapColumn[] = ["source", "server", "target", "copy"];

const COLUMN: Record<CapacityMapColumn, { x: number; width: number; height: number }> = {
  source: { x: 24, width: 236, height: 68 },
  server: { x: 392, width: 272, height: 156 },
  target: { x: 776, width: 252, height: 112 },
  copy: { x: 1112, width: 248, height: 112 },
};

/** Room above the nodes for the column headings, between nodes and around them. */
export const STAGE_TOP = 48;
const NODE_GAP = 16;
const STAGE_PADDING = 32;
export const STAGE_WIDTH = COLUMN.copy.x + COLUMN.copy.width + 24;
/** The headings' left edges. */
export const COLUMN_X: Record<CapacityMapColumn, number> = {
  source: COLUMN.source.x,
  server: COLUMN.server.x,
  target: COLUMN.target.x,
  copy: COLUMN.copy.x,
};

export interface PlacedNode {
  node: CapacityMapNode;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** How a flow moves: `flow` runs, `slow` runs without a measured rate or lags, `still` does not run. */
export type FlowMotion = "flow" | "slow" | "still";

export interface PlacedFlow {
  flow: CapacityMapFlow;
  /** SVG path data. */
  d: string;
  strokeWidth: number;
  /** The data moves from right to left (a restore, a check reading a target). */
  reverse: boolean;
  motion: FlowMotion;
  /**
   * Where its rate is written: near the end away from the server, so the labels of the flows that
   * crowd at the server spread out along the other column; in the middle of a copy.
   */
  labelX: number;
  labelY: number;
}

export interface MapLayout {
  width: number;
  height: number;
  nodes: PlacedNode[];
  flows: PlacedFlow[];
}

/** The stroke of a flow: wider the more it moves, between 2 and 12 px; 2 without a rate. */
export function strokeWidthOf(bps: number | null): number {
  if (bps === null || bps <= 0) return 2;
  const width = 2 + Math.sqrt(bps / 1e6) * 0.6;
  return Math.round(Math.min(12, Math.max(2, width)) * 10) / 10;
}

export function motionOf(flow: CapacityMapFlow): FlowMotion {
  if (flow.category === "copy") {
    return flow.state === "behind" ? "slow" : "still";
  }
  return flow.bps !== null && flow.bps > 0 ? "flow" : "slow";
}

const columnIndex = (column: CapacityMapColumn) => COLUMN_ORDER.indexOf(column);

type Point = readonly [number, number];

/** The point at `t` (0–1) on a cubic Bézier curve. */
function bezierAt(t: number, p0: Point, p1: Point, p2: Point, p3: Point): Point {
  const u = 1 - t;
  const a = u * u * u;
  const b = 3 * u * u * t;
  const c = 3 * u * t * t;
  const d = t * t * t;
  return [
    a * p0[0] + b * p1[0] + c * p2[0] + d * p3[0],
    a * p0[1] + b * p1[1] + c * p2[1] + d * p3[1],
  ];
}

export function layoutMap(
  map: Pick<CapacityMap, "nodes" | "flows">,
  shown: ReadonlySet<CapacityMapFlowCategory>,
): MapLayout {
  // Stack each column, then centre it on the tallest.
  const columns = new Map<CapacityMapColumn, CapacityMapNode[]>();
  for (const node of map.nodes) {
    const list = columns.get(node.column) ?? [];
    list.push(node);
    columns.set(node.column, list);
  }
  const extent = (column: CapacityMapColumn) => {
    const count = columns.get(column)?.length ?? 0;
    return count === 0 ? 0 : count * COLUMN[column].height + (count - 1) * NODE_GAP;
  };
  const tallest = Math.max(...COLUMN_ORDER.map(extent), COLUMN.server.height);
  const placed = new Map<string, PlacedNode>();
  for (const column of COLUMN_ORDER) {
    const { x, width, height } = COLUMN[column];
    let y = STAGE_TOP + (tallest - extent(column)) / 2;
    for (const node of columns.get(column) ?? []) {
      placed.set(node.id, { node, x, y, width, height });
      y += height + NODE_GAP;
    }
  }

  // The flows to draw, each with its left and right node.
  const drawn = map.flows
    .filter((flow) => shown.has(flow.category))
    .flatMap((flow) => {
      const from = placed.get(flow.from);
      const to = placed.get(flow.to);
      if (!from || !to || from === to) return [];
      const reverse = columnIndex(from.node.column) > columnIndex(to.node.column);
      return [{ flow, left: reverse ? to : from, right: reverse ? from : to, reverse }];
    });

  // Share each node's sides out among the flows that meet it there, in the order of their other ends.
  const ports = new Map<string, number>();
  const sides = new Map<string, { key: string; other: number }[]>();
  for (const entry of drawn) {
    const out = `${entry.left.node.id}:right`;
    const into = `${entry.right.node.id}:left`;
    const otherOf = (node: PlacedNode) => node.y + node.height / 2;
    sides.set(out, [
      ...(sides.get(out) ?? []),
      { key: `${entry.flow.id}:from`, other: otherOf(entry.right) },
    ]);
    sides.set(into, [
      ...(sides.get(into) ?? []),
      { key: `${entry.flow.id}:to`, other: otherOf(entry.left) },
    ]);
  }
  for (const [side, list] of sides) {
    const node = placed.get(side.slice(0, side.lastIndexOf(":")));
    if (!node) continue;
    list.sort((a, b) => a.other - b.other || a.key.localeCompare(b.key));
    list.forEach((entry, index) => {
      ports.set(entry.key, node.y + (node.height * (index + 1)) / (list.length + 1));
    });
  }

  const flows: PlacedFlow[] = drawn.map(({ flow, left, right, reverse }) => {
    const x1 = left.x + left.width;
    const y1 = ports.get(`${flow.id}:from`) ?? left.y + left.height / 2;
    const x2 = right.x;
    const y2 = ports.get(`${flow.id}:to`) ?? right.y + right.height / 2;
    const middle = (x1 + x2) / 2;
    const r = (value: number) => Math.round(value * 10) / 10;
    const at = left.node.column === "server" ? 0.7 : right.node.column === "server" ? 0.3 : 0.5;
    const label = bezierAt(at, [x1, y1], [middle, y1], [middle, y2], [x2, y2]);
    return {
      flow,
      d: `M${r(x1)} ${r(y1)} C${r(middle)} ${r(y1)} ${r(middle)} ${r(y2)} ${r(x2)} ${r(y2)}`,
      strokeWidth: strokeWidthOf(flow.bps),
      reverse,
      motion: motionOf(flow),
      labelX: r(label[0]),
      labelY: r(label[1]),
    };
  });

  return {
    width: STAGE_WIDTH,
    height: STAGE_TOP + tallest + STAGE_PADDING,
    nodes: [...placed.values()],
    flows,
  };
}
