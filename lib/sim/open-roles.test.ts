import { test } from "node:test";
import assert from "node:assert/strict";
import type { ArchitectureBlueprint } from "../types";
import { simulateArchitecture } from "./load-simulator.ts";

const arch: ArchitectureBlueprint = {
  id: "1",
  prompt: "checkout",
  summary: "",
  patterns: [],
  scaling_model: "horizontal",
  created_at: "",
  updated_at: "",
  services: [
    { id: "web", name: "Storefront", type: "web", technology: "Next.js" },
    { id: "api", name: "Checkout", type: "checkout-backend", technology: "Bun + Hono" },
    { id: "vec", name: "Recs", type: "vector-db", technology: "Qdrant" },
    { id: "pay", name: "Payments", type: "payment-provider", technology: "Stripe" },
    { id: "obs", name: "Telemetry", type: "observability", technology: "Grafana" },
  ],
  connections: [
    { source: "web", target: "api", type: "sync" },
    { source: "api", target: "vec", type: "sync" },
    { source: "api", target: "pay", type: "sync" },
    { source: "api", target: "obs", type: "async" },
  ],
};

test("free-form roles simulate by behaviour", () => {
  const sim = simulateArchitecture(arch);
  const byId = new Map(sim.nodes!.map((n) => [n.id, n]));
  // "web" is a client: traffic enters there and it has no capacity.
  assert.ok(!byId.has("web"));
  assert.equal(byId.get("vec")!.model.includes("DB"), true);
  assert.match(byId.get("pay")!.model, /third-party/);
  // Ops tooling sits beside the request path, with no capacity model.
  assert.ok(!byId.has("obs"));
  assert.ok(sim.max_rps > 0);
  // A third-party call adds internet latency to the request.
  assert.ok(sim.avg_latency_ms > 120);
});
