/**
 * Brand logos from Simple Icons (CC0 icon data; brands remain their owners'
 * trademarks, used here only to identify the technology). Server-only: the
 * icon data is several MB, so clients ask the API.
 */
import * as simpleIcons from "simple-icons";

export interface BrandIcon {
  slug: string;
  title: string;
  hex: string;
}

type IconEntry = { title: string; slug: string; hex: string; path: string };

const ENTRIES = Object.values(simpleIcons as unknown as Record<string, IconEntry>).filter(
  (i) => i && typeof i.slug === "string" && typeof i.path === "string"
);
const ALL: BrandIcon[] = ENTRIES.map(({ slug, title, hex }) => ({ slug, title, hex }));
const BY_SLUG = new Map(ALL.map((i) => [i.slug, i]));
const PATHS = new Map(ENTRIES.map((i) => [i.slug, i.path]));

/** Letters and digits only, the way names are compared. */
const squash = (s: string) =>
  s
    .toLowerCase()
    .replace(/\+/g, "plus")
    .replace(/#/g, "sharp")
    .replace(/\./g, "dot")
    .replace(/&/g, "and")
    .replace(/[^a-z0-9]/g, "");

const BY_NAME = new Map<string, string>();
for (const i of ENTRIES) if (!BY_NAME.has(squash(i.title))) BY_NAME.set(squash(i.title), i.slug);

// What people write vs. what the brand is called.
const ALIASES: Record<string, string> = {
  postgres: "postgresql",
  pg: "postgresql",
  pgvector: "postgresql",
  node: "nodedotjs",
  nodejs: "nodedotjs",
  next: "nextdotjs",
  nextjs: "nextdotjs",
  vue: "vuedotjs",
  nuxt: "nuxt",
  mongo: "mongodb",
  kafka: "apachekafka",
  pulsar: "apachepulsar",
  flink: "apacheflink",
  spark: "apachespark",
  airflow: "apacheairflow",
  cassandra: "apachecassandra",
  rabbit: "rabbitmq",
  elastic: "elasticsearch",
  k8s: "kubernetes",
  golang: "go",
  gcp: "googlecloud",
  bigquery: "googlebigquery",
  gemini: "googlegemini",
  claude: "anthropic",
  spring: "springboot",
  rails: "rubyonrails",
  traefik: "traefikproxy",
  envoy: "envoyproxy",
  dotnet: "dotnet",
  aspnet: "dotnet",
  csharp: "csharp",
  scylla: "scylladb",
  cockroach: "cockroachlabs",
  cockroachdb: "cockroachlabs",
  timescaledb: "timescale",
  otel: "opentelemetry",
  ghactions: "githubactions",
};

export function getBrandIcon(slug: string): BrandIcon | undefined {
  return BY_SLUG.get(slug);
}

function lookup(name: string): string | null {
  const key = squash(name);
  if (!key) return null;
  return ALIASES[key] || BY_NAME.get(key) || (BY_SLUG.has(key) ? key : null);
}

/**
 * Best logo for a technology string, e.g. "Node.js (TypeScript, Fastify)" ->
 * nodedotjs, "Redis Cluster" -> redis, "PostgreSQL 16" -> postgresql.
 * Earlier mentions win; null when nothing is recognised.
 */
export function resolveBrand(technology: string): string | null {
  const text = (technology || "").replace(/\s+/g, " ").trim().slice(0, 200);
  if (!text) return null;
  const parts = [text, ...text.split(/[,;/()|+&]| and | with | on | via /i)]
    .map((p) => p.trim().replace(/\bv?\d+(\.\d+)*\b/g, "").trim())
    .filter(Boolean);
  for (const p of parts) {
    const hit = lookup(p);
    if (hit) return hit;
  }
  // Then word by word, and adjacent word pairs ("Apache Kafka", "Google Cloud").
  for (const p of parts) {
    const words = p.split(" ").filter(Boolean);
    for (let i = 0; i < words.length - 1; i++) {
      const hit = lookup(`${words[i]}${words[i + 1]}`);
      if (hit) return hit;
    }
    for (const w of words) {
      if (w.length < 2) continue;
      const hit = lookup(w);
      if (hit) return hit;
    }
  }
  return null;
}

export function searchBrands(query: string, limit = 48): BrandIcon[] {
  const q = squash(query);
  if (!q) return ALL.slice(0, 0);
  const starts: BrandIcon[] = [];
  const contains: BrandIcon[] = [];
  for (const i of ALL) {
    const t = squash(i.title);
    if (t === q || i.slug === q || t.startsWith(q)) starts.push(i);
    else if (t.includes(q)) contains.push(i);
  }
  starts.sort((a, b) => a.title.length - b.title.length);
  return [...starts, ...contains].slice(0, limit);
}

/** The icon as a standalone SVG in its brand colour (readable on a white tile). */
export async function brandSvg(slug: string): Promise<string | null> {
  const meta = BY_SLUG.get(slug);
  if (!meta) return null;
  const path = PATHS.get(slug);
  if (!path) return null;
  const hex = /^[0-9a-f]{6}$/i.test(meta.hex) ? meta.hex : "334155";
  // Near-white brand colours would vanish on the white tile.
  const [r, g, b] = [0, 2, 4].map((o) => parseInt(hex.slice(o, o + 2), 16));
  const fill = 0.2126 * r + 0.7152 * g + 0.0722 * b > 225 ? "334155" : hex;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" role="img"><title>${meta.title.replace(/[<&>]/g, "")}</title><path fill="#${fill}" d="${path}"/></svg>`;
}
