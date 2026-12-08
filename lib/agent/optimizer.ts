import type { ArchitectureBlueprint, ScalabilityMetrics } from "../types";
import { simulateArchitecture } from "../sim/load-simulator.ts";
import { DESIGN_OP_JSON_SCHEMA, applyDesignOps } from "./design-ops.ts";

/**
 * Performance optimizer agent.
 *
 * The model iterates on a design using real tools: the load simulator to
 * measure, typed design edits to change it (validated, all-or-nothing), and
 * `finish` to stop. Whether the goal was met is decided by the simulator,
 * never by the model's own claim. Bounded by steps and a token budget.
 *
 * Provider-agnostic: the caller injects `model` (Gemini in the API route,
 * a scripted fake in tests).
 */

// Structural subset of the Gemini Content/Part types.
export interface AgentPart {
  text?: string;
  functionCall?: { id?: string; name?: string; args?: Record<string, unknown> };
  functionResponse?: { id?: string; name?: string; response?: Record<string, unknown> };
  [k: string]: unknown;
}
export interface AgentContent {
  role?: string;
  parts?: AgentPart[];
}

export interface AgentTokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface ToolDeclaration {
  name: string;
  description: string;
  parametersJsonSchema: unknown;
}

export type AgentModel = (req: {
  contents: AgentContent[];
  tools: ToolDeclaration[];
  system: string;
}) => Promise<{
  content: AgentContent;
  calls: Array<{ id?: string; name?: string; args?: Record<string, unknown> }>;
  text: string;
  usage: AgentTokenUsage;
}>;

export interface OptimizeGoal {
  targetRps: number;
  /** Optional latency objective at the target RPS. */
  maxP95Ms?: number;
}

export interface SimSnapshot {
  max_rps: number;
  p95_ms: number;
  avg_ms: number;
  success_rate: number;
  bottleneck: string | null;
  goal_met: boolean;
}

export type OptimizerEvent =
  | { type: "start"; goal: OptimizeGoal; baseline: SimSnapshot }
  | {
      type: "step";
      step: number;
      tool: string;
      ok: boolean;
      /** One-line summary for the UI trace. */
      summary: string;
      rationale?: string;
      applied?: string[];
      errors?: string[];
      metrics?: SimSnapshot;
    }
  | { type: "note"; message: string };

export interface OptimizeResult {
  architecture: ArchitectureBlueprint;
  before: SimSnapshot;
  after: SimSnapshot;
  goalMet: boolean;
  /** Every change that was applied, in order. */
  changes: string[];
  summary: string;
  steps: number;
  stopReason: "finished" | "goal_met" | "max_steps" | "token_budget" | "no_progress";
  tokenUsage: AgentTokenUsage;
  /** Full metrics for the final design at the target RPS. */
  metrics: ScalabilityMetrics;
}

export const OPTIMIZER_TOOLS: ToolDeclaration[] = [
  {
    name: "simulate_load",
    description:
      "Run the load simulator on the CURRENT design. Returns max sustainable RPS, the bottleneck, latency and the most utilized components at the given RPS.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        target_rps: { type: "integer", minimum: 1, description: "RPS to evaluate at; defaults to the goal" },
      },
    },
  },
  {
    name: "apply_changes",
    description:
      "Apply a batch of design changes. The batch is validated as a whole; if any change is invalid NOTHING is applied and the errors are returned. After applying, the design is re-simulated automatically.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        rationale: { type: "string", description: "One sentence: why these changes address the bottleneck" },
        changes: { type: "array", minItems: 1, maxItems: 8, items: DESIGN_OP_JSON_SCHEMA },
      },
      required: ["rationale", "changes"],
    },
  },
  {
    name: "finish",
    description:
      "Stop optimizing. Call when the goal is met, or when further changes would not help or would be unreasonable.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        summary: {
          type: "string",
          description: "2-4 sentences for the user: what changed, why, and any trade-offs or remaining risks",
        },
      },
      required: ["summary"],
    },
  },
];

export const OPTIMIZER_SYSTEM_PROMPT = `You are a staff performance engineer improving a system design so it meets a load goal.

Work in short loops: read the simulation, change the design to relieve the CURRENT bottleneck, check the new simulation, repeat.
Prefer the smallest realistic change, in roughly this order:
1. Scale out stateless services and gateways (set_replicas). Keep replicas reasonable (usually <= 20).
2. Put a cache in front of hot database reads (add a cache component + a sync connection from the service to it; the simulator models cache-aside).
3. Add database read replicas (set_replicas on the database) or switch to a horizontally scalable store only if clearly justified.
4. Move slow non-user-facing work behind a queue (async/pub-sub connections) so it leaves the request path.
Never remove functionality (clients and databases cannot be removed). Keep ids lowercase-hyphenated.
Every apply_changes result includes fresh metrics and goal_met. When goal_met is true, call finish.
If you cannot make progress, call finish and explain why.`;



export function snapshot(m: ScalabilityMetrics, goal: OptimizeGoal): SimSnapshot {
  const success = m.success_rate ?? 1;
  const meetsRps = m.max_rps >= goal.targetRps;
  const meetsP95 = goal.maxP95Ms ? m.p95_latency_ms <= goal.maxP95Ms : true;
  return {
    max_rps: m.max_rps,
    p95_ms: m.p95_latency_ms,
    avg_ms: m.avg_latency_ms,
    success_rate: success,
    bottleneck: m.bottleneck?.name ?? null,
    goal_met: meetsRps && meetsP95 && success >= 0.999,
  };
}

/** Compact, model-friendly view of the simulation. */
function simForModel(m: ScalabilityMetrics, goal: OptimizeGoal) {
  return {
    ...snapshot(m, goal),
    goal: goal,
    evaluated_at_rps: m.target_rps,
    bottleneck: m.bottleneck
      ? {
          id: m.bottleneck.id,
          name: m.bottleneck.name,
          type: m.bottleneck.type,
          on_request_path: m.bottleneck.on_request_path,
          capacity_rps: m.bottleneck.capacity_rps,
          hint: m.bottleneck.suggestion,
        }
      : null,
    busiest: (m.nodes || []).slice(0, 6).map((n) => ({
      id: n.id,
      utilization: Math.round(n.utilization * 100) / 100,
      instances: n.instances,
      capacity_rps: n.capacity_rps,
      on_request_path: n.on_request_path,
    })),
  };
}

function designForModel(a: ArchitectureBlueprint) {
  return {
    scaling_model: a.scaling_model,
    services: a.services.map((s) => ({
      id: s.id,
      name: s.name,
      type: s.type,
      technology: s.technology,
      ...(s.replicas ? { replicas: s.replicas } : {}),
    })),
    connections: a.connections.map((c) => `${c.source} -> ${c.target} (${c.type}${c.protocol ? `, ${c.protocol}` : ""})`),
  };
}

export async function runOptimizer(opts: {
  architecture: ArchitectureBlueprint;
  goal: OptimizeGoal;
  model: AgentModel;
  maxSteps?: number;
  tokenBudget?: number;
  onEvent?: (e: OptimizerEvent) => void;
}): Promise<OptimizeResult> {
  const { goal, model } = opts;
  const maxSteps = opts.maxSteps ?? 8;
  const tokenBudget = opts.tokenBudget ?? 80_000;
  const emit = opts.onEvent ?? (() => {});
  const usage: AgentTokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

  const sim = (a: ArchitectureBlueprint, rps = goal.targetRps) =>
    simulateArchitecture(a, { targetRps: rps });

  let current = opts.architecture;
  const baselineMetrics = sim(current);
  const before = snapshot(baselineMetrics, goal);
  emit({ type: "start", goal, baseline: before });

  const changes: string[] = [];
  let summary = "";
  let stopReason: OptimizeResult["stopReason"] = "max_steps";
  let steps = 0;
  let failedApplies = 0;

  const contents: AgentContent[] = [
    {
      role: "user",
      parts: [
        {
          text: `Goal: sustain ${goal.targetRps} RPS${goal.maxP95Ms ? ` with p95 <= ${goal.maxP95Ms} ms` : ""}.
You have at most ${maxSteps} tool calls.

Current design:
${JSON.stringify(designForModel(current), null, 1)}

Current simulation:
${JSON.stringify(simForModel(baselineMetrics, goal), null, 1)}`,
        },
      ],
    },
  ];

  if (before.goal_met) {
    stopReason = "goal_met";
    summary = `The design already sustains ${goal.targetRps.toLocaleString("en-US")} RPS (max ${before.max_rps.toLocaleString("en-US")}), so no changes were needed.`;
  } else {
    loop: while (steps < maxSteps) {
      if (usage.totalTokens >= tokenBudget) {
        stopReason = "token_budget";
        break;
      }
      const turn = await model({ contents, tools: OPTIMIZER_TOOLS, system: OPTIMIZER_SYSTEM_PROMPT });
      usage.inputTokens += turn.usage.inputTokens;
      usage.outputTokens += turn.usage.outputTokens;
      usage.totalTokens += turn.usage.totalTokens;
      contents.push(turn.content);

      if (!turn.calls.length) {
        steps++;
        contents.push({ role: "user", parts: [{ text: "Respond by calling one of the tools." }] });
        continue;
      }

      const responses: AgentPart[] = [];
      for (const call of turn.calls) {
        steps++;
        const name = call.name || "";
        const args = call.args || {};
        let response: Record<string, unknown>;

        if (name === "simulate_load") {
          const rps = Number(args.target_rps) > 0 ? Math.round(Number(args.target_rps)) : goal.targetRps;
          const m = sim(current, rps);
          response = simForModel(m, goal);
          emit({
            type: "step",
            step: steps,
            tool: name,
            ok: true,
            summary: `Simulated ${rps.toLocaleString("en-US")} RPS: bottleneck ${m.bottleneck?.name ?? "none"}, max ${m.max_rps.toLocaleString("en-US")} RPS`,
            metrics: snapshot(m, goal),
          });
        } else if (name === "apply_changes") {
          const raw = Array.isArray(args.changes) ? (args.changes as unknown[]) : [];
          const rationale = typeof args.rationale === "string" ? args.rationale : undefined;
          const res = raw.length
            ? applyDesignOps(current, raw)
            : { ok: false, architecture: current, errors: ["changes must be a non-empty array"], applied: [] };
          if (res.ok) {
            current = res.architecture;
            changes.push(...res.applied);
            failedApplies = 0;
            const m = sim(current);
            const snap = snapshot(m, goal);
            response = { applied: res.applied, simulation: simForModel(m, goal) };
            emit({ type: "step", step: steps, tool: name, ok: true, summary: res.applied.join("; "), rationale, applied: res.applied, metrics: snap });
          } else {
            failedApplies++;
            response = { applied: [], errors: res.errors, note: "Nothing was applied. Fix the errors and retry." };
            emit({ type: "step", step: steps, tool: name, ok: false, summary: "Rejected invalid changes", rationale, errors: res.errors });
            if (failedApplies >= 3) {
              stopReason = "no_progress";
              break loop;
            }
          }
        } else if (name === "finish") {
          summary = typeof args.summary === "string" ? args.summary.trim() : "";
          stopReason = "finished";
          emit({ type: "step", step: steps, tool: name, ok: true, summary: "Finished" });
          break loop;
        } else {
          response = { error: `Unknown tool "${name}"` };
          emit({ type: "step", step: steps, tool: name, ok: false, summary: `Unknown tool ${name}` });
        }

        responses.push({ functionResponse: { id: call.id, name, response } });
        if (steps >= maxSteps) break;
      }
      contents.push({ role: "user", parts: responses });
    }
  }

  const metrics = sim(current);
  const after = snapshot(metrics, goal);
  if (stopReason === "max_steps" && after.goal_met) stopReason = "goal_met";

  if (!summary) {
    summary = after.goal_met
      ? `Reached ${after.max_rps.toLocaleString("en-US")} RPS (goal ${goal.targetRps.toLocaleString("en-US")}) with ${changes.length} change${changes.length === 1 ? "" : "s"}.`
      : `Stopped before reaching the goal: max ${after.max_rps.toLocaleString("en-US")} RPS against a goal of ${goal.targetRps.toLocaleString("en-US")}${after.bottleneck ? `; ${after.bottleneck} is still the bottleneck` : ""}.`;
  }

  return {
    architecture: current,
    before,
    after,
    goalMet: after.goal_met,
    changes,
    summary,
    steps,
    stopReason,
    tokenUsage: usage,
    metrics,
  };
}


