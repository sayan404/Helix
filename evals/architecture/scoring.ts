/**
 * Deterministic checks for generated architectures. Pure: no model calls.
 */

export interface CaseExpectations {
  /** frontend-only: no server-side components; backend-only: no clients. */
  kind?: "frontend-only" | "backend-only";
  must_have_types?: string[];
  forbid_types?: string[];
  /** Each inner list is a group; every group needs at least one match. */
  must_mention_any?: string[][];
  patterns_any?: string[];
  min_services?: number;
  max_services?: number;
}

export interface EvalCase {
  id: string;
  prompt: string;
  expect: CaseExpectations;
}

export interface ScoredArchitecture {
  services: Array<{ id: string; name: string; type: string; technology?: string; description?: string }>;
  connections: Array<{ source: string; target: string; type: string; protocol?: string }>;
  patterns?: string[];
  summary?: string;
  product_description?: string;
}

export interface CheckResult {
  name: string;
  pass: boolean;
  detail?: string;
}

const CLIENT_TYPES = ["frontend", "mobile", "desktop"];
const SERVER_TYPES = ["service", "database", "cache", "queue", "gateway", "load-balancer"];

/** Short terms must match whole words ("go" must not match "mongo"). */
function termRegex(term: string): RegExp {
  const esc = term.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return term.length <= 3 ? new RegExp(`\\b${esc}\\b`) : new RegExp(`\\b${esc}`);
}

export function haystack(arch: ScoredArchitecture): string {
  return [
    ...arch.services.flatMap((s) => [s.name, s.technology, s.description]),
    ...arch.connections.map((c) => c.protocol),
    ...(arch.patterns || []),
    arch.summary,
    arch.product_description,
  ]
    .filter(Boolean)
    .join("\n")
    .toLowerCase();
}

export function scoreArchitecture(arch: ScoredArchitecture, expect: CaseExpectations): CheckResult[] {
  const checks: CheckResult[] = [];
  const types = new Set(arch.services.map((s) => s.type));
  const text = haystack(arch);

  if (expect.kind === "frontend-only") {
    const server = arch.services.filter((s) => SERVER_TYPES.includes(s.type));
    checks.push({
      name: "kind:frontend-only",
      pass: server.length === 0,
      detail: server.length ? `server components: ${server.map((s) => s.id).join(", ")}` : undefined,
    });
  } else if (expect.kind === "backend-only") {
    const clients = arch.services.filter((s) => CLIENT_TYPES.includes(s.type));
    checks.push({
      name: "kind:backend-only",
      pass: clients.length === 0,
      detail: clients.length ? `client components: ${clients.map((s) => s.id).join(", ")}` : undefined,
    });
  }

  for (const t of expect.must_have_types || []) {
    checks.push({ name: `has:${t}`, pass: types.has(t) });
  }
  for (const t of expect.forbid_types || []) {
    checks.push({ name: `no:${t}`, pass: !types.has(t) });
  }
  for (const group of expect.must_mention_any || []) {
    const hit = group.find((term) => termRegex(term).test(text));
    checks.push({
      name: `mentions:${group.join("|")}`,
      pass: Boolean(hit),
      detail: hit ? `matched "${hit}"` : undefined,
    });
  }
  if (expect.patterns_any?.length) {
    const pats = (arch.patterns || []).map((p) => p.toLowerCase());
    const hit = expect.patterns_any.find((p) => pats.some((x) => x.includes(p.toLowerCase())));
    checks.push({
      name: `pattern:${expect.patterns_any.join("|")}`,
      pass: Boolean(hit),
      detail: `patterns: ${pats.join(", ") || "(none)"}`,
    });
  }
  if (typeof expect.min_services === "number") {
    checks.push({
      name: `services>=${expect.min_services}`,
      pass: arch.services.length >= expect.min_services,
      detail: `${arch.services.length} services`,
    });
  }
  if (typeof expect.max_services === "number") {
    checks.push({
      name: `services<=${expect.max_services}`,
      pass: arch.services.length <= expect.max_services,
      detail: `${arch.services.length} services`,
    });
  }

  return checks;
}

export const JUDGE_DIMENSIONS = [
  "requirements_coverage",
  "fit_and_simplicity",
  "technology_choices",
  "reliability",
  "documentation_quality",
] as const;

export type JudgeScores = Record<(typeof JUDGE_DIMENSIONS)[number], number>;

export const JUDGE_JSON_SCHEMA = {
  type: "object",
  properties: {
    ...Object.fromEntries(
      JUDGE_DIMENSIONS.map((d) => [d, { type: "integer", minimum: 1, maximum: 5 }])
    ),
    biggest_issue: { type: "string" },
  },
  required: [...JUDGE_DIMENSIONS, "biggest_issue"],
};

export function buildJudgePrompt(prompt: string, arch: ScoredArchitecture): string {
  return `You are a strict principal engineer grading a system design produced for this request:

"${prompt}"

Design (JSON):
${JSON.stringify(
  {
    services: arch.services,
    connections: arch.connections,
    patterns: arch.patterns,
    summary: arch.summary,
  },
  null,
  1
)}

Score each dimension from 1 (poor) to 5 (excellent). Be critical; 5 means you would ship it as-is.
- requirements_coverage: every stated requirement (scale, features, constraints) is addressed by a component or connection.
- fit_and_simplicity: complexity matches the problem; no needless services, no missing essentials.
- technology_choices: mainstream, consistent, well-justified technologies; explicitly requested technologies are honored.
- reliability: no obvious single points of failure on critical paths; sensible async boundaries, caching and data ownership.
- documentation_quality: component descriptions are specific enough for an engineer to implement.
Also give the single biggest issue in one sentence.`;
}

export function judgeAverage(s: Partial<JudgeScores> | undefined): number | null {
  if (!s) return null;
  const vals = JUDGE_DIMENSIONS.map((d) => s[d]).filter((v): v is number => typeof v === "number");
  return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
}

export function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}
