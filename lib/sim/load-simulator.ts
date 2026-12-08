import type {
  ArchitectureBlueprint,
  ScalabilityMetrics,
  SimulatedNode,
} from "../types";
import { CLIENT_KINDS, kindOf, type Kind } from "../roles.ts";

/**
 * Graph-based load model.
 *
 * Traffic enters at client nodes (frontend/mobile/desktop), or at the roots of
 * the graph when there are none, and flows along connections. Every component
 * is modelled as a pool of M/M/1 servers:
 *
 *   load        λ   = calls-per-request × entry RPS
 *   utilization ρ   = λ / (capacity per instance × instances)
 *   time in node W  = service time / (1 − ρ)
 *
 * Only sync edges count toward request latency; async/pub-sub edges still
 * carry load to their consumers. A service that calls both a cache and a
 * database is assumed to use cache-aside, so the database only sees misses.
 *
 * Numbers are order-of-magnitude estimates meant to compare designs and find
 * the first component to saturate, not to replace a real load test.
 */


interface Profile {
  /** Mean service time in ms at zero load. */
  serviceMs: number;
  /** Sustainable requests/sec per instance. */
  capacity: number;
  instances: number;
  label: string;
}

const CACHE_HIT_RATIO = 0.8;
const CDN_OFFLOAD_RATIO = 0.5;
const INTERNET_HOP_MS = 30;
const INTERNAL_HOP_MS = 1;
const TIMEOUT_MS = 5000;
const SATURATION_RHO = 0.98;

function replicasFor(scaling: ArchitectureBlueprint["scaling_model"]): number {
  return scaling === "horizontal" ? 3 : scaling === "hybrid" ? 2 : 1;
}

export function profileFor(
  type: string,
  technology: string | undefined,
  scaling: ArchitectureBlueprint["scaling_model"]
): Profile {
  const t = (technology || "").toLowerCase();
  const replicas = replicasFor(scaling);
  // A vertically scaled deployment runs fewer, bigger boxes.
  const vertBoost = scaling === "vertical" ? 2 : 1;

  // Roles are free-form; the capacity model follows how the component behaves.
  switch (kindOf(type, technology)) {
    case "cdn":
      return { serviceMs: 8, capacity: 100_000, instances: 1, label: "CDN edge" };
    case "load-balancer":
      return { serviceMs: 1, capacity: 50_000, instances: 2, label: "L7 load balancer" };
    case "gateway":
      return { serviceMs: 3, capacity: 10_000 * vertBoost, instances: Math.max(2, replicas), label: "API gateway" };
    case "cache":
      return { serviceMs: 0.5, capacity: 50_000, instances: 1, label: "in-memory cache" };
    case "queue":
      if (/kafka|kinesis|pulsar/.test(t))
        return { serviceMs: 3, capacity: 50_000, instances: 3, label: "partitioned log (3 brokers)" };
      if (/rabbit|amqp/.test(t))
        return { serviceMs: 2, capacity: 20_000, instances: 1, label: "message broker" };
      if (/sqs|pub\/?sub|service bus/.test(t))
        return { serviceMs: 15, capacity: 3_000, instances: 1, label: "managed queue" };
      return { serviceMs: 2, capacity: 10_000, instances: 1, label: "message queue" };
    case "database":
      if (/cassandra|scylla|dynamo|cockroach|spanner/.test(t))
        return { serviceMs: 5, capacity: 10_000, instances: 3, label: "distributed DB (3 nodes)" };
      if (/mongo/.test(t))
        return { serviceMs: 4, capacity: 5_000 * vertBoost, instances: 1, label: "document DB primary" };
      if (/elastic|opensearch/.test(t))
        return { serviceMs: 15, capacity: 2_000, instances: 3, label: "search cluster (3 nodes)" };
      return { serviceMs: 4, capacity: 4_000 * vertBoost, instances: 1, label: "relational DB primary" };
    case "storage":
      return { serviceMs: 20, capacity: 20_000, instances: 1, label: "object storage" };
    case "external":
      return { serviceMs: 120, capacity: 10_000, instances: 1, label: "third-party API (assumed rate limit)" };
    case "service":
    default: {
      let serviceMs = 15;
      let capacity = 1_000;
      let label = "app instance";
      if (/\bgo\b|golang|rust|gin|fiber/.test(t)) { serviceMs = 8; capacity = 3_000; label = "Go/Rust instance"; }
      else if (/java|spring|kotlin|\.net|c#|dotnet/.test(t)) { serviceMs = 10; capacity = 2_000; label = "JVM/.NET instance"; }
      else if (/node|express|nest|typescript|javascript|bun|deno/.test(t)) { serviceMs = 12; capacity = 1_200; label = "Node.js instance"; }
      else if (/python|django|flask|fastapi/.test(t)) { serviceMs = 20; capacity = 500; label = "Python instance"; }
      else if (/ruby|rails|php|laravel/.test(t)) { serviceMs = 25; capacity = 400; label = "Ruby/PHP instance"; }
      return { serviceMs, capacity: capacity * vertBoost, instances: replicas, label };
    }
  }
}

interface Edge {
  to: string;
  sync: boolean;
  /** Fraction of the parent's calls that reach `to` (cache-aside, CDN). */
  weight: number;
  hopMs: number;
}

interface Model {
  ids: string[];
  byId: Map<string, ArchitectureBlueprint["services"][number]>;
  kinds: Map<string, Kind>;
  profiles: Map<string, Profile>;
  /** Acyclic adjacency (back edges removed). */
  out: Map<string, Edge[]>;
  /** Topological order of reachable nodes. */
  order: string[];
  /** Entry nodes and their share of incoming traffic. */
  entries: Map<string, number>;
  /** Calls each node receives per incoming request. */
  k: Map<string, number>;
  /** Nodes a user request waits on (reachable from entries via sync edges). */
  onPath: Set<string>;
}

function buildModel(arch: ArchitectureBlueprint): Model {
  const services = arch.services || [];
  const byId = new Map(services.map((s) => [s.id, s]));
  const ids = services.map((s) => s.id);
  const kinds = new Map<string, Kind>(services.map((s) => [s.id, kindOf(s.type, s.technology)]));
  const kindOfId = (id: string) => kinds.get(id) || "service";
  const profiles = new Map(
    services.map((s) => {
      const p = profileFor(s.type, s.technology, arch.scaling_model);
      // An explicit replica count (e.g. set by the optimizer) overrides defaults.
      const r = Number(s.replicas);
      return [s.id, Number.isInteger(r) && r >= 1 ? { ...p, instances: r } : p];
    })
  );

  // Raw adjacency, deduplicated, dangling and self edges dropped.
  const raw = new Map<string, Array<{ to: string; sync: boolean }>>();
  const indeg = new Map<string, number>(ids.map((id) => [id, 0]));
  const seen = new Set<string>();
  for (const c of arch.connections || []) {
    if (!byId.has(c.source) || !byId.has(c.target) || c.source === c.target) continue;
    const key = `${c.source}|${c.target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!raw.has(c.source)) raw.set(c.source, []);
    raw.get(c.source)!.push({ to: c.target, sync: c.type === "sync" });
    indeg.set(c.target, (indeg.get(c.target) || 0) + 1);
  }

  // Entry points: clients; otherwise roots that are not pure data stores;
  // otherwise the first service-like component.
  const passive = (id: string) =>
    ["database", "cache", "queue", "storage", "external", "ops"].includes(kindOfId(id));
  let entryIds = ids.filter((id) => CLIENT_KINDS.has(kindOfId(id)));
  if (!entryIds.length) entryIds = ids.filter((id) => !indeg.get(id) && !passive(id));
  if (!entryIds.length) {
    const first = ids.find((id) => !passive(id)) || ids[0];
    entryIds = first ? [first] : [];
  }
  const entries = new Map(entryIds.map((id) => [id, 1 / entryIds.length]));

  // DFS from entries: drop back edges (cycles) and record post-order.
  const out = new Map<string, Edge[]>();
  const state = new Map<string, 1 | 2>(); // 1 = on stack, 2 = done
  const post: string[] = [];
  const visit = (id: string) => {
    state.set(id, 1);
    const kind = kindOfId(id);
    const children = raw.get(id) || [];
    const hasCache = children.some((e) => kindOfId(e.to) === "cache");
    const edges: Edge[] = [];
    for (const e of children) {
      if (state.get(e.to) === 1) continue; // back edge
      let weight = 1;
      if (hasCache && kindOfId(e.to) === "database" && e.sync) weight = 1 - CACHE_HIT_RATIO;
      if (kind === "cdn") weight = 1 - CDN_OFFLOAD_RATIO;
      edges.push({
        to: e.to,
        sync: e.sync,
        weight,
        hopMs: CLIENT_KINDS.has(kind) || kind === "external" ? INTERNET_HOP_MS : INTERNAL_HOP_MS,
      });
      if (!state.has(e.to)) visit(e.to);
    }
    out.set(id, edges);
    state.set(id, 2);
    post.push(id);
  };
  for (const id of entryIds) if (!state.has(id)) visit(id);
  const order = post.reverse();

  // Propagate calls-per-request in topological order.
  const k = new Map<string, number>(order.map((id) => [id, 0]));
  entries.forEach((share, id) => k.set(id, share));
  for (const id of order) {
    const kid = k.get(id) || 0;
    for (const e of out.get(id) || []) {
      k.set(e.to, (k.get(e.to) || 0) + kid * e.weight);
    }
  }

  const onPath = new Set<string>(entryIds);
  for (const id of order) {
    if (!onPath.has(id)) continue;
    for (const e of out.get(id) || []) if (e.sync) onPath.add(e.to);
  }

  return { ids, byId, kinds, profiles, out, order, entries, k, onPath };
}

/** Components with a capacity: not clients, not ops tooling beside the path. */
function isServer(kind: Kind | undefined) {
  return !!kind && !CLIENT_KINDS.has(kind) && kind !== "ops";
}

interface Evaluation {
  meanMs: number;
  p95Ms: number;
  p99Ms: number;
  successRate: number;
  perNode: Map<string, { lambda: number; rho: number; waitMs: number }>;
}

function evaluateAt(m: Model, rps: number): Evaluation {
  const perNode = new Map<string, { lambda: number; rho: number; waitMs: number }>();
  let success = 1;

  for (const id of m.order) {
    if (!isServer(m.kinds.get(id))) {
      perNode.set(id, { lambda: 0, rho: 0, waitMs: 0 });
      continue;
    }
    const p = m.profiles.get(id)!;
    const lambda = (m.k.get(id) || 0) * rps;
    const cap = p.capacity * p.instances;
    const rho = lambda / cap;
    const waitMs = rho >= SATURATION_RHO ? TIMEOUT_MS : p.serviceMs / (1 - rho);
    perNode.set(id, { lambda, rho, waitMs });
    // An overloaded async consumer builds a backlog; it doesn't fail requests.
    if (m.onPath.has(id) && lambda > 0 && rho > 1) {
      success = Math.min(success, cap / lambda);
    }
  }

  // Expected latency and variance along sync paths, bottom-up.
  const mean = new Map<string, number>();
  const variance = new Map<string, number>();
  let maxNodeWait = 0;
  for (let i = m.order.length - 1; i >= 0; i--) {
    const id = m.order[i];
    const w = perNode.get(id)!.waitMs;
    if (m.onPath.has(id)) maxNodeWait = Math.max(maxNodeWait, w);
    let mu = w;
    let v = w * w; // exponential response time: variance = mean²
    for (const e of m.out.get(id) || []) {
      if (!e.sync) continue;
      mu += e.weight * (e.hopMs + (mean.get(e.to) || 0));
      v += e.weight * (variance.get(e.to) || 0);
    }
    mean.set(id, Math.min(mu, TIMEOUT_MS));
    variance.set(id, v);
  }

  let meanMs = 0;
  let varMs = 0;
  for (const [id, share] of Array.from(m.entries)) {
    meanMs += share * (mean.get(id) || 0);
    varMs += share * (variance.get(id) || 0);
  }
  const sd = Math.sqrt(varMs);
  // Normal approximation of the path sum, but never below the single
  // slowest node's exponential tail.
  const p95Ms = Math.min(TIMEOUT_MS, Math.max(meanMs + 1.645 * sd, maxNodeWait * Math.log(20)));
  const p99Ms = Math.min(TIMEOUT_MS, Math.max(meanMs + 2.326 * sd, maxNodeWait * Math.log(100)));

  return { meanMs, p95Ms, p99Ms, successRate: success, perNode };
}

function statusFor(rho: number): SimulatedNode["status"] {
  if (rho >= 1) return "saturated";
  if (rho >= 0.8) return "hot";
  if (rho >= 0.6) return "warm";
  return "ok";
}

const SUGGESTIONS: Record<string, string> = {
  service: "Add replicas behind the load balancer (horizontal autoscaling), or cache hot reads.",
  database: "Put a cache in front of hot reads, add read replicas, or shard/partition the data.",
  cache: "Move to a clustered cache (e.g. Redis Cluster) to spread keys across nodes.",
  queue: "Add partitions/brokers and scale consumers in parallel.",
  gateway: "Scale out gateway instances or move rate limiting/auth closer to the edge.",
  "load-balancer": "Add load balancer capacity or use DNS/anycast to spread traffic.",
  cdn: "Raise CDN cache TTLs so more requests are served at the edge.",
  storage: "Serve objects through a CDN or presigned URLs so reads skip the bucket API.",
  external: "Check the provider's rate limits; cache responses, batch calls or move them off the request path.",
};

const round = (n: number, d = 0) => {
  const f = Math.pow(10, d);
  return Math.round(n * f) / f;
};

export function simulateArchitecture(
  arch: ArchitectureBlueprint,
  opts: { targetRps?: number } = {}
): ScalabilityMetrics {
  const m = buildModel(arch);

  // Max sustainable entry RPS = first component to reach ρ = 1.
  let maxRps = Infinity;
  let bottleneckId: string | null = null;
  for (const id of m.order) {
    const node = m.byId.get(id)!;
    const kid = m.k.get(id) || 0;
    if (!isServer(m.kinds.get(id)) || kid <= 0) continue;
    const p = m.profiles.get(id)!;
    const limit = (p.capacity * p.instances) / kid;
    if (limit < maxRps) {
      maxRps = limit;
      bottleneckId = id;
    }
  }

  const assumptions = [
    `Traffic enters at: ${Array.from(m.entries.keys()).map((id) => m.byId.get(id)!.name).join(", ") || "n/a"} (split evenly).`,
    `Each connection is one call per request; services that use both a cache and a database hit the database only on cache misses (${Math.round(CACHE_HIT_RATIO * 100)}% hit ratio).`,
    `Replicas per service: ${replicasFor(arch.scaling_model)} (${arch.scaling_model} scaling) unless a component sets its own; extra database instances are treated as read replicas.`,
    `Network: ${INTERNET_HOP_MS}ms client→edge, ${INTERNAL_HOP_MS}ms between internal components. Async/pub-sub work is off the request path.`,
    "Each component is modelled as M/M/1 queues using typical per-instance throughput for its technology. Treat results as relative estimates, not a load test.",
  ];

  if (!bottleneckId || !Number.isFinite(maxRps)) {
    return {
      max_rps: 0,
      avg_latency_ms: 0,
      p95_latency_ms: 0,
      p99_latency_ms: 0,
      load_points: [],
      target_rps: 0,
      bottleneck: null,
      nodes: [],
      assumptions,
      note: "No server-side components receive traffic, so there is nothing to load-test.",
    };
  }

  const targetRps = Math.max(
    1,
    Math.round(opts.targetRps && opts.targetRps > 0 ? opts.targetRps : maxRps * 0.6)
  );
  const atTarget = evaluateAt(m, targetRps);

  const nodes: SimulatedNode[] = m.ids
    .filter((id) => m.k.has(id) && isServer(m.kinds.get(id)))
    .map((id) => {
      const s = m.byId.get(id)!;
      const p = m.profiles.get(id)!;
      const n = atTarget.perNode.get(id)!;
      return {
        id,
        name: s.name,
        type: s.type,
        technology: s.technology,
        model: p.label,
        instances: p.instances,
        capacity_rps: p.capacity * p.instances,
        calls_per_request: round(m.k.get(id) || 0, 3),
        load_rps: round(n.lambda),
        utilization: round(n.rho, 3),
        latency_ms: round(n.waitMs, 1),
        status: statusFor(n.rho),
        on_request_path: m.onPath.has(id),
      };
    })
    .sort((a, b) => b.utilization - a.utilization);

  const bn = m.byId.get(bottleneckId)!;
  const bp = m.profiles.get(bottleneckId)!;

  const load_points = [];
  const top = maxRps * 1.25;
  const steps = 24;
  for (let i = 1; i <= steps; i++) {
    const load = Math.max(1, Math.round((top * i) / steps));
    const ev = evaluateAt(m, load);
    load_points.push({
      load,
      latency: Math.round(ev.meanMs),
      p95_latency: Math.round(ev.p95Ms),
      success_rate: round(ev.successRate, 3),
    });
  }

  return {
    max_rps: Math.floor(maxRps),
    avg_latency_ms: Math.round(atTarget.meanMs),
    p95_latency_ms: Math.round(atTarget.p95Ms),
    p99_latency_ms: Math.round(atTarget.p99Ms),
    load_points,
    target_rps: targetRps,
    success_rate: round(atTarget.successRate, 3),
    bottleneck: {
      id: bn.id,
      name: bn.name,
      type: bn.type,
      capacity_rps: bp.capacity * bp.instances,
      calls_per_request: round(m.k.get(bottleneckId) || 0, 3),
      on_request_path: m.onPath.has(bottleneckId),
      suggestion: m.onPath.has(bottleneckId)
        ? SUGGESTIONS[m.kinds.get(bottleneckId) || "service"] || SUGGESTIONS.service
        : `Asynchronous work: above ${Math.floor(maxRps).toLocaleString("en-US")} RPS this consumer falls behind and its queue backlog grows without bound (requests still succeed). Scale consumers out or batch the work.`,
    },
    nodes,
    assumptions,
  };
}
