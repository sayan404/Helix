import { test } from "node:test";
import assert from "node:assert/strict";
import { guessRole, kindOf, normalizeRole, roleLabel } from "./roles.ts";

test("core roles map to themselves", () => {
  for (const k of ["service", "database", "cache", "queue", "gateway", "cdn", "load-balancer", "frontend", "mobile", "desktop"]) {
    assert.equal(kindOf(k), k);
  }
});

test("free-form roles resolve to a behaviour", () => {
  const cases: Array<[string, string, string?]> = [
    ["vector-db", "database"],
    ["Vector DB", "database"],
    ["search", "database"],
    ["data-warehouse", "database"],
    ["event-stream", "queue"],
    ["workflow-engine", "queue"],
    ["object-storage", "storage"],
    ["payment-provider", "external"],
    ["external-api", "external"],
    ["observability", "ops"],
    ["ci-cd", "ops"],
    ["web", "frontend"],
    ["ios", "mobile"],
    ["api-gateway", "gateway"],
    ["reverse-proxy", "load-balancer"],
    ["ml-model", "service"],
    ["auth", "service"],
    ["stream-processor-service", "service"],
    ["webhook-service", "service"],
  ];
  for (const [role, kind] of cases) assert.equal(kindOf(role), kind, role);
});

test("an unknown role falls back to the technology, then to service", () => {
  assert.equal(kindOf("thing", "PostgreSQL 16"), "database");
  assert.equal(kindOf("thing", "Stripe"), "external");
  assert.equal(kindOf("thing", "Redis"), "cache");
  assert.equal(kindOf("thing", "Bun + Hono"), "service");
});

test("a generic 'service' defers to technology that is clearly ops, third-party or storage", () => {
  assert.equal(kindOf("service", "Prometheus, Grafana, Loki"), "ops");
  assert.equal(kindOf("service", "Kubernetes"), "ops");
  assert.equal(kindOf("service", "Stripe"), "external");
  assert.equal(kindOf("service", "S3-compatible Object Storage"), "storage");
  assert.equal(kindOf("service", "Node.js (TypeScript) + Express"), "service");
  // An explicit specific role is never overridden.
  assert.equal(kindOf("database", "Kubernetes operator"), "database");
});

test("guessRole reads a name or a technology", () => {
  assert.equal(guessRole("Supabase"), "database");
  assert.equal(guessRole("Temporal"), "queue");
  assert.equal(guessRole("Stripe"), "external-api");
  assert.equal(guessRole("Checkout service"), "service");
  assert.equal(guessRole("Cloudflare"), "cdn");
  assert.equal(guessRole("Bun + Hono"), "service");
});

test("labels", () => {
  assert.equal(normalizeRole(" VectorDB "), "vector-db");
  assert.equal(roleLabel("vector-db"), "Vector DB");
  assert.equal(roleLabel("ci-cd"), "CI CD");
});
