#!/usr/bin/env node
/**
 * Mark existing migrations as applied in drizzle.__drizzle_migrations.
 *
 * Use when the database schema was created outside `drizzle-kit migrate`
 * (e.g. with `db:push` or by running the SQL by hand), so `db:migrate`
 * fails with "relation ... already exists".
 *
 *   pnpm db:baseline --through 0004 --dry-run   # show what would be recorded
 *   pnpm db:baseline --through 0004             # record 0000..0004 as applied
 *   pnpm db:migrate                             # then apply the rest
 *
 * Only run it for migrations whose changes really are in the database.
 * Records exactly what drizzle's migrator expects: sha256 of each SQL file
 * and the journal timestamp ("when") as created_at.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { neon } from "@neondatabase/serverless";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
for (const f of [".env.local", ".env"]) {
  const p = join(root, f);
  if (existsSync(p) && !process.env.DATABASE_URL) process.loadEnvFile(p);
}

const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const dryRun = process.argv.includes("--dry-run");
const through = arg("through");

if (!through) {
  console.error("Usage: pnpm db:baseline --through <migration number, e.g. 0004> [--dry-run]");
  process.exit(1);
}
if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is not set (.env.local or .env).");
  process.exit(1);
}

const migrationsDir = join(root, "lib", "db", "migrations");
const journal = JSON.parse(readFileSync(join(migrationsDir, "meta", "_journal.json"), "utf8"));
const lastIdx = Number(through);
const entries = journal.entries.filter((e) => e.idx <= lastIdx);
if (!Number.isInteger(lastIdx) || !entries.length || !journal.entries.some((e) => e.idx === lastIdx)) {
  console.error(`No migration with number ${through} in the journal.`);
  process.exit(1);
}

const rows = entries.map((e) => {
  const sqlText = readFileSync(join(migrationsDir, `${e.tag}.sql`)).toString();
  return { tag: e.tag, hash: createHash("sha256").update(sqlText).digest("hex"), createdAt: e.when };
});

const sql = neon(process.env.DATABASE_URL);

const existing = (await sql`select to_regclass('drizzle.__drizzle_migrations') as t`)[0].t
  ? await sql`select hash, created_at from drizzle.__drizzle_migrations order by created_at`
  : [];
if (existing.length) {
  console.error(
    `drizzle.__drizzle_migrations already has ${existing.length} row(s); refusing to baseline over an existing history.`
  );
  process.exit(1);
}

console.log(`${dryRun ? "[dry run] Would record" : "Recording"} ${rows.length} migration(s) as applied:`);
for (const r of rows) console.log(`  ${r.tag}  ${r.hash.slice(0, 12)}…  created_at=${r.createdAt}`);
const pending = journal.entries.filter((e) => e.idx > lastIdx).map((e) => e.tag);
console.log(`Left for db:migrate: ${pending.join(", ") || "(none)"}`);
if (dryRun) process.exit(0);

await sql`create schema if not exists drizzle`;
await sql`create table if not exists drizzle.__drizzle_migrations (id serial primary key, hash text not null, created_at bigint)`;
await sql.transaction(
  rows.map((r) => sql`insert into drizzle.__drizzle_migrations (hash, created_at) values (${r.hash}, ${r.createdAt})`)
);
console.log("Done. Now run: pnpm db:migrate");
