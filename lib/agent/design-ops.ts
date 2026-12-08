import { z } from "zod";
import type { ArchitectureBlueprint, SystemNode } from "../types";
import {
  CONNECTION_TYPES,
  MAX_REPLICAS,
  ROLE_PROMPT_HINT,
  validateArchitectureGraph,
} from "../ai/architecture-schema.ts";
import { kindOf, normalizeRole, type Kind } from "../roles.ts";

/**
 * Typed, validated edits an agent may apply to a design. Pure: no I/O.
 * A batch is all-or-nothing: if the result has graph errors, nothing changes.
 */

export { MAX_REPLICAS };

const id = z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9-]*$/, "ids are lowercase-hyphenated");

export const DesignOpSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("set_replicas"),
    id: z.string().min(1),
    replicas: z.number().int().min(1).max(MAX_REPLICAS),
  }),
  z.object({
    op: z.literal("add_component"),
    id,
    name: z.string().min(1).max(80),
    type: z.string().min(1).max(60).transform((r) => normalizeRole(r) || "service"),
    technology: z.string().min(1).max(60),
    description: z.string().max(500).optional(),
    replicas: z.number().int().min(1).max(MAX_REPLICAS).optional(),
  }),
  z.object({ op: z.literal("remove_component"), id: z.string().min(1) }),
  z.object({
    op: z.literal("add_connection"),
    source: z.string().min(1),
    target: z.string().min(1),
    type: z.enum(CONNECTION_TYPES),
    protocol: z.string().max(40).optional(),
  }),
  z.object({
    op: z.literal("remove_connection"),
    source: z.string().min(1),
    target: z.string().min(1),
  }),
  z.object({
    op: z.literal("change_technology"),
    id: z.string().min(1),
    technology: z.string().min(1).max(60),
  }),
]);

export type DesignOp = z.infer<typeof DesignOpSchema>;

/** JSON schema for the same operations, for model tool declarations. */
export const DESIGN_OP_JSON_SCHEMA = {
  type: "object",
  properties: {
    op: {
      type: "string",
      enum: [
        "set_replicas",
        "add_component",
        "remove_component",
        "add_connection",
        "remove_connection",
        "change_technology",
      ],
    },
    id: { type: "string", description: "Component id (set_replicas, add/remove_component, change_technology)" },
    replicas: { type: "integer", minimum: 1, maximum: MAX_REPLICAS },
    name: { type: "string", description: "add_component: display name" },
    type: { type: "string", description: `add_component: ${ROLE_PROMPT_HINT}` },
    technology: { type: "string", description: "add_component / change_technology" },
    description: { type: "string", description: "add_component: what it does" },
    source: { type: "string", description: "add/remove_connection: caller id" },
    target: { type: "string", description: "add/remove_connection: callee id" },
    connection_type: { type: "string", enum: [...CONNECTION_TYPES], description: "add_connection: sync | async | pub-sub" },
    protocol: { type: "string", description: "add_connection: e.g. HTTP, gRPC, TCP, AMQP, Kafka" },
  },
  required: ["op"],
};

/** Model tool args use `connection_type` to avoid clashing with component `type`. */
export function normalizeOp(raw: unknown): unknown {
  if (raw && typeof raw === "object" && (raw as any).op === "add_connection") {
    const r = raw as any;
    const { connection_type, ...rest } = r;
    return { ...rest, type: connection_type ?? r.type };
  }
  return raw;
}

export interface ApplyResult {
  ok: boolean;
  architecture: ArchitectureBlueprint;
  errors: string[];
  /** Human-readable description of each applied op. */
  applied: string[];
}

function describe(op: DesignOp, arch: ArchitectureBlueprint): string {
  const name = (i: string) => arch.services.find((s) => s.id === i)?.name || i;
  switch (op.op) {
    case "set_replicas":
      return `Scaled ${name(op.id)} to ${op.replicas} replica${op.replicas === 1 ? "" : "s"}`;
    case "add_component":
      return `Added ${op.name} (${op.technology} ${op.type})`;
    case "remove_component":
      return `Removed ${name(op.id)}`;
    case "add_connection":
      return `Connected ${name(op.source)} → ${name(op.target)} (${op.type}${op.protocol ? `, ${op.protocol}` : ""})`;
    case "remove_connection":
      return `Disconnected ${name(op.source)} → ${name(op.target)}`;
    case "change_technology":
      return `Switched ${name(op.id)} to ${op.technology}`;
  }
}

export function applyDesignOps(
  arch: ArchitectureBlueprint,
  rawOps: unknown[]
): ApplyResult {
  const errors: string[] = [];
  const applied: string[] = [];
  let services: SystemNode[] = arch.services.map((s) => ({ ...s }));
  let connections = arch.connections.map((c) => ({ ...c }));

  rawOps.forEach((raw, i) => {
    const parsed = DesignOpSchema.safeParse(normalizeOp(raw));
    if (!parsed.success) {
      errors.push(
        `change ${i + 1}: ${parsed.error.issues.map((x) => `${x.path.join(".") || "op"} ${x.message}`).join("; ")}`
      );
      return;
    }
    const op = parsed.data;
    const has = (x: string) => services.some((s) => s.id === x);
    const current = { ...arch, services, connections };

    switch (op.op) {
      case "set_replicas":
      case "change_technology": {
        const s = services.find((x) => x.id === op.id);
        if (!s) return void errors.push(`change ${i + 1}: unknown component "${op.id}"`);
        if (op.op === "set_replicas") {
          if (["frontend", "mobile", "desktop", "external"].includes(kindOf(s.type, s.technology))) {
            return void errors.push(`change ${i + 1}: "${op.id}" is a client or third-party API and has no replicas`);
          }
          s.replicas = op.replicas;
        } else {
          s.technology = op.technology;
        }
        break;
      }
      case "add_component":
        if (has(op.id)) return void errors.push(`change ${i + 1}: component "${op.id}" already exists`);
        services.push({
          id: op.id,
          name: op.name,
          type: op.type,
          technology: op.technology,
          description: op.description,
          ...(op.replicas ? { replicas: op.replicas } : {}),
        });
        break;
      case "remove_component": {
        if (!has(op.id)) return void errors.push(`change ${i + 1}: unknown component "${op.id}"`);
        const target = services.find((s) => s.id === op.id)!;
        if (["frontend", "mobile", "desktop", "database", "storage"].includes(kindOf(target.type, target.technology))) {
          // Removing clients or stores drops product functionality.
          return void errors.push(
            `change ${i + 1}: refusing to remove ${target.type} "${op.id}"; scale or front it instead`
          );
        }
        services = services.filter((s) => s.id !== op.id);
        connections = connections.filter((c) => c.source !== op.id && c.target !== op.id);
        break;
      }
      case "add_connection":
        if (!has(op.source)) return void errors.push(`change ${i + 1}: unknown source "${op.source}"`);
        if (!has(op.target)) return void errors.push(`change ${i + 1}: unknown target "${op.target}"`);
        if (connections.some((c) => c.source === op.source && c.target === op.target)) {
          return void errors.push(`change ${i + 1}: ${op.source} → ${op.target} already exists`);
        }
        connections.push({ source: op.source, target: op.target, type: op.type, protocol: op.protocol });
        break;
      case "remove_connection": {
        const before = connections.length;
        connections = connections.filter((c) => !(c.source === op.source && c.target === op.target));
        if (connections.length === before) {
          return void errors.push(`change ${i + 1}: no connection ${op.source} → ${op.target}`);
        }
        break;
      }
    }
    applied.push(describe(op, current));
  });

  const next: ArchitectureBlueprint = { ...arch, services, connections };
  if (!errors.length) {
    const report = validateArchitectureGraph({
      services: services.map((s) => ({ ...s, type: s.type })),
      connections,
      patterns: arch.patterns || [],
      scaling_model: arch.scaling_model,
      summary: arch.summary || "",
    } as any);
    errors.push(...report.errors);
  }

  if (errors.length) return { ok: false, architecture: arch, errors, applied: [] };
  return { ok: true, architecture: withDocs(arch, next), errors: [], applied };
}

const ROLE: Partial<Record<Kind, string>> = {
  service: "Handles part of the application's request processing.",
  database: "Stores data for the components that connect to it.",
  cache: "Keeps hot data in memory so repeated reads skip the slower store behind it.",
  queue: "Buffers work asynchronously so producers are not blocked by slow consumers.",
  gateway: "Single entry point that routes, authenticates and rate-limits API traffic.",
  cdn: "Serves static and cacheable content from edge locations close to users.",
  "load-balancer": "Spreads incoming traffic across the instances behind it.",
};

/** Plain-language doc for a component the agent added, from its place in the graph. */
function describeAdded(s: SystemNode, arch: ArchitectureBlueprint): string {
  const name = (i: string) => arch.services.find((x) => x.id === i)?.name || i;
  const from = arch.connections.filter((c) => c.target === s.id).map((c) => name(c.source));
  const to = arch.connections.filter((c) => c.source === s.id).map((c) => name(c.target));
  return [
    s.description || `${s.name} (${s.technology || s.type}). ${ROLE[kindOf(s.type, s.technology)] || ""}`.trim(),
    from.length ? `Receives traffic from ${from.join(", ")}.` : "",
    to.length ? `Calls ${to.join(", ")}.` : "",
    "Added by the performance optimizer.",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * Keep workflow_documentation in step with the graph: document components the
 * agent added (the code generator and exports read these docs), and drop docs
 * and workflow steps for components it removed.
 */
function withDocs(before: ArchitectureBlueprint, next: ArchitectureBlueprint): ArchitectureBlueprint {
  const ids = new Set(next.services.map((s) => s.id));
  const oldIds = new Set(before.services.map((s) => s.id));
  const added = next.services.filter((s) => !oldIds.has(s.id));
  const removed = before.services.some((s) => !ids.has(s.id));
  if (!added.length && !removed) return next;

  const services = next.services.map((s) =>
    oldIds.has(s.id) || s.description ? s : { ...s, description: describeAdded(s, next) }
  );
  const doc = next.workflow_documentation;
  // Nothing to prune and nothing to add: don't invent an empty doc (a save
  // would then overwrite the docs stored for this design).
  if (!doc && !added.length) return next;
  const documented = new Set((doc?.components || []).map((c) => c.id));
  return {
    ...next,
    services,
    workflow_documentation: {
      components: [
        ...(doc?.components || []).filter((c) => ids.has(c.id)),
        ...added
          .filter((s) => !documented.has(s.id))
          .map((s) => ({ id: s.id, name: s.name, description: describeAdded(s, next), endpoints: [] })),
      ],
      workflows: (doc?.workflows || []).map((wf) => ({
        ...wf,
        steps: wf.steps.filter((st) => ids.has(st.component)),
      })),
    },
  };
}
