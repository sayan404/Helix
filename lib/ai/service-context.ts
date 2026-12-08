import { kindOf } from "../roles.ts";

/**
 * Builds the slice of an architecture that one service's code generator needs:
 * its endpoints, what it depends on (-> env vars + clients), who calls it,
 * and the workflow steps it takes part in.
 *
 * Pure and dependency-free so it can be unit-tested in isolation.
 */

interface ContextNode {
  id: string;
  name: string;
  type: string;
  technology?: string;
  description?: string;
}

interface ContextEdge {
  source: string;
  target: string;
  type: string;
  protocol?: string;
}

interface ContextEndpoint {
  method: string;
  path: string;
  description?: string;
  request?: unknown;
  response?: unknown;
  authentication?: string;
  authorization?: string;
  validation?: string;
  error_handling?: string;
}

export interface ContextArchitecture {
  services: ContextNode[];
  connections: ContextEdge[];
  summary?: string;
  product_description?: string;
  workflow_documentation?: {
    components?: Array<{
      id: string;
      name?: string;
      description?: string;
      endpoints?: ContextEndpoint[];
    }>;
    workflows?: Array<{
      name: string;
      description?: string;
      steps?: Array<{ component: string; action: string; description?: string }>;
    }>;
  };
}

export interface ServiceDependency {
  id: string;
  name: string;
  type: string;
  technology?: string;
  interaction: string; // sync | async | pub-sub
  protocol?: string;
  /** Suggested env var holding this dependency's address. */
  envVar: string;
}

export interface ServiceContext {
  service: ContextNode;
  systemSummary?: string;
  endpoints: ContextEndpoint[];
  dependencies: ServiceDependency[];
  callers: Array<{ id: string; name: string; type: string; interaction: string; protocol?: string }>;
  workflowSteps: Array<{ workflow: string; action: string; description?: string }>;
}

function envVarFor(dep: ContextNode): string {
  const tech = (dep.technology || "").toLowerCase();
  const full = dep.id.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "");
  // "orders-db" -> ORDERS_DATABASE_URL, not ORDERS_DB_DATABASE_URL.
  const slug =
    full.replace(/_(DATABASE|DB|STORE|CACHE|REDIS|QUEUE|STREAM|BROKER|KAFKA|SERVICE|SVC)$/, "") || full;
  switch (kindOf(dep.type, dep.technology)) {
    case "external":
      return `${slug}_API_KEY`;
    case "storage":
      return `${slug}_BUCKET_URL`;
    case "database":
      return /mongo/.test(tech) ? `${slug}_MONGODB_URI` : `${slug}_DATABASE_URL`;
    case "cache":
      return `${slug}_REDIS_URL`;
    case "queue":
      if (/kafka/.test(tech)) return `${slug}_KAFKA_BROKERS`;
      if (/rabbit|amqp/.test(tech)) return `${slug}_AMQP_URL`;
      return `${slug}_QUEUE_URL`;
    default:
      return `${slug}_URL`;
  }
}

/** Find a service by id first, then by (case-insensitive) name. */
export function findService(
  arch: ContextArchitecture,
  ref: { id?: string; name?: string }
): ContextNode | undefined {
  if (ref.id) {
    const byId = arch.services.find((s) => s.id === ref.id);
    if (byId) return byId;
  }
  if (ref.name) {
    const n = ref.name.trim().toLowerCase();
    return arch.services.find((s) => s.name.trim().toLowerCase() === n);
  }
  return undefined;
}

export function buildServiceContext(
  arch: ContextArchitecture,
  ref: { id?: string; name?: string }
): ServiceContext | null {
  const service = findService(arch, ref);
  if (!service) return null;

  const byId = new Map(arch.services.map((s) => [s.id, s]));

  const dependencies: ServiceDependency[] = [];
  const callers: ServiceContext["callers"] = [];
  const seenDeps = new Set<string>();
  const seenCallers = new Set<string>();

  for (const c of arch.connections || []) {
    if (c.source === service.id && !seenDeps.has(c.target)) {
      const dep = byId.get(c.target);
      if (!dep) continue;
      seenDeps.add(dep.id);
      dependencies.push({
        id: dep.id,
        name: dep.name,
        type: dep.type,
        technology: dep.technology,
        interaction: c.type,
        protocol: c.protocol,
        envVar: envVarFor(dep),
      });
    }
    if (c.target === service.id && !seenCallers.has(c.source)) {
      const caller = byId.get(c.source);
      if (!caller) continue;
      seenCallers.add(caller.id);
      callers.push({
        id: caller.id,
        name: caller.name,
        type: caller.type,
        interaction: c.type,
        protocol: c.protocol,
      });
    }
  }

  const doc = arch.workflow_documentation;
  const component = doc?.components?.find((c) => c.id === service.id);

  const workflowSteps: ServiceContext["workflowSteps"] = [];
  for (const wf of doc?.workflows || []) {
    for (const step of wf.steps || []) {
      if (step.component === service.id) {
        workflowSteps.push({
          workflow: wf.name,
          action: step.action,
          description: step.description,
        });
      }
    }
  }

  return {
    service: {
      ...service,
      // Prefer the richer documentation description when present.
      description:
        component?.description && component.description.length > (service.description || "").length
          ? component.description
          : service.description,
    },
    systemSummary: arch.summary || arch.product_description,
    endpoints: component?.endpoints || [],
    dependencies,
    callers,
    workflowSteps,
  };
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

function fieldText(v: unknown): string {
  if (v == null) return "";
  return typeof v === "string" ? v : JSON.stringify(v);
}

/**
 * Render the context as prompt text, bounded in size so one very detailed
 * service cannot blow up the request.
 */
export function renderServiceContext(ctx: ServiceContext, maxChars = 14000): string {
  const lines: string[] = [];

  if (ctx.systemSummary) {
    lines.push(`System overview: ${truncate(ctx.systemSummary, 800)}`, "");
  }
  if (ctx.service.description) {
    lines.push(`This service's responsibility: ${truncate(ctx.service.description, 1500)}`, "");
  }

  if (ctx.endpoints.length) {
    lines.push("Endpoints this service MUST expose:");
    for (const e of ctx.endpoints.slice(0, 25)) {
      lines.push(`- ${e.method.toUpperCase()} ${e.path}: ${truncate(e.description || "", 400)}`);
      const req = e.request as any;
      if (req) {
        const parts = typeof req === "object"
          ? [["body", req.body], ["query", req.query], ["headers", req.headers]]
          : [["request", req]];
        for (const [k, v] of parts) {
          const t = fieldText(v);
          if (t) lines.push(`    request ${k}: ${truncate(t, 400)}`);
        }
      }
      const res = e.response as any;
      if (res) {
        const t = typeof res === "object"
          ? [fieldText(res.status), fieldText(res.body)].filter(Boolean).join(" | ")
          : fieldText(res);
        if (t) lines.push(`    response: ${truncate(t, 400)}`);
      }
      if (e.authentication) lines.push(`    auth: ${truncate(e.authentication, 150)}`);
      if (e.validation) lines.push(`    validation: ${truncate(e.validation, 300)}`);
    }
    lines.push("");
  }

  if (ctx.dependencies.length) {
    lines.push("Dependencies (create a client/connection for each, configured from the env var):");
    for (const d of ctx.dependencies) {
      lines.push(
        `- ${d.name} [${d.type}${d.technology ? `, ${d.technology}` : ""}] via ${d.interaction}${
          d.protocol ? `/${d.protocol}` : ""
        } -> env ${d.envVar}`
      );
    }
    lines.push("");
  }

  if (ctx.callers.length) {
    lines.push("Called by:");
    for (const c of ctx.callers) {
      lines.push(`- ${c.name} [${c.type}] via ${c.interaction}${c.protocol ? `/${c.protocol}` : ""}`);
    }
    lines.push("");
  }

  if (ctx.workflowSteps.length) {
    lines.push("Workflow steps handled by this service:");
    for (const s of ctx.workflowSteps.slice(0, 20)) {
      lines.push(`- [${s.workflow}] ${s.action}${s.description ? `: ${truncate(s.description, 300)}` : ""}`);
    }
  }

  return truncate(lines.join("\n").trim(), maxChars);
}
