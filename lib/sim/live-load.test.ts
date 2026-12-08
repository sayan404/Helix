import { test } from "node:test";
import assert from "node:assert/strict";
import type { ArchitectureBlueprint } from "../types";
import { simulateArchitecture } from "./load-simulator.ts";
import { dialMax, metricsAt, nodeLoadsAt } from "./live-load.ts";

const arch: ArchitectureBlueprint = {
  id: "1",
  prompt: "shop",
  summary: "",
  patterns: [],
  scaling_model: "horizontal",
  created_at: "",
  updated_at: "",
  services: [
    { id: "web", name: "Web", type: "frontend" },
    { id: "api", name: "API", type: "service", technology: "Node.js" },
    { id: "db", name: "DB", type: "database", technology: "PostgreSQL" },
  ],
  connections: [
    { source: "web", target: "api", type: "sync" },
    { source: "api", target: "db", type: "sync" },
  ],
};

const sim = simulateArchitecture(arch);

test("node loads at the simulated target match the simulator", () => {
  const live = nodeLoadsAt(sim, sim.target_rps!);
  for (const n of sim.nodes!) {
    const l = live.get(n.id)!;
    assert.ok(Math.abs(l.utilization - n.utilization) < 0.01, n.id);
    assert.equal(l.status, n.status);
  }
});

test("the bottleneck saturates exactly at max_rps and is only flagged then", () => {
  const bn = sim.bottleneck!.id;
  assert.equal(nodeLoadsAt(sim, sim.max_rps * 0.9).get(bn)!.isBottleneck, false);
  const at = nodeLoadsAt(sim, sim.max_rps + 1).get(bn)!;
  assert.equal(at.status, "saturated");
  assert.equal(at.isBottleneck, true);
});

test("metrics follow the load curve: latency rises, success falls past capacity", () => {
  const low = metricsAt(sim, sim.max_rps * 0.2);
  const high = metricsAt(sim, dialMax(sim));
  assert.ok(high.p95Ms > low.p95Ms);
  assert.ok(high.successRate < low.successRate);
  assert.equal(low.saturated, false);
  assert.equal(high.saturated, true);
  assert.ok(dialMax(sim) > sim.max_rps);
});
