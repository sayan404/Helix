import React, { createContext, memo, useContext } from "react";
import {
  BaseEdge,
  EdgeProps,
  getBezierPath,
  getSmoothStepPath,
  getStraightPath,
} from "reactflow";
import type { NodeLoad } from "./CustomNode";

/**
 * Shared, frequently-changing diagram state for nodes and edges: which node
 * is hovered (to spotlight its neighbourhood) and per-node simulated load.
 */
export interface DiagramFx {
  hoveredId: string | null;
  /** Hovered node plus its direct neighbours. */
  focusIds: Set<string> | null;
  load: Map<string, NodeLoad> | null;
  /** Fewer particles on very large graphs. */
  dense: boolean;
  /** Entry load as a fraction of capacity (0..~1.25), for edges out of clients. */
  intensity: number | null;
}

export const DiagramFxContext = createContext<DiagramFx>({
  hoveredId: null,
  focusIds: null,
  load: null,
  dense: false,
  intensity: null,
});

const COLORS = {
  sync: "#60a5fa",
  async: "#f97316",
  hot: "#fb923c",
  saturated: "#ef4444",
};

type PathKind = "smoothstep" | "step" | "straight" | "default";

function pathFor(kind: PathKind, p: EdgeProps): [string, number, number] {
  const args = {
    sourceX: p.sourceX,
    sourceY: p.sourceY,
    targetX: p.targetX,
    targetY: p.targetY,
    sourcePosition: p.sourcePosition,
    targetPosition: p.targetPosition,
  };
  if (kind === "straight") {
    const [path, x, y] = getStraightPath(args);
    return [path, x, y];
  }
  if (kind === "default") {
    const [path, x, y] = getBezierPath(args);
    return [path, x, y];
  }
  const [path, x, y] = getSmoothStepPath({
    ...args,
    borderRadius: kind === "step" ? 0 : 8,
  });
  return [path, x, y];
}

/**
 * An edge with "requests" flowing along it. Dots move faster on busier
 * paths (from the last simulation), turn red into a saturated component,
 * and the edge is spotlighted when either end is hovered.
 */
function makeFlowEdge(kind: PathKind) {
  const FlowEdge = (props: EdgeProps) => {
    const fx = useContext(DiagramFxContext);
    const [path, labelX, labelY] = pathFor(kind, props);

    const isAsync = !!props.animated;
    const targetLoad = fx.load?.get(props.target);
    const sourceLoad = fx.load?.get(props.source);
    const touchesHover =
      !!fx.hoveredId && (props.source === fx.hoveredId || props.target === fx.hoveredId);
    const dimmed = !!fx.hoveredId && !touchesHover;

    const color =
      targetLoad?.status === "saturated"
        ? COLORS.saturated
        : targetLoad?.status === "hot"
        ? COLORS.hot
        : isAsync
        ? COLORS.async
        : COLORS.sync;

    // Busier edge -> more, faster particles. Durations are bucketed so the
    // live traffic dial does not restart every dot on every tick.
    const util = Math.min(
      1,
      Math.max(sourceLoad?.utilization ?? fx.intensity ?? 0.25, targetLoad?.utilization ?? 0)
    );
    const duration = Math.round((3.2 - 2.2 * util) * 4) / 4;
    const particles =
      fx.dense && !touchesHover
        ? 1
        : fx.intensity == null
        ? isAsync
          ? 3
          : 2
        : util < 0.01
        ? 0
        : Math.max(1, Math.min(6, Math.round(1 + util * 5)));
    // Into a saturated component on the request path, some requests fail:
    // every other dot fades out before it arrives.
    const dropping = targetLoad?.status === "saturated" && targetLoad.onRequestPath;

    const baseStroke = (props.style?.stroke as string) || (isAsync ? COLORS.async : "#64748b");

    return (
      <g
        className="flow-edge"
        style={{ opacity: dimmed ? 0.15 : 1, transition: "opacity 200ms ease" }}
      >
        {touchesHover && (
          <path
            d={path}
            fill="none"
            stroke={color}
            strokeWidth={8}
            strokeOpacity={0.18}
            className="flow-glow"
          />
        )}
        <BaseEdge
          id={props.id}
          path={path}
          markerEnd={props.markerEnd}
          markerStart={props.markerStart}
          interactionWidth={props.interactionWidth}
          label={props.label}
          labelX={labelX}
          labelY={labelY}
          labelStyle={props.labelStyle}
          labelShowBg={props.labelShowBg}
          labelBgStyle={props.labelBgStyle}
          labelBgPadding={props.labelBgPadding}
          labelBgBorderRadius={props.labelBgBorderRadius ?? 4}
          style={{
            ...props.style,
            stroke: touchesHover ? color : baseStroke,
            strokeWidth: touchesHover ? 2.5 : (props.style?.strokeWidth as number) || 2,
            transition: "stroke 200ms ease",
          }}
        />
        {!dimmed &&
          Array.from({ length: particles }, (_, i) => (
            <circle
              key={i}
              r={touchesHover ? 3.5 : 2.5}
              fill={color}
              className="flow-particle"
              style={{ filter: `drop-shadow(0 0 3px ${color})` }}
            >
              <animateMotion
                dur={`${duration.toFixed(2)}s`}
                // Negative offset: start mid-path instead of parking at (0,0).
                begin={`-${((duration / particles) * i).toFixed(2)}s`}
                repeatCount="indefinite"
                path={path}
                calcMode="linear"
              />
              {dropping && i % 2 === 1 && (
                <animate
                  attributeName="opacity"
                  values="1;1;0;0"
                  keyTimes="0;0.55;0.8;1"
                  dur={`${duration.toFixed(2)}s`}
                  begin={`-${((duration / particles) * i).toFixed(2)}s`}
                  repeatCount="indefinite"
                />
              )}
            </circle>
          ))}
      </g>
    );
  };
  FlowEdge.displayName = `FlowEdge(${kind})`;
  return memo(FlowEdge);
}

/** Overrides React Flow's built-in edge types, so every edge style animates. */
export const flowEdgeTypes = {
  smoothstep: makeFlowEdge("smoothstep"),
  step: makeFlowEdge("step"),
  straight: makeFlowEdge("straight"),
  default: makeFlowEdge("default"),
};
