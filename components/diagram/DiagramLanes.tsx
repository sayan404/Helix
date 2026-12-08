"use client";

import React, { useMemo } from "react";
import { useNodes, useStore, type ReactFlowState } from "reactflow";
import { CARD_H, CARD_W, TIERS, tierOfNode } from "./utils/layout";

const PAD_X = 56;
const PAD_Y = 22;
const transformSelector = (s: ReactFlowState) => s.transform;

/**
 * Labelled background bands behind the diagram, one per tier (Clients,
 * Services, Data...). Each band follows the components in it, so it stays
 * right when they are dragged. Drawn under the nodes, never interactive.
 */
export function DiagramLanes() {
  const nodes = useNodes();
  const [tx, ty, zoom] = useStore(transformSelector);

  const lanes = useMemo(() => {
    if (nodes.length < 3) return [];
    const minX = Math.min(...nodes.map((n) => n.position.x)) - PAD_X;
    const maxX = Math.max(...nodes.map((n) => n.position.x + (n.width || CARD_W))) + PAD_X;
    const byTier = new Map<number, { top: number; bottom: number }>();
    for (const n of nodes) {
      const t = tierOfNode(n);
      const top = n.position.y;
      const bottom = n.position.y + (n.height || CARD_H);
      const cur = byTier.get(t);
      byTier.set(t, cur ? { top: Math.min(cur.top, top), bottom: Math.max(cur.bottom, bottom) } : { top, bottom });
    }
    return Array.from(byTier.entries())
      .sort(([a], [b]) => a - b)
      .map(([t, r], i) => ({
        key: t,
        label: TIERS[t].label,
        x: minX,
        y: r.top - PAD_Y,
        w: maxX - minX,
        h: r.bottom - r.top + PAD_Y * 2,
        shade: i % 2 === 0,
      }));
  }, [nodes]);

  if (!lanes.length) return null;
  // Keep lane titles readable when zoomed out.
  const labelScale = Math.max(1, 0.85 / zoom);

  return (
    <div className="diagram-lanes pointer-events-none absolute inset-0 overflow-hidden" aria-hidden>
      <div
        className="absolute left-0 top-0 origin-top-left"
        style={{ transform: `translate(${tx}px, ${ty}px) scale(${zoom})` }}
      >
        {lanes.map((l) => (
          <div
            key={l.key}
            className={
              "absolute rounded-2xl border border-dashed " +
              (l.shade
                ? "border-slate-300/70 bg-slate-500/[0.04] dark:border-slate-700/70 dark:bg-white/[0.025]"
                : "border-slate-300/50 bg-transparent dark:border-slate-700/50")
            }
            style={{ left: l.x, top: l.y, width: l.w, height: l.h }}
          >
            <span
              style={{ transform: `translateY(-50%) scale(${labelScale})`, transformOrigin: "left center" }}
              className="absolute left-4 top-0 whitespace-nowrap rounded-full border border-slate-300 bg-white px-2.5 py-0.5 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400"
            >
              {l.label}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

/** What the lines mean, and how to trace one. */
export function DiagramLegend() {
  return (
    <div className="flex items-center gap-4 whitespace-nowrap rounded-lg border border-gray-200 bg-white/90 px-3 py-1.5 text-[11px] text-gray-500 shadow-sm backdrop-blur-sm dark:border-gray-700 dark:bg-gray-800/90 dark:text-gray-400">
      <span className="flex items-center gap-1.5">
        <svg width="26" height="6" aria-hidden>
          <line x1="0" y1="3" x2="26" y2="3" stroke="#64748b" strokeWidth="2" />
        </svg>
        request / call
      </span>
      <span className="flex items-center gap-1.5">
        <svg width="26" height="6" aria-hidden>
          <line x1="0" y1="3" x2="26" y2="3" stroke="#f97316" strokeWidth="2" strokeDasharray="5 4" />
        </svg>
        async message
      </span>
      <span className="hidden text-gray-400 md:inline">Hover a component to trace its connections</span>
    </div>
  );
}
