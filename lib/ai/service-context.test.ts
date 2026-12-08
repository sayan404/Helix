import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildServiceContext,
  renderServiceContext,
  type ContextArchitecture,
} from "./service-context.ts";

const arch: ContextArchitecture = {
  summary: "An order platform",
  services: [
    { id: "web", name: "Web App", type: "frontend", technology: "React" },
    { id: "orders", name: "Orders Service", type: "service", technology: "Node.js", description: "Short" },
    { id: "orders-db", name: "Orders DB", type: "database", technology: "PostgreSQL" },
    { id: "cache", name: "Cache", type: "cache", technology: "Redis" },
    { id: "events", name: "Events", type: "queue", technology: "Kafka" },
  ],
  connections: [
    { source: "web", target: "orders", type: "sync", protocol: "HTTPS" },
    { source: "orders", target: "orders-db", type: "sync", protocol: "TCP" },
    { source: "orders", target: "orders-db", type: "sync", protocol: "TCP" },
    { source: "orders", target: "cache", type: "sync" },
    { source: "orders", target: "events", type: "pub-sub", protocol: "Kafka" },
    { source: "orders", target: "ghost", type: "sync" },
  ],
  workflow_documentation: {
    components: [
      {
        id: "orders",
        description: "Creates and tracks customer orders with idempotency keys and inventory reservation.",
        endpoints: [
          {
            method: "post",
            path: "/api/v1/orders",
            description: "Create an order",
            request: { body: "{ items: [{sku, qty}] }", headers: "Authorization: Bearer" },
            response: { status: "201, 400", body: "{ id, status }" },
            validation: "qty >= 1",
          },
        ],
      },
    ],
    workflows: [
      {
        name: "Checkout",
        steps: [
          { component: "web", action: "Submit cart" },
          { component: "orders", action: "POST /api/v1/orders", description: "Persist and publish" },
        ],
      },
    ],
  },
};

test("collects endpoints, deps, callers and workflow steps", () => {
  const ctx = buildServiceContext(arch, { id: "orders" });
  assert.ok(ctx);
  assert.equal(ctx.endpoints.length, 1);
  assert.deepEqual(
    ctx.dependencies.map((d) => [d.id, d.envVar]),
    [
      ["orders-db", "ORDERS_DB_DATABASE_URL"],
      ["cache", "CACHE_REDIS_URL"],
      ["events", "EVENTS_KAFKA_BROKERS"],
    ],
    "deduplicated, dangling edges dropped, env vars by type"
  );
  assert.deepEqual(ctx.callers.map((c) => c.id), ["web"]);
  assert.deepEqual(ctx.workflowSteps.map((s) => s.action), ["POST /api/v1/orders"]);
  assert.match(ctx.service.description!, /idempotency/, "prefers richer doc description");
});

test("falls back to case-insensitive name lookup", () => {
  assert.equal(buildServiceContext(arch, { id: "nope", name: "orders service" })?.service.id, "orders");
  assert.equal(buildServiceContext(arch, { name: "missing" }), null);
});

test("renders a readable, bounded prompt block", () => {
  const text = renderServiceContext(buildServiceContext(arch, { id: "orders" })!);
  assert.match(text, /POST \/api\/v1\/orders: Create an order/);
  assert.match(text, /request body: \{ items/);
  assert.match(text, /response: 201, 400 \| \{ id, status \}/);
  assert.match(text, /env ORDERS_DB_DATABASE_URL/);
  assert.match(text, /\[Checkout\] POST \/api\/v1\/orders/);

  const small = renderServiceContext(buildServiceContext(arch, { id: "orders" })!, 50);
  assert.ok(small.length <= 51);
});

test("works on architectures without documentation", () => {
  const ctx = buildServiceContext({ services: arch.services, connections: [] }, { id: "orders" });
  assert.ok(ctx);
  assert.equal(renderServiceContext(ctx).includes("Endpoints"), false);
});
