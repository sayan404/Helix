import { test } from "node:test";
import assert from "node:assert/strict";
import { simulateArchitecture } from "./load-simulator.ts";
import type { ArchitectureBlueprint } from "../types";

function arch(
  services: Array<[string, ArchitectureBlueprint["services"][number]["type"], string?]>,
  connections: Array<[string, string, ("sync" | "async" | "pub-sub")?]>,
  scaling: ArchitectureBlueprint["scaling_model"] = "horizontal"
): ArchitectureBlueprint {
  return {
    id: "t",
    prompt: "",
    patterns: [],
    summary: "",
    created_at: "",
    updated_at: "",
    scaling_model: scaling,
    services: services.map(([id, type, technology]) => ({ id, name: id, type, technology })),
    connections: connections.map(([source, target, type = "sync"]) => ({ source, target, type })),
  };
}

const shop = arch(
  [
    ["web", "frontend", "React"],
    ["gw", "gateway", "NGINX"],
    ["api", "service", "Node.js"],
    ["db", "database", "PostgreSQL"],
  ],
  [
    ["web", "gw"],
    ["gw", "api"],
    ["api", "db"],
  ]
);

test("finds the first component to saturate", () => {
  const r = simulateArchitecture(shop);
  // api: 3 x 1200 = 3600 rps; db: 4000 rps; gateway: 3 x 10000.
  assert.equal(r.bottleneck?.id, "api");
  assert.equal(r.max_rps, 3600);
  assert.equal(r.nodes?.[0].id, "api", "nodes sorted by utilization");
  assert.ok(r.nodes!.every((n) => n.id !== "web"), "clients are not capacity nodes");
});

test("a cache in front of the database cuts database load to misses", () => {
  const withCache = arch(
    [
      ["web", "frontend"],
      ["api", "service", "Go"],
      ["redis", "cache", "Redis"],
      ["db", "database", "PostgreSQL"],
    ],
    [
      ["web", "api"],
      ["api", "redis"],
      ["api", "db"],
    ]
  );
  const noCache = arch(
    [
      ["web", "frontend"],
      ["api", "service", "Go"],
      ["db", "database", "PostgreSQL"],
    ],
    [
      ["web", "api"],
      ["api", "db"],
    ]
  );
  const a = simulateArchitecture(noCache);
  const b = simulateArchitecture(withCache);
  assert.equal(a.bottleneck?.id, "db"); // Go 9000 > PG 4000
  assert.equal(a.max_rps, 4000);
  assert.equal(b.bottleneck?.id, "api"); // DB now sees 20% -> 20000
  assert.ok(b.max_rps > a.max_rps);
  assert.equal(b.nodes!.find((n) => n.id === "db")!.calls_per_request, 0.2);
});

test("latency rises with load and requests fail past saturation", () => {
  const r = simulateArchitecture(shop);
  const pts = r.load_points;
  assert.ok(pts.length > 10);
  for (let i = 1; i < pts.length; i++) {
    assert.ok(pts[i].latency >= pts[i - 1].latency, "latency is monotonic");
  }
  assert.equal(pts[0].success_rate, 1);
  assert.ok(pts[pts.length - 1].success_rate < 1, "overloaded points shed requests");
  assert.ok(r.p99_latency_ms >= r.p95_latency_ms && r.p95_latency_ms >= r.avg_latency_ms);
  // Includes the 30ms client hop plus three server hops.
  assert.ok(r.avg_latency_ms > 30 && r.avg_latency_ms < 200, `avg ${r.avg_latency_ms}`);
});

test("respects an explicit target RPS", () => {
  const r = simulateArchitecture(shop, { targetRps: 3000 });
  assert.equal(r.target_rps, 3000);
  const api = r.nodes!.find((n) => n.id === "api")!;
  assert.equal(api.load_rps, 3000);
  assert.ok(Math.abs(api.utilization - 3000 / 3600) < 0.001);
  assert.equal(api.status, "hot");
});

test("async edges carry load but not latency", () => {
  const sync = arch(
    [["web", "frontend"], ["api", "service"], ["worker", "service", "Python"]],
    [["web", "api"], ["api", "worker", "sync"]]
  );
  const async = arch(
    [["web", "frontend"], ["api", "service"], ["worker", "service", "Python"]],
    [["web", "api"], ["api", "worker", "async"]]
  );
  const s = simulateArchitecture(sync, { targetRps: 100 });
  const a = simulateArchitecture(async, { targetRps: 100 });
  assert.equal(a.bottleneck?.id, "worker", "async consumer can still be the bottleneck");
  assert.ok(a.avg_latency_ms < s.avg_latency_ms);
});

test("survives cycles, dangling edges and frontend-only designs", () => {
  const cyclic = arch(
    [["a", "service"], ["b", "service"]],
    [["a", "b"], ["b", "a"], ["a", "ghost"]]
  );
  const r = simulateArchitecture(cyclic);
  assert.ok(r.max_rps > 0 && Number.isFinite(r.avg_latency_ms));

  const fe = simulateArchitecture(arch([["web", "frontend"]], []));
  assert.equal(fe.max_rps, 0);
  assert.equal(fe.bottleneck, null);
  assert.ok(fe.note);
});

test("vertical scaling means one bigger instance", () => {
  const v = simulateArchitecture({ ...shop, scaling_model: "vertical" });
  const api = v.nodes!.find((n) => n.id === "api")!;
  assert.equal(api.instances, 1);
  assert.equal(api.capacity_rps, 2400);
});

test("a saturated async consumer grows a backlog but does not fail requests", () => {
  const a = arch(
    [["web", "frontend"], ["api", "service"], ["q", "queue", "Kafka"], ["worker", "service", "Python"]],
    [["web", "api"], ["api", "q", "pub-sub"], ["q", "worker", "async"]]
  );
  const r = simulateArchitecture(a);
  assert.equal(r.bottleneck?.id, "worker");
  assert.equal(r.bottleneck?.on_request_path, false);
  assert.match(r.bottleneck!.suggestion, /backlog/);
  const last = r.load_points[r.load_points.length - 1];
  assert.equal(last.success_rate, 1, "users are not affected");
  assert.ok(last.p95_latency! < 1000, `p95 ${last.p95_latency}`);
  assert.equal(r.nodes!.find((n) => n.id === "worker")!.on_request_path, false);
  assert.equal(r.nodes!.find((n) => n.id === "api")!.on_request_path, true);
});

test("explicit replicas override the scaling-model default", () => {
  const scaled = {
    ...shop,
    services: shop.services.map((s) => (s.id === "api" ? { ...s, replicas: 10 } : s)),
  };
  const r = simulateArchitecture(scaled);
  assert.equal(r.nodes!.find((n) => n.id === "api")!.instances, 10);
  assert.equal(r.bottleneck?.id, "db", "the bottleneck moves once the API scales");
  assert.equal(r.max_rps, 4000);
});
