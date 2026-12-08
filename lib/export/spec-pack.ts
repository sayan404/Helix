/**
 * "Spec pack": everything a coding agent (Claude Code, Cursor, Copilot...)
 * needs to build a Helix design for real, as plain files: agent
 * instructions, architecture + workflow docs, one OpenAPI spec and SPEC.md
 * per service, and the env vars that wire services to their dependencies.
 *
 * Pure and deterministic (no I/O, no model calls), so it is instant, free and
 * unit-testable.
 */
import type { ArchitectureBlueprint, ScalabilityMetrics, SystemNode } from "../types";
import { buildServiceContext, type ServiceContext } from "../ai/service-context.ts";
import { kindOf, roleLabel, type Kind } from "../roles.ts";

export interface SpecPack {
  /** Folder/zip name, e.g. "url-shortener-spec". */
  name: string;
  /** Relative path -> file content. */
  files: Record<string, string>;
}

// Roles are free-form; what goes where in the pack follows behaviour.
const APP_KINDS = new Set<Kind>(["frontend", "mobile", "desktop"]);
const INFRA_KINDS = new Set<Kind>(["database", "cache", "queue", "gateway", "cdn", "load-balancer", "storage", "ops"]);
const kindOfNode = (s: { type: string; technology?: string }) => kindOf(s.type, s.technology);
const isApp = (s: { type: string; technology?: string }) => APP_KINDS.has(kindOfNode(s));

export function slugify(s: string, fallback = "component"): string {
  const slug = s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || fallback;
}

function text(v: unknown): string {
  if (v == null) return "";
  if (typeof v === "string") return v.trim();
  return JSON.stringify(v, null, 2);
}

const firstSentence = (s: string, max = 120) => {
  const t = s.replace(/\s+/g, " ").trim();
  const cut = t.match(/^.*?[.!?](\s|$)/)?.[0]?.trim() || t;
  return cut.length > max ? `${cut.slice(0, max - 1)}…` : cut;
};

const mdCell = (s: unknown) => text(s).replace(/\|/g, "\\|").replace(/\n+/g, " ") || "–";

// ---------------------------------------------------------------------------
// OpenAPI
// ---------------------------------------------------------------------------

const REASONS: Record<string, string> = {
  "200": "OK",
  "201": "Created",
  "202": "Accepted",
  "204": "No Content",
  "301": "Moved Permanently",
  "302": "Found",
  "304": "Not Modified",
  "307": "Temporary Redirect",
  "308": "Permanent Redirect",
  "400": "Bad Request",
  "401": "Unauthorized",
  "403": "Forbidden",
  "404": "Not Found",
  "409": "Conflict",
  "410": "Gone",
  "422": "Unprocessable Entity",
  "429": "Too Many Requests",
  "500": "Internal Server Error",
  "502": "Bad Gateway",
  "503": "Service Unavailable",
};

/** "/links/:id?page=1" -> { path: "/links/{id}", params: ["id"] } */
export function toOpenApiPath(raw: string): { path: string; params: string[] } {
  let p = (raw || "/").trim().split(/[?#\s]/)[0] || "/";
  if (!p.startsWith("/")) p = `/${p}`;
  p = p.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, "{$1}");
  const params = Array.from(p.matchAll(/\{([^}]+)\}/g), (m) => m[1]);
  return { path: p, params };
}

function securityFor(auth: string): "bearer" | "apiKey" | null {
  const a = auth.toLowerCase();
  if (!a || /\b(none|public|no auth|not required|anonymous)\b/.test(a)) return null;
  if (/api[\s-]?key/.test(a)) return "apiKey";
  if (/jwt|bearer|token|oauth|session/.test(a)) return "bearer";
  return null;
}

export function buildOpenApi(ctx: ServiceContext): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  let usesBearer = false;
  let usesApiKey = false;

  const add = (path: string, method: string, op: Record<string, unknown>) => {
    paths[path] ??= {};
    if (!paths[path][method]) paths[path][method] = op;
  };

  add("/health", "get", {
    operationId: "health",
    summary: "Liveness check",
    tags: ["ops"],
    responses: {
      "200": {
        description: "Service is up",
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: { status: { type: "string", const: "ok" } },
              required: ["status"],
            },
          },
        },
      },
    },
  });

  for (const ep of ctx.endpoints) {
    const method = (ep.method || "GET").toLowerCase();
    if (!["get", "post", "put", "patch", "delete", "head", "options"].includes(method)) continue;
    const { path, params } = toOpenApiPath(ep.path);
    const req = (ep.request || {}) as Record<string, unknown>;
    const res = (ep.response || {}) as Record<string, unknown>;
    const reqObj = typeof ep.request === "object" && ep.request ? req : {};
    const resObj = typeof ep.response === "object" && ep.response ? res : {};

    const notes = [
      text(ep.description),
      reqObj.query ? `**Query parameters:** ${text(reqObj.query)}` : "",
      reqObj.headers ? `**Headers:** ${text(reqObj.headers)}` : "",
      ep.authentication ? `**Authentication:** ${text(ep.authentication)}` : "",
      ep.authorization ? `**Authorization:** ${text(ep.authorization)}` : "",
      ep.validation ? `**Validation:** ${text(ep.validation)}` : "",
      ep.error_handling ? `**Errors:** ${text(ep.error_handling)}` : "",
    ].filter(Boolean);

    const codes = Array.from(
      new Set(
        text(resObj.status ?? (typeof ep.response === "string" ? ep.response : "")).match(/\b[1-5]\d\d\b/g) || []
      )
    );
    if (!codes.length) codes.push(method === "post" ? "201" : "200");
    const successCode = codes.find((c) => c.startsWith("2") || c.startsWith("3")) || codes[0];
    const responseBody = text(resObj.body ?? (typeof ep.response === "string" ? ep.response : ""));
    const responses = Object.fromEntries(
      codes.map((c) => [
        c,
        c === successCode && responseBody && c !== "204"
          ? {
              description: REASONS[c] || "Response",
              content: { "application/json": { schema: { type: "object", description: responseBody } } },
            }
          : { description: REASONS[c] || "Response" },
      ])
    );

    const requestBody = text(reqObj.body ?? (typeof ep.request === "string" ? ep.request : ""));
    const security = securityFor(text(ep.authentication));
    if (security === "bearer") usesBearer = true;
    if (security === "apiKey") usesApiKey = true;

    add(path, method, {
      operationId: `${method}${path.replace(/\{([^}]+)\}/g, "By-$1").replace(/[^A-Za-z0-9]+(.)?/g, (_, c) => (c ? c.toUpperCase() : ""))}`,
      summary: firstSentence(text(ep.description) || `${ep.method} ${path}`),
      ...(notes.length ? { description: notes.join("\n\n") } : {}),
      tags: [ctx.service.name],
      ...(params.length
        ? { parameters: params.map((name) => ({ name, in: "path", required: true, schema: { type: "string" } })) }
        : {}),
      ...(requestBody && ["post", "put", "patch"].includes(method)
        ? {
            requestBody: {
              required: true,
              content: { "application/json": { schema: { type: "object", description: requestBody } } },
            },
          }
        : {}),
      ...(security === "bearer" ? { security: [{ bearerAuth: [] }] } : {}),
      ...(security === "apiKey" ? { security: [{ apiKeyAuth: [] }] } : {}),
      responses,
    });
  }

  const securitySchemes: Record<string, unknown> = {};
  if (usesBearer) securitySchemes.bearerAuth = { type: "http", scheme: "bearer", bearerFormat: "JWT" };
  if (usesApiKey) securitySchemes.apiKeyAuth = { type: "apiKey", in: "header", name: "X-API-Key" };

  return {
    openapi: "3.1.0",
    info: {
      title: ctx.service.name,
      version: "0.1.0",
      description: [
        ctx.service.description,
        "Generated by Helix from the system design. Request/response schemas are described in prose: " +
          "refine them into concrete schemas as you implement.",
      ]
        .filter(Boolean)
        .join("\n\n"),
    },
    servers: [{ url: "http://localhost:8080", description: "Local development" }],
    paths,
    ...(Object.keys(securitySchemes).length ? { components: { securitySchemes } } : {}),
  };
}

// ---------------------------------------------------------------------------
// Markdown documents
// ---------------------------------------------------------------------------

function mermaid(arch: ArchitectureBlueprint): string {
  const id = (s: string) => `n_${s.replace(/[^A-Za-z0-9_]/g, "_")}`;
  const label = (s: string) => s.replace(/"/g, "'");
  const shape = (s: SystemNode) => {
    const l = `"${label(s.name)}<br/><small>${label(s.technology || s.type)}</small>"`;
    const k = kindOfNode(s);
    if (k === "database" || k === "storage") return `${id(s.id)}[(${l})]`;
    if (k === "queue") return `${id(s.id)}[[${l}]]`;
    if (k === "cache") return `${id(s.id)}{{${l}}}`;
    if (k === "external") return `${id(s.id)}>${l}]`;
    if (APP_KINDS.has(k)) return `${id(s.id)}([${l}])`;
    return `${id(s.id)}[${l}]`;
  };
  const ids = new Set(arch.services.map((s) => s.id));
  const lines = ["flowchart TB", ...arch.services.map((s) => `  ${shape(s)}`)];
  for (const c of arch.connections) {
    if (!ids.has(c.source) || !ids.has(c.target)) continue;
    const arrow = c.type === "sync" ? "-->" : "-.->";
    const tag = c.protocol ? `|${label(c.protocol)}|` : "";
    lines.push(`  ${id(c.source)} ${arrow}${tag} ${id(c.target)}`);
  }
  return lines.join("\n");
}

function capacitySection(sim: ScalabilityMetrics | null | undefined): string[] {
  if (!sim) return [];
  const out = [
    "## Capacity (Helix load simulation)",
    "",
    `- Max sustainable load: **${Math.round(sim.max_rps).toLocaleString("en-US")} RPS** before the first component saturates.`,
  ];
  if (sim.target_rps) {
    out.push(
      `- At ${Math.round(sim.target_rps).toLocaleString("en-US")} RPS: avg ${Math.round(sim.avg_latency_ms)} ms, p95 ${Math.round(sim.p95_latency_ms)} ms, p99 ${Math.round(sim.p99_latency_ms)} ms.`
    );
  }
  if (sim.bottleneck) {
    out.push(`- Bottleneck: **${sim.bottleneck.name}** (${sim.bottleneck.type}). ${sim.bottleneck.suggestion}`);
  }
  if (sim.assumptions?.length) {
    out.push("", "Model assumptions:", ...sim.assumptions.map((a) => `- ${a}`));
  }
  out.push(
    "",
    "These are model estimates from the design, not measurements. Keep the replica counts above as the starting point and load-test the real system.",
    ""
  );
  return out;
}

function architectureDoc(arch: ArchitectureBlueprint, sim?: ScalabilityMetrics | null): string {
  const byId = new Map(arch.services.map((s) => [s.id, s]));
  return [
    `# ${firstSentence(arch.prompt || arch.summary || "System", 80)}`,
    "",
    arch.summary || "",
    "",
    ...(arch.product_description ? ["## Product", "", arch.product_description, ""] : []),
    "## Diagram",
    "",
    "Solid arrows are synchronous calls, dotted arrows asynchronous messaging.",
    "",
    "```mermaid",
    mermaid(arch),
    "```",
    "",
    "## Components",
    "",
    "| Component | Role | Technology | Instances | Role |",
    "|---|---|---|---|---|",
    ...arch.services.map(
      (s) =>
        `| ${mdCell(s.name)} | ${roleLabel(s.type)} | ${mdCell(s.technology)} | ${s.replicas ?? "default"} | ${mdCell(firstSentence(s.description || "", 160))} |`
    ),
    "",
    "## Connections",
    "",
    "| From | To | Style | Protocol |",
    "|---|---|---|---|",
    ...arch.connections.map(
      (c) =>
        `| ${mdCell(byId.get(c.source)?.name || c.source)} | ${mdCell(byId.get(c.target)?.name || c.target)} | ${c.type} | ${mdCell(c.protocol)} |`
    ),
    "",
    "## Patterns and scaling",
    "",
    `- Patterns: ${arch.patterns?.length ? arch.patterns.join(", ") : "–"}`,
    `- Scaling model: ${arch.scaling_model}`,
    "",
    ...capacitySection(sim),
  ].join("\n");
}

function workflowsDoc(arch: ArchitectureBlueprint): string {
  const byId = new Map(arch.services.map((s) => [s.id, s]));
  const wfs = arch.workflow_documentation?.workflows || [];
  if (!wfs.length) return "# Workflows\n\nThe design has no documented workflows yet.\n";
  return [
    "# Workflows",
    "",
    "End-to-end flows through the system. Implement and test each one across services.",
    "",
    ...wfs.flatMap((wf) => [
      `## ${wf.name}`,
      "",
      wf.description || "",
      "",
      ...(wf.steps || []).map(
        (st, i) =>
          `${i + 1}. **${byId.get(st.component)?.name || st.component}**: ${st.action}${st.description ? `. ${st.description.replace(/\s+/g, " ").trim()}` : ""}`
      ),
      "",
    ]),
  ].join("\n");
}

function serviceSpec(ctx: ServiceContext, folder: string, replicas?: number): string {
  const s = ctx.service;
  const lines = [
    `# ${s.name}`,
    "",
    `- Role: ${roleLabel(s.type)}`,
    `- Technology: ${s.technology || "(choose an appropriate stack)"}`,
    `- Instances: ${replicas ?? "default for the scaling model"}`,
    ...(isApp(s) ? [] : [`- API contract: [openapi.json](./openapi.json)`]),
    "",
    "## Responsibility",
    "",
    s.description || "(not documented)",
    "",
  ];
  if (ctx.dependencies.length) {
    lines.push(
      "## Dependencies",
      "",
      "| Depends on | Type | Technology | Style | Env var |",
      "|---|---|---|---|---|",
      ...ctx.dependencies.map(
        (d) =>
          `| ${mdCell(d.name)} | ${d.type} | ${mdCell(d.technology)} | ${d.interaction}${d.protocol ? ` (${d.protocol})` : ""} | \`${d.envVar}\` |`
      ),
      "",
      "Read each address from its env var and fail fast at startup if a required one is missing.",
      ""
    );
  }
  if (ctx.callers.length) {
    lines.push(
      "## Called by",
      "",
      ...ctx.callers.map((c) => `- ${c.name} (${c.type}), ${c.interaction}${c.protocol ? ` over ${c.protocol}` : ""}`),
      ""
    );
  }
  if (ctx.endpoints.length) {
    lines.push(
      "## Endpoints",
      "",
      ...ctx.endpoints.map((e) => `- \`${(e.method || "GET").toUpperCase()} ${e.path}\`: ${firstSentence(text(e.description), 160)}`),
      "",
      "Full request/response, auth, validation and error details are in openapi.json.",
      ""
    );
  }
  if (ctx.workflowSteps.length) {
    lines.push(
      "## Part of these workflows",
      "",
      ...ctx.workflowSteps.map((w) => `- **${w.workflow}**: ${w.action}`),
      ""
    );
  }
  lines.push(
    "## Definition of done",
    "",
    ...(isApp(s)
      ? [
          "- Implements the screens and flows this component takes part in (see ../../docs/workflows.md).",
          "- Talks to backends only through their documented APIs.",
        ]
      : [
          "- Every endpoint in openapi.json is implemented with the documented status codes.",
          "- `GET /health` returns `{\"status\":\"ok\"}`.",
          "- Tests cover each endpoint's success and main error paths.",
          "- Runs from a Dockerfile; config only via env vars (see ../../infra/.env.example).",
        ]),
    "",
    `_Folder: \`${folder}\`_`,
    ""
  );
  return lines.join("\n");
}

/** Services ordered so dependencies between services come first. */
function buildOrder(arch: ArchitectureBlueprint, ids: string[]): string[] {
  const set = new Set(ids);
  const deps = new Map(ids.map((id) => [id, new Set<string>()]));
  for (const c of arch.connections) {
    if (set.has(c.source) && set.has(c.target) && c.source !== c.target) deps.get(c.source)!.add(c.target);
  }
  const out: string[] = [];
  const done = new Set<string>();
  while (out.length < ids.length) {
    const ready = ids.filter((id) => !done.has(id) && Array.from(deps.get(id)!).every((d) => done.has(d)));
    // A cycle: take the rest in design order.
    const batch = ready.length ? ready : ids.filter((id) => !done.has(id));
    for (const id of batch) {
      done.add(id);
      out.push(id);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// The pack
// ---------------------------------------------------------------------------

export function buildSpecPack(
  arch: ArchitectureBlueprint,
  opts: { simulation?: ScalabilityMetrics | null } = {}
): SpecPack {
  const title = firstSentence(arch.prompt?.split(/\s*-\s*Iteration:/i)[0] || arch.summary || "system", 60);
  const name = `${slugify(title, "system")}-spec`;
  const files: Record<string, string> = {};
  const ctxArch = arch as unknown as Parameters<typeof buildServiceContext>[0];

  // Unique folder per component.
  const used = new Set<string>();
  const folderFor = new Map<string, string>();
  for (const s of arch.services) {
    const base = isApp(s) ? "apps" : "services";
    let slug = slugify(s.name);
    for (let i = 2; used.has(`${base}/${slug}`); i++) slug = `${slugify(s.name)}-${i}`;
    used.add(`${base}/${slug}`);
    folderFor.set(s.id, `${base}/${slug}`);
  }

  const buildable = arch.services.filter((s) => kindOfNode(s) === "service" || isApp(s));
  const infra = arch.services.filter((s) => INFRA_KINDS.has(kindOfNode(s)));
  const external = arch.services.filter((s) => kindOfNode(s) === "external");
  const envVars = new Map<string, string>();

  for (const s of buildable) {
    const ctx = buildServiceContext(ctxArch, { id: s.id });
    if (!ctx) continue;
    const folder = folderFor.get(s.id)!;
    for (const d of ctx.dependencies) envVars.set(d.envVar, `${d.name} (${d.technology || d.type})`);
    files[`${folder}/SPEC.md`] = serviceSpec(ctx, folder, s.replicas);
    if (!isApp(s)) {
      files[`${folder}/openapi.json`] = JSON.stringify(buildOpenApi(ctx), null, 2) + "\n";
    }
  }

  const order = buildOrder(
    arch,
    buildable.map((s) => s.id)
  );
  const byId = new Map(arch.services.map((s) => [s.id, s]));
  const nameOf = (id: string) => byId.get(id)?.name || id;

  files["docs/architecture.md"] = architectureDoc(arch, opts.simulation);
  files["docs/workflows.md"] = workflowsDoc(arch);
  files["architecture.json"] = JSON.stringify(arch, null, 2) + "\n";
  files["infra/.env.example"] = [
    "# Addresses of each dependency, read by the services that use it.",
    "# Generated by Helix from the design's connections.",
    "",
    ...Array.from(envVars.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, what]) => `# ${what}\n${k}=`),
    "",
  ].join("\n");

  const agentRules = [
    `# Building: ${title}`,
    "",
    "This repository is specified by a Helix system design. Build it to match the spec: the design",
    "is the source of truth for components, their technology, how they connect and their APIs.",
    "",
    "## Read first",
    "",
    "- `docs/architecture.md`: components, connections, diagram, scaling and capacity targets.",
    "- `docs/workflows.md`: end-to-end flows the system must support.",
    "- `services/*/SPEC.md` + `services/*/openapi.json`: one per backend service.",
    ...(buildable.some(isApp) ? ["- `apps/*/SPEC.md`: one per client application."] : []),
    "- `infra/.env.example`: every dependency address a service reads.",
    "",
    "## Rules",
    "",
    "- Implement each service in its own folder, in the technology its SPEC.md names.",
    "- Treat each `openapi.json` as the contract: same paths, methods and status codes. Turn the prose",
    "  schemas into concrete request/response types as you go, and keep the spec file updated.",
    "- Synchronous connections are direct calls; asynchronous ones go through the named queue/stream.",
    "  Do not add direct calls the design does not have.",
    "- Configuration only through env vars; never hard-code addresses or secrets.",
    "- Every backend service exposes `GET /health` and ships a Dockerfile.",
    "- Do not add or remove components. If the design looks wrong, say so instead of improvising.",
    "",
    "## Infrastructure",
    "",
    ...(infra.length
      ? [
          "Provision these for local development with one `docker-compose.yml` at the repo root:",
          "",
          ...infra.map(
            (s) => `- **${s.name}**: ${s.technology || roleLabel(s.type)} (${roleLabel(s.type)})${s.replicas ? `, ${s.replicas} instances in production` : ""}`
          ),
          "",
          "Ops tooling (observability, CI/CD, DNS...) can be stubbed locally or wired up last.",
        ]
      : ["No infrastructure components in this design."]),
    "",
    ...(external.length
      ? [
          "## Third-party services",
          "",
          "Integrate through their official SDK or API; do not build them. Keys come from env vars,",
          "and tests use a sandbox account or a mock.",
          "",
          ...external.map((s) => `- **${s.name}**: ${s.technology || roleLabel(s.type)}`),
          "",
        ]
      : []),
    "## Suggested build order",
    "",
    "Dependencies first, so each service can be run and tested against real neighbours:",
    "",
    "1. `docker-compose.yml` with the infrastructure above.",
    ...order.map((id, i) => `${i + 2}. ${nameOf(id)} (\`${folderFor.get(id)}\`)`),
    `${order.length + 2}. End-to-end tests for each flow in docs/workflows.md.`,
    "",
    "## Done when",
    "",
    "- `docker compose up` starts the whole system locally.",
    "- Each service passes its own tests and its `GET /health`.",
    "- Each workflow in docs/workflows.md passes an end-to-end test.",
    "",
  ].join("\n");

  files["AGENTS.md"] = agentRules;
  // Claude Code reads CLAUDE.md; import the shared instructions.
  files["CLAUDE.md"] = "@AGENTS.md\n";

  files["prompts/build.md"] = [
    "# Prompt: build the system",
    "",
    "Paste this into Claude Code, Cursor or Copilot chat, opened at the root of this folder:",
    "",
    "```text",
    `Build the system specified in this repository (${title}).`,
    "Read AGENTS.md, then docs/architecture.md and docs/workflows.md.",
    "Work through the build order in AGENTS.md one component at a time: implement it",
    "against its SPEC.md and openapi.json, add tests, and get them passing before moving on.",
    "Start with docker-compose.yml for the infrastructure. Ask me before deviating from the design.",
    "```",
    "",
    "## One service at a time",
    "",
    "```text",
    "Implement services/<folder> exactly as its SPEC.md and openapi.json describe,",
    "following AGENTS.md. Add tests for every endpoint and a Dockerfile.",
    "```",
    "",
  ].join("\n");

  files["README.md"] = [
    `# ${title}: spec pack`,
    "",
    arch.summary || "",
    "",
    "Exported from Helix. It describes the system to build; it contains no implementation code.",
    "Give it to a coding agent (Claude Code, Cursor, Copilot) to build the real thing.",
    "",
    "## Use it",
    "",
    "1. Unzip into an empty folder and open it in your editor or agent.",
    "2. Paste the prompt from `prompts/build.md`.",
    "3. The agent follows `AGENTS.md` (Claude Code also picks it up via `CLAUDE.md`).",
    "",
    "## Contents",
    "",
    "| Path | What |",
    "|---|---|",
    "| `AGENTS.md` | Instructions and build order for coding agents |",
    "| `docs/architecture.md` | Components, connections, diagram, scaling, capacity |",
    "| `docs/workflows.md` | End-to-end flows |",
    ...buildable.map(
      (s) =>
        `| \`${folderFor.get(s.id)}/\` | ${mdCell(s.name)}: SPEC.md${isApp(s) ? "" : " + openapi.json"} |`
    ),
    "| `infra/.env.example` | Dependency addresses each service reads |",
    "| `architecture.json` | The raw Helix design |",
    "",
  ].join("\n");

  return { name, files };
}
