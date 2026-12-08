/**
 * Component roles are open: the AI and people can call a component anything
 * ("vector-db", "workflow-engine", "payment-provider", ...) and use any
 * technology. What the simulator, cost model and spec pack need is how a
 * component *behaves*, so every role resolves to one of a few kinds:
 *
 * - service, database, cache, queue, gateway, cdn, load-balancer: servers
 *   with a capacity model on the request path
 * - frontend, mobile, desktop: clients, where traffic enters
 * - storage: object/blob storage
 * - external: a third-party API (Stripe, OpenAI, Twilio...): called, not built
 * - ops: tooling beside the request path (CI/CD, observability, DNS...)
 *
 * Pure, shared by client and server.
 */

export const KINDS = [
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
  "storage",
  "external",
  "ops",
] as const;

export type Kind = (typeof KINDS)[number];

export const CLIENT_KINDS: ReadonlySet<Kind> = new Set<Kind>(["frontend", "mobile", "desktop"]);

/** Common roles, offered as suggestions (to people and to the model); any other is fine. */
export const SUGGESTED_ROLES = [
  "service",
  "worker",
  "function",
  "auth",
  "ml-model",
  "database",
  "search",
  "vector-db",
  "data-warehouse",
  "cache",
  "queue",
  "event-stream",
  "workflow-engine",
  "gateway",
  "load-balancer",
  "cdn",
  "object-storage",
  "frontend",
  "mobile",
  "desktop",
  "external-api",
  "payment-provider",
  "email-provider",
  "llm-provider",
  "observability",
  "ci-cd",
  "dns",
];

export const KIND_LABELS: Record<Kind, string> = {
  service: "service",
  database: "database",
  cache: "cache",
  queue: "queue / stream",
  gateway: "gateway",
  cdn: "CDN",
  "load-balancer": "load balancer",
  frontend: "web client",
  mobile: "mobile client",
  desktop: "desktop client",
  storage: "object storage",
  external: "third-party API",
  ops: "ops tooling (off the request path)",
};

/** "Vector DB" / "vector_db" / " VectorDB " -> "vector-db" */
export function normalizeRole(role: string | undefined | null): string {
  return (role || "")
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .replace(/[^a-z0-9/]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

const ACRONYMS = new Set(["db", "api", "cdn", "llm", "ml", "ci", "cd", "dns", "vpc", "bff", "waf", "sql", "ai", "k8s", "s3", "iam"]);

/** "vector-db" -> "Vector DB" */
export function roleLabel(role: string): string {
  const r = normalizeRole(role);
  if (!r) return "Component";
  return r
    .split("-")
    .map((w) => (ACRONYMS.has(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(" ");
}

type Rule = [Kind, RegExp];

// Matched against the normalized role (words separated by "-"). Order matters.
const ROLE_RULES: Rule[] = [
  ["external", /\b(external|third-party|3rd-party|saas|provider|vendor)\b/],
  ["ops", /\b(observability|monitoring|logging|logs|metrics|tracing|apm|ci|cd|ci-cd|cicd|dns|vpc|network|registry|secrets?|vault|iam|k8s|kubernetes|terraform|infra|infrastructure)\b/],
  // "...-service", "...-worker" etc. are services whatever comes before.
  ["service", /-(service|svc|worker|processor|consumer|job|api|function|server|backend)$/],
  ["frontend", /\b(front-?end|web|web-?app|website|spa|ui|browser|client|portal|dashboard|admin-?panel)\b/],
  ["mobile", /\b(mobile|ios|android)\b/],
  ["desktop", /\b(desktop|electron)\b/],
  ["cdn", /\b(cdn|edge|edge-cache)\b/],
  ["load-balancer", /\b(load-?balancer|lb|alb|elb|nlb|reverse-proxy|proxy|ingress)\b/],
  ["gateway", /\b(gateway|bff|waf|firewall)\b/],
  ["cache", /\b(cache|caching|memcache|memcached)\b/],
  ["queue", /\b(queue|mq|broker|stream|streams|event|events|event-bus|bus|pub-?sub|topic|workflow-engine|orchestrator|scheduler-queue)\b/],
  ["storage", /\b(storage|object-?storage|blob|blobs|bucket|s3|files?|file-?store|media)\b/],
  ["database", /\b(database|databases|db|dbs|datastore|store|sql|nosql|search|index|vector|warehouse|data-?lake|lake|lakehouse|time-?series|tsdb|graph|ledger|olap|oltp)\b/],
  ["service", /\b(service|svc|api|backend|server|worker|function|lambda|serverless|job|cron|scheduler|processor|consumer|microservice|ml|ml-model|model|inference|ai|agent|auth|identity|analytics|app|monolith)\b/],
];

// Matched against the lowercased technology when the role says nothing.
const TECH_RULES: Rule[] = [
  ["external", /\b(stripe|twilio|sendgrid|mailgun|postmark|resend|openai|anthropic|claude|gemini|auth0|clerk|okta|paypal|plaid|segment|mixpanel|algolia|shopify|slack api|firebase auth)\b/],
  ["ops", /\b(prometheus|grafana|datadog|sentry|loki|jaeger|opentelemetry|otel|github actions|gitlab ci|jenkins|circleci|terraform|argo ?cd|helm|vault|route ?53|new relic|splunk|kibana|pagerduty|kubernetes|k8s|eks|gke|aks)\b/],
  ["mobile", /\b(react native|flutter|swiftui|swift|kotlin multiplatform|expo|ios|android)\b/],
  ["desktop", /\b(electron|tauri)\b/],
  ["frontend", /\b(react|next\.?js|vue|nuxt|angular|svelte|sveltekit|remix|astro|gatsby|solid ?js|htmx)\b/],
  ["cdn", /\b(cloudfront|fastly|akamai|cdn|cloudflare)\b/],
  ["load-balancer", /\b(nginx|haproxy|envoy|traefik|elb|alb|nlb|load balancer|caddy)\b/],
  ["gateway", /\b(kong|apigee|api gateway|tyk|krakend|apisix|zuul)\b/],
  ["cache", /\b(redis|memcached?|valkey|dragonfly|hazelcast|keydb)\b/],
  ["queue", /\b(kafka|rabbitmq|amqp|sqs|sns|pub\/?sub|nats|pulsar|kinesis|event ?hubs?|service bus|temporal|celery|bullmq|sidekiq|activemq|redpanda|inngest|eventbridge)\b/],
  ["storage", /\b(s3|gcs|blob storage|minio|r2|cloud storage|object storage|s3-compatible)\b/],
  ["database", /\b(postgres|postgresql|mysql|mariadb|mongo|mongodb|dynamo|dynamodb|cassandra|scylla|cockroach|spanner|sqlite|supabase|planetscale|neon|firestore|couchbase|couchdb|elastic|elasticsearch|opensearch|clickhouse|snowflake|bigquery|redshift|pinecone|weaviate|qdrant|milvus|chroma|pgvector|timescale|influx|neo4j|tidb|fauna|turso|duckdb|databricks|aurora|cosmos ?db)\b/],
];

/** How a component behaves, from its (free-form) role and technology. */
export function kindOf(role: string | undefined | null, technology?: string | null): Kind {
  const r = normalizeRole(role);
  const t = (technology || "").toLowerCase();
  // Designs from before roles were open call everything "service"; when the
  // technology clearly says ops tooling, a third-party API or object storage,
  // believe the technology.
  if (r === "service" || !r) {
    for (const [kind, re] of TECH_RULES) {
      if ((kind === "ops" || kind === "external" || kind === "storage") && re.test(t)) return kind;
    }
  }
  if ((KINDS as readonly string[]).includes(r)) return r as Kind;
  for (const [kind, re] of ROLE_RULES) if (re.test(r)) return kind;
  for (const [kind, re] of TECH_RULES) if (re.test(t)) return kind;
  return "service";
}

/**
 * Best role for a new component someone typed by name ("Supabase",
 * "Temporal", "Stripe", "Checkout service"): the name is tried as a role
 * first, then as a technology.
 */
export function guessRole(text: string): string {
  const t = text.toLowerCase();
  const r = normalizeRole(text);
  for (const [kind, re] of ROLE_RULES) if (re.test(r)) return kindRoleName(kind);
  for (const [kind, re] of TECH_RULES) if (re.test(t)) return kindRoleName(kind);
  return "service";
}

function kindRoleName(kind: Kind): string {
  if (kind === "storage") return "object-storage";
  if (kind === "external") return "external-api";
  if (kind === "ops") return "ops";
  return kind;
}

export const isClient = (role: string | undefined | null, technology?: string | null) =>
  CLIENT_KINDS.has(kindOf(role, technology));
