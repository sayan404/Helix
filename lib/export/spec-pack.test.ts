import { test } from "node:test";
import assert from "node:assert/strict";
import type { ArchitectureBlueprint } from "../types";
import { buildSpecPack, toOpenApiPath } from "./spec-pack.ts";

const arch: ArchitectureBlueprint = {
  id: "1",
  prompt: "Link shortener - Iteration: add analytics",
  summary: "Shortens links and counts clicks.",
  patterns: ["microservices"],
  scaling_model: "horizontal",
  created_at: "",
  updated_at: "",
  services: [
    { id: "web", name: "Web App", type: "frontend", technology: "React" },
    { id: "api", name: "Link API", type: "service", technology: "Node.js", replicas: 6, description: "Creates and resolves links." },
    { id: "worker", name: "Click Worker", type: "service", technology: "Go" },
    { id: "db", name: "Links DB", type: "database", technology: "PostgreSQL" },
    { id: "kafka", name: "Clicks", type: "queue", technology: "Kafka" },
  ],
  connections: [
    { source: "web", target: "api", type: "sync", protocol: "HTTPS" },
    { source: "api", target: "worker", type: "sync", protocol: "gRPC" },
    { source: "api", target: "db", type: "sync" },
    { source: "worker", target: "kafka", type: "async", protocol: "Kafka" },
  ],
  workflow_documentation: {
    components: [
      {
        id: "api",
        name: "Link API",
        description: "Creates and resolves short links, emits click events.",
        endpoints: [
          {
            method: "GET",
            path: "/links/:code?ref=x",
            description: "Resolve a short code. Redirects to the target.",
            response: { status: "302 redirect, 404 if unknown", body: "Location header" },
          },
          {
            method: "POST",
            path: "links",
            description: "Create a link.",
            request: { body: "{ url: string }" },
            response: { status: "201, 400, 401", body: "{ code, url }" },
            authentication: "JWT bearer token",
          } as any,
        ],
      },
    ],
    workflows: [
      {
        name: "Create link",
        description: "",
        steps: [{ component: "api", action: "POST /links", description: "store it" }],
      },
    ],
  },
};

test("toOpenApiPath converts :params and drops query strings", () => {
  assert.deepEqual(toOpenApiPath("/links/:code?ref=x"), { path: "/links/{code}", params: ["code"] });
  assert.deepEqual(toOpenApiPath("links"), { path: "/links", params: [] });
});

test("spec pack has agent instructions, docs and one spec per buildable component", () => {
  const { name, files } = buildSpecPack(arch);
  assert.equal(name, "link-shortener-spec");
  for (const f of [
    "README.md",
    "AGENTS.md",
    "CLAUDE.md",
    "prompts/build.md",
    "docs/architecture.md",
    "docs/workflows.md",
    "architecture.json",
    "infra/.env.example",
    "services/link-api/SPEC.md",
    "services/link-api/openapi.json",
    "services/click-worker/openapi.json",
    "apps/web-app/SPEC.md",
  ]) {
    assert.ok(files[f], `missing ${f}`);
  }
  // Clients get a SPEC but no API contract; infrastructure gets neither.
  assert.equal(files["apps/web-app/openapi.json"], undefined);
  assert.ok(!Object.keys(files).some((f) => f.includes("links-db")));
  assert.match(files["CLAUDE.md"], /@AGENTS\.md/);
  assert.match(files["infra/.env.example"], /DB_DATABASE_URL=/);
  assert.match(files["services/link-api/SPEC.md"], /Instances: 6/);
});

test("openapi carries paths, params, auth and status codes from the design", () => {
  const spec = JSON.parse(buildSpecPack(arch).files["services/link-api/openapi.json"]);
  assert.equal(spec.openapi, "3.1.0");
  assert.ok(spec.paths["/health"].get);
  const resolve = spec.paths["/links/{code}"].get;
  assert.deepEqual(resolve.parameters.map((p: any) => p.name), ["code"]);
  assert.deepEqual(Object.keys(resolve.responses).sort(), ["302", "404"]);
  const create = spec.paths["/links"].post;
  assert.deepEqual(Object.keys(create.responses).sort(), ["201", "400", "401"]);
  assert.ok(create.requestBody);
  assert.deepEqual(create.security, [{ bearerAuth: [] }]);
  assert.equal(spec.components.securitySchemes.bearerAuth.scheme, "bearer");
});

test("build order puts a service's dependencies first; diagram marks async edges", () => {
  const { files } = buildSpecPack(arch);
  const agents = files["AGENTS.md"];
  assert.ok(agents.indexOf("Click Worker (") < agents.indexOf("Link API ("), "worker before api");
  assert.ok(agents.indexOf("Link API (") < agents.indexOf("Web App ("), "api before web");
  assert.match(files["docs/architecture.md"], /n_worker -\.->\|Kafka\| n_kafka/);
});
