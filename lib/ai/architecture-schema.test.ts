import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ArchitectureOutputSchema,
  carryOverReplicas,
  withoutLogos,
  checkArchitectureText,
  parseModelJson,
  sanitizeArchitecture,
  validateArchitectureGraph,
} from "./architecture-schema.ts";

const valid = {
  services: [
    { id: "web", name: "Web", type: "frontend", technology: "React", description: "UI" },
    { id: "api", name: "API", type: "service", technology: "Node.js", description: "API" },
    { id: "db", name: "DB", type: "database", technology: "PostgreSQL", description: "Store" },
  ],
  connections: [
    { source: "web", target: "api", type: "sync", protocol: "HTTPS" },
    { source: "api", target: "db", type: "sync", protocol: "TCP" },
  ],
  patterns: ["layered"],
  scaling_model: "horizontal",
  summary: "Three tier app",
  product_description: "A product",
  workflow_documentation: {
    components: [{ id: "api", name: "API", description: "API", endpoints: [] }],
    workflows: [
      {
        name: "Signup",
        description: "",
        steps: [{ component: "api", action: "POST /signup", description: "" }],
      },
    ],
  },
};

test("accepts a valid architecture", () => {
  const r = checkArchitectureText(JSON.stringify(valid));
  assert.equal(r.ok, true);
  if (r.ok) assert.deepEqual(r.report.warnings, []);
});

test("tolerates a ```json fence around the payload", () => {
  const r = checkArchitectureText("```json\n" + JSON.stringify(valid) + "\n```");
  assert.equal(r.ok, true);
});

test("reports non-JSON output without throwing", () => {
  const r = checkArchitectureText("Sure! Here is your architecture:");
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.data, undefined);
    assert.match(r.problems[0], /not valid JSON/);
  }
});

test("accepts any role and normalizes it", () => {
  const open = structuredClone(valid);
  (open.services[1] as any).type = "Vector DB";
  const r = checkArchitectureText(JSON.stringify(open));
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.data.services[1].type, "vector-db");
});

test("logos survive iterations but are never shown to the model", () => {
  const before = { services: [{ id: "a", logo: "si:postgresql", replicas: 3 }, { id: "b" }] };
  const next = carryOverReplicas({ services: [{ id: "a" }, { id: "b", logo: "si:redis" }] }, before);
  assert.deepEqual(next.services, [{ id: "a", logo: "si:postgresql", replicas: 3 }, { id: "b", logo: "si:redis" }]);
  assert.deepEqual(withoutLogos(next).services, [{ id: "a", replicas: 3 }, { id: "b" }]);
});

test("coerces an unknown scaling model to horizontal", () => {
  const r = checkArchitectureText(JSON.stringify({ ...valid, scaling_model: "elastic" }));
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.data.scaling_model, "horizontal");
});

test("flags dangling edges, self loops and duplicate ids as errors", () => {
  const bad = structuredClone(valid);
  bad.services.push({ ...bad.services[0] });
  bad.connections.push(
    { source: "api", target: "cache", type: "sync", protocol: "TCP" },
    { source: "api", target: "api", type: "async", protocol: "AMQP" }
  );
  const r = checkArchitectureText(JSON.stringify(bad));
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.ok(r.data, "schema-valid output should be returned for sanitizing");
    const all = r.problems.join("\n");
    assert.match(all, /Duplicate service id "web"/);
    assert.match(all, /unknown target "cache"/);
    assert.match(all, /to itself/);
  }
});

test("warns (not errors) on design smells", () => {
  const arch = ArchitectureOutputSchema.parse({
    ...valid,
    services: [
      ...valid.services,
      { id: "orphan", name: "Orphan", type: "cache", technology: "Redis", description: "" },
    ],
    connections: [...valid.connections, { source: "web", target: "db", type: "sync", protocol: "TCP" }],
    workflow_documentation: {
      components: [],
      workflows: [{ name: "X", description: "", steps: [{ component: "ghost", action: "a", description: "" }] }],
    },
  });
  const report = validateArchitectureGraph(arch);
  assert.deepEqual(report.errors, []);
  const all = report.warnings.join("\n");
  assert.match(all, /"orphan" has no connections/);
  assert.match(all, /talks directly to database/);
  assert.match(all, /unknown component "ghost"/);
});

test("sanitize drops only broken edges and duplicate services", () => {
  const arch = ArchitectureOutputSchema.parse({
    ...valid,
    services: [...valid.services, valid.services[0]],
    connections: [
      ...valid.connections,
      valid.connections[0],
      { source: "api", target: "missing", type: "sync" },
      { source: "db", target: "db", type: "sync" },
    ],
  });
  const clean = sanitizeArchitecture(arch);
  assert.equal(clean.services.length, 3);
  assert.deepEqual(clean.connections, arch.connections.slice(0, 2));
  assert.deepEqual(validateArchitectureGraph(clean).errors, []);
});

test("parseModelJson throws on garbage", () => {
  assert.throws(() => parseModelJson("not json"));
  assert.throws(() => parseModelJson(undefined));
});

test("replica counts survive validation; out-of-range ones are dropped, not fatal", () => {
  const arch = structuredClone(valid);
  (arch.services[1] as Record<string, unknown>).replicas = 6;
  (arch.services[2] as Record<string, unknown>).replicas = 999;
  const r = checkArchitectureText(JSON.stringify(arch));
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.data.services[1].replicas, 6);
    assert.equal(r.data.services[2].replicas, undefined);
  }
});

test("carryOverReplicas keeps scaling the model left out, but not over its own choice", () => {
  const before = { services: [{ id: "api", replicas: 6 }, { id: "db", replicas: 2 }, { id: "gone", replicas: 3 }] };
  const next = {
    services: [
      { id: "api", name: "API" },
      { id: "db", name: "DB", replicas: 4 },
      { id: "new", name: "New" },
    ],
  };
  assert.deepEqual(carryOverReplicas(next, before).services, [
    { id: "api", name: "API", replicas: 6 },
    { id: "db", name: "DB", replicas: 4 },
    { id: "new", name: "New" },
  ]);
  assert.equal(carryOverReplicas(next, undefined), next);
});
