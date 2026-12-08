import { z } from "zod";
import { kindOf, normalizeRole, SUGGESTED_ROLES } from "../roles.ts";

/**
 * Single source of truth for what the model must return when generating an
 * architecture, plus graph-level checks that a JSON schema cannot express
 * (dangling edges, duplicate ids, ...).
 *
 * Kept free of Next.js / SDK imports so it can be unit-tested in isolation.
 */

/** The core roles; components may use any other role too (see lib/roles). */
export const SERVICE_TYPES = [
  "service",
  "database",
  "cache",
  "queue",
  "gateway",
  "cdn",
  "load-balancer",
  "frontend",
  "mobile",
  "desktop",
] as const;

export const CONNECTION_TYPES = ["sync", "async", "pub-sub"] as const;

/** Upper bound for a component's explicit instance count. */
export const MAX_REPLICAS = 50;

/** Uploaded logos are small data: URLs (a 96px PNG is ~5-15 KB). */
export const MAX_LOGO_CHARS = 60_000;

export const ROLE_PROMPT_HINT =
  `a short kebab-case role, any that fits (e.g. ${SUGGESTED_ROLES.join(", ")})`;

export const SCALING_MODELS = ["horizontal", "vertical", "hybrid"] as const;

// Endpoint request/response blocks are free-form descriptive text for the
// downstream coding agent; accept strings or objects.
const looseField = z.union([z.string(), z.record(z.any())]).optional();

const ServiceSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  // Any role; normalized to kebab-case ("Vector DB" -> "vector-db").
  type: z
    .string()
    .max(60)
    .transform((r) => normalizeRole(r) || "service")
    .catch("service"),
  technology: z.string().optional(),
  description: z.string().optional(),
  // Explicit instance count (e.g. set by the optimizer). Must survive
  // validation, or every chat iteration silently resets scaling. An
  // out-of-range value is dropped instead of failing the whole design.
  replicas: z.number().int().min(1).max(MAX_REPLICAS).optional().catch(undefined),
  logo: z.string().max(MAX_LOGO_CHARS).optional().catch(undefined),
});

const ConnectionSchema = z.object({
  source: z.string().min(1),
  target: z.string().min(1),
  type: z.enum(CONNECTION_TYPES),
  protocol: z.string().optional(),
});

const EndpointSchema = z
  .object({
    method: z.string(),
    path: z.string(),
    description: z.string().default(""),
    request: looseField,
    response: looseField,
    authentication: z.string().optional(),
    authorization: z.string().optional(),
    validation: z.string().optional(),
    error_handling: z.string().optional(),
  })
  .passthrough();

const WorkflowDocumentationSchema = z.object({
  components: z
    .array(
      z
        .object({
          id: z.string(),
          name: z.string(),
          description: z.string().default(""),
          endpoints: z.array(EndpointSchema).optional(),
        })
        .passthrough()
    )
    .default([]),
  workflows: z
    .array(
      z
        .object({
          name: z.string(),
          description: z.string().default(""),
          steps: z
            .array(
              z.object({
                component: z.string(),
                action: z.string(),
                description: z.string().default(""),
              })
            )
            .default([]),
        })
        .passthrough()
    )
    .default([]),
});

export const ArchitectureOutputSchema = z.object({
  services: z.array(ServiceSchema).min(1, "services must not be empty"),
  connections: z.array(ConnectionSchema).default([]),
  patterns: z.array(z.string()).default([]),
  scaling_model: z.enum(SCALING_MODELS).catch("horizontal"),
  summary: z.string().default(""),
  product_description: z.string().optional(),
  workflow_documentation: WorkflowDocumentationSchema.optional(),
});

export type ArchitectureOutput = z.infer<typeof ArchitectureOutputSchema>;

export const PromptAnalysisSchema = z.object({
  component_type: z
    .enum(["frontend-only", "backend-only", "both"])
    .catch("both"),
  rationale: z.string().default(""),
  enhanced_description: z.string().default(""),
  architecture_pattern: z.string().default("microservices"),
  pattern_rationale: z.string().default(""),
  frontend_requirements: z.array(z.string()).default([]),
  backend_requirements: z.array(z.string()).default([]),
  communication_patterns: z.array(z.string()).default([]),
  scalability_approach: z.string().default(""),
  sustainability_considerations: z.string().default(""),
  vendor_lock_in_mitigation: z.string().default(""),
});

export type PromptAnalysis = z.infer<typeof PromptAnalysisSchema>;

// ---------------------------------------------------------------------------
// JSON Schemas handed to Gemini (responseJsonSchema) so decoding is
// constrained at the source. Zod remains the authority on the server side.
// ---------------------------------------------------------------------------

const str = { type: "string" };

export const PROMPT_ANALYSIS_JSON_SCHEMA = {
  type: "object",
  properties: {
    component_type: {
      type: "string",
      enum: ["frontend-only", "backend-only", "both"],
    },
    rationale: str,
    enhanced_description: str,
    architecture_pattern: str,
    pattern_rationale: str,
    frontend_requirements: { type: "array", items: str },
    backend_requirements: { type: "array", items: str },
    communication_patterns: { type: "array", items: str },
    scalability_approach: str,
    sustainability_considerations: str,
    vendor_lock_in_mitigation: str,
  },
  required: ["component_type", "enhanced_description", "architecture_pattern"],
};

export const ARCHITECTURE_JSON_SCHEMA = {
  type: "object",
  properties: {
    services: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        properties: {
          id: str,
          name: str,
          type: { type: "string", description: `Component role: ${ROLE_PROMPT_HINT}` },
          technology: str,
          description: str,
          replicas: {
            type: "integer",
            minimum: 1,
            maximum: MAX_REPLICAS,
            description: "Optional explicit instance count; keep the existing value when iterating",
          },
        },
        required: ["id", "name", "type", "technology", "description"],
      },
    },
    connections: {
      type: "array",
      items: {
        type: "object",
        properties: {
          source: str,
          target: str,
          type: { type: "string", enum: [...CONNECTION_TYPES] },
          protocol: str,
        },
        required: ["source", "target", "type", "protocol"],
      },
    },
    patterns: { type: "array", items: str },
    scaling_model: { type: "string", enum: [...SCALING_MODELS] },
    summary: str,
    product_description: str,
    workflow_documentation: {
      type: "object",
      properties: {
        components: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: str,
              name: str,
              description: str,
              endpoints: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    method: str,
                    path: str,
                    description: str,
                    request: {
                      type: "object",
                      properties: { body: str, query: str, headers: str },
                    },
                    response: {
                      type: "object",
                      properties: { status: str, body: str },
                    },
                    authentication: str,
                    authorization: str,
                    validation: str,
                    error_handling: str,
                  },
                  required: ["method", "path", "description"],
                },
              },
            },
            required: ["id", "name", "description"],
          },
        },
        workflows: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: str,
              description: str,
              steps: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    component: str,
                    action: str,
                    description: str,
                  },
                  required: ["component", "action", "description"],
                },
              },
            },
            required: ["name", "description", "steps"],
          },
        },
      },
      required: ["components", "workflows"],
    },
  },
  required: [
    "services",
    "connections",
    "patterns",
    "scaling_model",
    "summary",
    "product_description",
    "workflow_documentation",
  ],
};

export const CODE_FILES_JSON_SCHEMA = {
  type: "object",
  properties: {
    files: {
      type: "array",
      items: {
        type: "object",
        properties: { path: str, content: str },
        required: ["path", "content"],
      },
    },
  },
  required: ["files"],
};

export const CodeFilesSchema = z.object({
  files: z
    .array(z.object({ path: z.string().min(1), content: z.string() }))
    .min(1, "files must not be empty"),
});

// ---------------------------------------------------------------------------
// Parsing & graph validation
// ---------------------------------------------------------------------------

/** Parse model text as JSON, tolerating a stray ```json fence. */
export function parseModelJson(text: string | undefined): unknown {
  let t = (text || "").trim();
  const fenced = t.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) t = fenced[1];
  return JSON.parse(t);
}

export interface GraphReport {
  /** Must be fixed: the diagram is broken or misleading. */
  errors: string[];
  /** Design smells worth surfacing but not worth a regeneration. */
  warnings: string[];
}

export function validateArchitectureGraph(arch: ArchitectureOutput): GraphReport {
  const errors: string[] = [];
  const warnings: string[] = [];

  const ids = new Set<string>();
  const typeById = new Map<string, string>();
  for (const s of arch.services) {
    if (ids.has(s.id)) errors.push(`Duplicate service id "${s.id}".`);
    ids.add(s.id);
    typeById.set(s.id, s.type);
  }

  const seenEdges = new Set<string>();
  const degree = new Map<string, number>();
  for (const c of arch.connections) {
    const label = `${c.source} -> ${c.target}`;
    if (!ids.has(c.source)) {
      errors.push(`Connection ${label} references unknown source "${c.source}".`);
    }
    if (!ids.has(c.target)) {
      errors.push(`Connection ${label} references unknown target "${c.target}".`);
    }
    if (c.source === c.target) {
      errors.push(`Connection ${label} connects a component to itself.`);
    }
    const key = `${c.source}|${c.target}|${c.type}`;
    if (seenEdges.has(key)) warnings.push(`Duplicate connection ${label}.`);
    seenEdges.add(key);
    degree.set(c.source, (degree.get(c.source) || 0) + 1);
    degree.set(c.target, (degree.get(c.target) || 0) + 1);

    const st = kindOf(typeById.get(c.source));
    const tt = kindOf(typeById.get(c.target));
    if ((st === "frontend" || st === "mobile" || st === "desktop") && tt === "database") {
      warnings.push(
        `Client "${c.source}" talks directly to database "${c.target}"; route it through a backend service.`
      );
    }
  }

  if (arch.services.length > 1) {
    for (const s of arch.services) {
      if (!degree.get(s.id)) {
        warnings.push(`Component "${s.id}" has no connections.`);
      }
    }
  }

  const doc = arch.workflow_documentation;
  if (doc) {
    for (const comp of doc.components) {
      if (!ids.has(comp.id)) {
        warnings.push(
          `Documentation describes unknown component "${comp.id}".`
        );
      }
    }
    for (const wf of doc.workflows) {
      for (const step of wf.steps) {
        if (!ids.has(step.component)) {
          warnings.push(
            `Workflow "${wf.name}" has a step on unknown component "${step.component}".`
          );
        }
      }
    }
  }

  return { errors, warnings: Array.from(new Set(warnings)) };
}

export type ArchitectureCheck =
  | { ok: true; data: ArchitectureOutput; report: GraphReport }
  | {
      ok: false;
      /** Present when JSON + schema were fine but the graph is broken. */
      data?: ArchitectureOutput;
      problems: string[];
      report?: GraphReport;
    };

/** Parse + schema-validate + graph-validate a raw model response. */
export function checkArchitectureText(text: string | undefined): ArchitectureCheck {
  let raw: unknown;
  try {
    raw = parseModelJson(text);
  } catch (e) {
    return {
      ok: false,
      problems: [
        `Response is not valid JSON (${e instanceof Error ? e.message : "parse error"}).`,
      ],
    };
  }

  const parsed = ArchitectureOutputSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      problems: parsed.error.issues
        .slice(0, 20)
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`),
    };
  }

  const report = validateArchitectureGraph(parsed.data);
  if (report.errors.length > 0) {
    return { ok: false, data: parsed.data, problems: report.errors, report };
  }
  return { ok: true, data: parsed.data, report };
}

/**
 * Last-resort cleanup when the model could not repair its own graph:
 * drop duplicate services and any connection that is dangling, a self-loop,
 * or a duplicate. Never invents components.
 */
export function sanitizeArchitecture(arch: ArchitectureOutput): ArchitectureOutput {
  const seen = new Set<string>();
  const services = arch.services.filter((s) => {
    if (seen.has(s.id)) return false;
    seen.add(s.id);
    return true;
  });

  const edgeKeys = new Set<string>();
  const connections = arch.connections.filter((c) => {
    if (!seen.has(c.source) || !seen.has(c.target)) return false;
    if (c.source === c.target) return false;
    const key = `${c.source}|${c.target}|${c.type}`;
    if (edgeKeys.has(key)) return false;
    edgeKeys.add(key);
    return true;
  });

  return { ...arch, services, connections };
}

type CarriedService = { id: string; replicas?: number; logo?: string };

/**
 * When iterating on a design, keep what the model left out: replica counts
 * and logos. Models routinely drop optional fields they were not asked about
 * (and never see logos, see withoutLogos), which would silently undo scaling
 * chosen by the optimizer or the user. A value the model did output
 * (including a deliberate replica change) always wins.
 */
export function carryOverReplicas<T extends { services: CarriedService[] }>(
  next: T,
  previous?: { services?: CarriedService[] }
): T {
  const prev = previous?.services || [];
  if (!prev.some((s) => s.replicas || s.logo)) return next;
  const before = new Map(prev.map((s) => [s.id, s]));
  return {
    ...next,
    services: next.services.map((s) => {
      const p = before.get(s.id);
      if (!p) return s;
      const out = { ...s };
      if (out.replicas == null && p.replicas) out.replicas = p.replicas;
      if (!out.logo && p.logo) out.logo = p.logo;
      return out;
    }),
  };
}

/** The design as models see it: logos are presentation and would only cost tokens. */
export function withoutLogos<T extends { services: CarriedService[] }>(arch: T): T {
  if (!arch.services.some((s) => s.logo)) return arch;
  return { ...arch, services: arch.services.map(({ logo: _logo, ...s }) => s) };
}
