import dagre from 'dagre';
import { Node, Edge, Position } from 'reactflow';
import { kindOf, type Kind } from '@/lib/roles';

const nodeWidth = 240;
const nodeHeight = 100;

/** Free-form graph layout (kept for "Auto Layout" in other directions). */
export const getLayoutedElements = (nodes: Node[], edges: Edge[], direction = 'TB') => {
  const dagreGraph = new dagre.graphlib.Graph();
  dagreGraph.setDefaultEdgeLabel(() => ({}));

  dagreGraph.setGraph({ rankdir: direction });

  nodes.forEach((node) => {
    dagreGraph.setNode(node.id, { width: nodeWidth, height: nodeHeight });
  });

  edges.forEach((edge) => {
    dagreGraph.setEdge(edge.source, edge.target);
  });

  dagre.layout(dagreGraph);

  const layoutedNodes = nodes.map((node) => {
    const nodeWithPosition = dagreGraph.node(node.id);
    return {
      ...node,
      targetPosition: direction === 'LR' ? Position.Left : Position.Top,
      sourcePosition: direction === 'LR' ? Position.Right : Position.Bottom,
      position: {
        x: nodeWithPosition.x - nodeWidth / 2,
        y: nodeWithPosition.y - nodeHeight / 2,
      },
    };
  });

  return { nodes: layoutedNodes, edges };
};

// ---------------------------------------------------------------------------
// Tiered layout: one lane per kind of component, top to bottom in the order a
// request travels, so a design reads like the system works.
// ---------------------------------------------------------------------------

export const TIERS = [
  { label: 'Clients' },
  { label: 'Edge & gateways' },
  { label: 'Services' },
  { label: 'Messaging' },
  { label: 'Data' },
  { label: 'Third-party & ops' },
] as const;

const TIER_OF: Record<Kind, number> = {
  frontend: 0,
  mobile: 0,
  desktop: 0,
  cdn: 1,
  'load-balancer': 1,
  gateway: 1,
  service: 2,
  queue: 3,
  database: 4,
  cache: 4,
  storage: 4,
  external: 5,
  ops: 5,
};

export const tierOfNode = (n: Pick<Node, 'data'>) =>
  TIER_OF[kindOf(n.data?.type, n.data?.technology)] ?? 2;

/** Card size in CustomNode (w-[220px]); height is approximate. */
export const CARD_W = 220;
export const CARD_H = 96;
const GAP_X = 64;
const ROW_GAP = 44;
const LANE_GAP = 120;
const MAX_PER_ROW = 5;

export function getTieredLayout(nodes: Node[], edges: Edge[]) {
  const tierOf = new Map(nodes.map((n) => [n.id, tierOfNode(n)]));
  const neighbours = new Map<string, string[]>(nodes.map((n) => [n.id, []]));
  for (const e of edges) {
    if (!neighbours.has(e.source) || !neighbours.has(e.target) || e.source === e.target) continue;
    neighbours.get(e.source)!.push(e.target);
    neighbours.get(e.target)!.push(e.source);
  }

  // Members of each tier, in design order to start with.
  const tiers: string[][] = TIERS.map(() => []);
  for (const n of nodes) tiers[tierOf.get(n.id)!].push(n.id);

  const x = new Map<string, number>();
  const place = (t: number) => {
    const ids = tiers[t];
    for (let r = 0; r * MAX_PER_ROW < ids.length; r++) {
      const row = ids.slice(r * MAX_PER_ROW, (r + 1) * MAX_PER_ROW);
      row.forEach((id, i) => x.set(id, (i - (row.length - 1) / 2) * (CARD_W + GAP_X)));
    }
  };
  tiers.forEach((_, t) => place(t));

  // Barycentre sweeps: sit each component under/over what it talks to, which
  // removes most crossings.
  for (let pass = 0; pass < 8; pass++) {
    const order = pass % 2 === 0 ? TIERS.map((_, i) => i) : TIERS.map((_, i) => TIERS.length - 1 - i);
    for (const t of order) {
      const ids = tiers[t];
      if (ids.length < 2) continue;
      const score = new Map(
        ids.map((id) => {
          const ns = neighbours.get(id)!.filter((o) => tierOf.get(o) !== t);
          const v = ns.length ? ns.reduce((s, o) => s + (x.get(o) || 0), 0) / ns.length : x.get(id)!;
          return [id, v];
        })
      );
      tiers[t] = [...ids].sort((a, b) => score.get(a)! - score.get(b)!);
      place(t);
    }
  }

  const y = new Map<string, number>();
  let top = 0;
  tiers.forEach((ids) => {
    if (!ids.length) return;
    const rows = Math.ceil(ids.length / MAX_PER_ROW);
    ids.forEach((id, i) => y.set(id, top + Math.floor(i / MAX_PER_ROW) * (CARD_H + ROW_GAP)));
    top += rows * CARD_H + (rows - 1) * ROW_GAP + LANE_GAP;
  });

  return {
    nodes: nodes.map((n) => ({
      ...n,
      targetPosition: Position.Top,
      sourcePosition: Position.Bottom,
      position: { x: (x.get(n.id) || 0) - CARD_W / 2, y: y.get(n.id) || 0 },
    })),
    edges,
  };
}
