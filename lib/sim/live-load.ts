import type { ScalabilityMetrics, SimulatedNode } from "../types";

/**
 * Re-evaluate a finished simulation at any entry load, instantly, for the
 * live "traffic dial" on the diagram. In the model every component's load is
 * linear in entry RPS (calls-per-request × RPS), so utilization scales
 * exactly; latency and success rate come from the simulated load curve.
 */

export interface LiveNodeLoad {
  utilization: number;
  loadRps: number;
  status: SimulatedNode["status"];
  isBottleneck: boolean;
  onRequestPath: boolean;
}

export interface LiveMetrics {
  rps: number;
  avgMs: number;
  p95Ms: number;
  successRate: number;
  /** rps / max sustainable rps. */
  pressure: number;
  saturated: boolean;
}

export function statusFor(rho: number): SimulatedNode["status"] {
  if (rho >= 1) return "saturated";
  if (rho >= 0.8) return "hot";
  if (rho >= 0.6) return "warm";
  return "ok";
}

/** Highest load the dial goes to: the end of the simulated curve. */
export function dialMax(sim: ScalabilityMetrics): number {
  const last = sim.load_points?.[sim.load_points.length - 1]?.load;
  return Math.max(1, Math.round(last || sim.max_rps * 1.25 || 1));
}

export function nodeLoadsAt(sim: ScalabilityMetrics, rps: number): Map<string, LiveNodeLoad> {
  const map = new Map<string, LiveNodeLoad>();
  for (const n of sim.nodes || []) {
    const loadRps = n.calls_per_request * rps;
    const utilization = n.capacity_rps > 0 ? loadRps / n.capacity_rps : 0;
    map.set(n.id, {
      utilization,
      loadRps,
      status: statusFor(utilization),
      // The first component to saturate is flagged once it actually has.
      isBottleneck: sim.bottleneck?.id === n.id && utilization >= 1,
      onRequestPath: n.on_request_path,
    });
  }
  return map;
}

export function metricsAt(sim: ScalabilityMetrics, rps: number): LiveMetrics {
  const pts = sim.load_points || [];
  const pressure = sim.max_rps > 0 ? rps / sim.max_rps : 0;
  const base = { rps, pressure, saturated: pressure >= 1 };
  if (!pts.length) {
    return { ...base, avgMs: sim.avg_latency_ms, p95Ms: sim.p95_latency_ms, successRate: 1 };
  }
  const p95Of = (p: (typeof pts)[number]) => p.p95_latency ?? p.latency;
  if (rps <= pts[0].load) {
    const p = pts[0];
    return { ...base, avgMs: p.latency, p95Ms: p95Of(p), successRate: p.success_rate };
  }
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    if (rps <= b.load) {
      const t = (rps - a.load) / Math.max(1, b.load - a.load);
      const lerp = (x: number, y: number) => x + (y - x) * t;
      return {
        ...base,
        avgMs: lerp(a.latency, b.latency),
        p95Ms: lerp(p95Of(a), p95Of(b)),
        successRate: lerp(a.success_rate, b.success_rate),
      };
    }
  }
  const last = pts[pts.length - 1];
  return { ...base, avgMs: last.latency, p95Ms: p95Of(last), successRate: last.success_rate };
}
