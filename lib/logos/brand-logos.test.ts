import { test } from "node:test";
import assert from "node:assert/strict";
import { brandSvg, resolveBrand, searchBrands } from "./brand-logos.ts";

test("resolves logos from free-form technology strings", () => {
  const cases: Array<[string, string | null]> = [
    ["Node.js (TypeScript, Fastify)", "nodedotjs"],
    ["PostgreSQL 16 (partitioned, with read replicas)", "postgresql"],
    ["Redis Cluster", "redis"],
    ["Apache Kafka", "apachekafka"],
    ["Kafka", "apachekafka"],
    ["Cloudflare CDN", "cloudflare"],
    ["Kong Gateway", "kong"],
    ["Bun + Hono", "bun"],
    ["Go (Fiber)", "go"],
    ["Postgres", "postgresql"],
    ["Next.js", "nextdotjs"],
    ["Supabase", "supabase"],
    ["Some in-house thing", null],
    ["", null],
  ];
  for (const [tech, slug] of cases) assert.equal(resolveBrand(tech), slug, tech);
});

test("search ranks prefix matches first", () => {
  const r = searchBrands("postg");
  assert.equal(r[0].slug, "postgresql");
  assert.deepEqual(searchBrands(""), []);
});

test("svg has the brand colour and no script", async () => {
  const svg = (await brandSvg("redis"))!;
  assert.match(svg, /^<svg [^>]*viewBox="0 0 24 24"/);
  assert.match(svg, /fill="#[0-9A-Fa-f]{6}"/);
  assert.doesNotMatch(svg, /<script/i);
  assert.equal(await brandSvg("definitely-not-a-brand"), null);
});
