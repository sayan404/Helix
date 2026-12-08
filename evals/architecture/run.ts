/**
 * Architecture-generation eval harness.
 *
 *   pnpm eval                                   # all cases, configured models
 *   pnpm eval --models gemini-3.6-flash,gemini-3.8-flash --judge
 *   pnpm eval --models claude-sonnet-5-5,gemini-3.6-flash --limit 5
 *   pnpm eval --cases chat-app,ecommerce --runs 3
 *
 * Options:
 *   --models a,b      smart models to compare, Gemini or Claude (default: the app's smart model)
 *   --fast-model m    model for the prompt-analysis step (default: app default)
 *   --cases a,b       only these case ids
 *   --limit n         only the first n cases
 *   --runs n          repeat each case n times (models are not deterministic)
 *   --concurrency n   parallel generations (default 3)
 *   --judge           also score each design with an LLM judge (extra tokens)
 *   --judge-model m   model for judging (default: app smart model)
 *
 * Writes evals/architecture/results/<timestamp>.json and .md
 */
import { readFileSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  JUDGE_JSON_SCHEMA,
  buildJudgePrompt,
  judgeAverage,
  percentile,
  scoreArchitecture,
  type CheckResult,
  type EvalCase,
  type JudgeScores,
} from "./scoring";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");

for (const f of [".env.local", ".env"]) {
  const p = join(root, f);
  if (existsSync(p)) process.loadEnvFile(p);
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);
const list = (v?: string) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : undefined);

interface RunResult {
  model: string;
  caseId: string;
  run: number;
  ok: boolean;
  error?: string;
  ms: number;
  tokens: number;
  services: number;
  repairAttempts: number;
  autoFixed: number;
  warnings: string[];
  checks: CheckResult[];
  checkScore: number;
  judge?: Partial<JudgeScores> & { biggest_issue?: string };
  judgeAvg?: number | null;
}

function describeError(e: unknown): string {
  const err = e as Error & { cause?: unknown };
  const cause = err?.cause as (Error & { status?: number }) | undefined;
  const detail = cause?.message ? `: ${cause.status ? `[${cause.status}] ` : ""}${cause.message.slice(0, 200)}` : "";
  return `${err?.message || String(e)}${detail}`;
}

/**
 * A 429 whose quota is per day (e.g. free tier's requests/day): further calls
 * to that model are pointless until it resets. Returns a short description.
 */
function dailyQuotaExhausted(e: unknown): string | null {
  const cause = (e as { cause?: { status?: number; message?: string } })?.cause;
  const msg = cause?.message || (e as Error)?.message || "";
  if (cause?.status !== 429 && !/\b429\b/.test(msg)) return null;
  if (!/PerDay|per day/i.test(msg)) return null;
  const limit = msg.match(/"quotaValue":"(\d+)"/)?.[1];
  // "Please retry in 18h33m15.97s" -> "18h33m"
  const retry = msg.match(/retry in ((?:\d+h)?(?:\d+m)?)/)?.[1];
  return (
    `daily quota exhausted${limit ? ` (${limit} requests/day)` : ""}` +
    (retry ? `, resets in ~${retry}` : "")
  );
}

async function pool<T>(items: T[], n: number, fn: (t: T) => Promise<void>) {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) await fn(items[i++]);
    })
  );
}

async function main() {
  if (!process.env.GEMINI_API_KEY && !process.env.ANTHROPIC_API_KEY) {
    console.error("Set GEMINI_API_KEY or ANTHROPIC_API_KEY (in .env.local or .env).");
    process.exit(1);
  }

  // Import after env is loaded: the client reads the key at import time.
  const { generateArchitecture, generateJson, AI_MODELS, AI_PROVIDER } = await import("@/lib/ai/gemini-client");

  let cases: EvalCase[] = JSON.parse(readFileSync(join(here, "cases.json"), "utf8"));
  const only = list(arg("cases"));
  if (only) cases = cases.filter((c) => only.includes(c.id));
  const limit = Number(arg("limit"));
  if (limit > 0) cases = cases.slice(0, limit);

  const models = list(arg("models")) || [AI_MODELS.smart];
  const fastModel = arg("fast-model");
  const runs = Math.max(1, Number(arg("runs")) || 1);
  const concurrency = Math.max(1, Number(arg("concurrency")) || 3);
  const judge = flag("judge");
  const judgeModel = arg("judge-model");

  const jobs = models.flatMap((model) =>
    cases.flatMap((c) => Array.from({ length: runs }, (_, run) => ({ model, c, run })))
  );
  console.log(`Running ${jobs.length} generations (${cases.length} cases × ${models.length} models × ${runs} runs)…`);
  console.log(`Provider: ${AI_PROVIDER}. Prompt analysis: ${fastModel || AI_MODELS.fast}. Design: ${models.join(", ")}.`);

  const results: RunResult[] = [];
  let done = 0;
  // Models whose daily quota ran out: skip their remaining jobs.
  const exhausted = new Map<string, string>();
  const failure = (base: { model: string; caseId: string; run: number }, error: string, ms: number): RunResult => ({
    ...base,
    ok: false,
    error,
    ms,
    tokens: 0,
    services: 0,
    repairAttempts: 0,
    autoFixed: 0,
    warnings: [],
    checks: [],
    checkScore: 0,
  });

  await pool(jobs, concurrency, async ({ model, c, run }) => {
    const t0 = Date.now();
    const base = { model, caseId: c.id, run };
    if (exhausted.has(model)) {
      results.push(failure(base, `skipped: ${exhausted.get(model)}`, 0));
      done++;
      return;
    }
    try {
      const res = await generateArchitecture(c.prompt, undefined, {
        smartModel: model,
        fastModel,
      });
      const arch = res.architecture;
      const checks = scoreArchitecture(arch, c.expect);
      const r: RunResult = {
        ...base,
        ok: true,
        ms: Date.now() - t0,
        tokens: res.tokenUsage.totalTokens,
        services: arch.services.length,
        repairAttempts: res.validation.repairAttempts,
        autoFixed: res.validation.autoFixed.length,
        warnings: res.validation.warnings,
        checks,
        checkScore: checks.length ? checks.filter((x) => x.pass).length / checks.length : 1,
      };
      if (judge) {
        try {
          const j = await generateJson({
            prompt: buildJudgePrompt(c.prompt, arch),
            jsonSchema: JUDGE_JSON_SCHEMA,
            model: judgeModel,
          });
          r.judge = j.value as RunResult["judge"];
          r.judgeAvg = judgeAverage(r.judge);
        } catch (e) {
          r.judge = { biggest_issue: `judge failed: ${(e as Error).message}` };
        }
      }
      results.push(r);
    } catch (e) {
      const quota = dailyQuotaExhausted(e);
      if (quota && !exhausted.has(model)) {
        exhausted.set(model, quota);
        console.warn(
          `\n${model}: ${quota}. Skipping its remaining cases. ` +
            "Try another model (each has its own free quota), e.g. --models gemini-3.8-flash, " +
            "or enable billing on the API key.\n"
        );
      }
      results.push(failure(base, quota ? `ERROR ${quota}` : describeError(e), Date.now() - t0));
    }
    done++;
    const last = results[results.length - 1];
    const failed = last.checks.filter((x) => !x.pass).map((x) => x.name);
    console.log(
      `[${done}/${jobs.length}] ${model} ${c.id}#${run} ` +
        (last.ok
          ? `checks ${Math.round(last.checkScore * 100)}%` +
            (failed.length ? ` (failed: ${failed.join(", ")})` : "") +
            (last.judgeAvg ? ` judge ${last.judgeAvg.toFixed(1)}` : "") +
            ` ${(last.ms / 1000).toFixed(1)}s ${last.tokens} tok`
          : `ERROR ${last.error}`)
    );
  });

  // Summary per model
  const summary = models.map((model) => {
    const rs = results.filter((r) => r.model === model);
    const ok = rs.filter((r) => r.ok);
    const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
    const judged = ok.map((r) => r.judgeAvg).filter((v): v is number => typeof v === "number");
    return {
      model,
      runs: rs.length,
      success_rate: rs.length ? ok.length / rs.length : 0,
      check_score: avg(ok.map((r) => r.checkScore)),
      fully_passing: ok.filter((r) => r.checkScore === 1).length,
      repaired_runs: ok.filter((r) => r.repairAttempts > 0).length,
      auto_fixed_runs: ok.filter((r) => r.autoFixed > 0).length,
      avg_warnings: avg(ok.map((r) => r.warnings.length)),
      avg_services: avg(ok.map((r) => r.services)),
      avg_tokens: avg(ok.map((r) => r.tokens)),
      p50_seconds: percentile(ok.map((r) => r.ms), 50) / 1000,
      p90_seconds: percentile(ok.map((r) => r.ms), 90) / 1000,
      judge_avg: judged.length ? avg(judged) : null,
    };
  });

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outDir = join(here, "results");
  mkdirSync(outDir, { recursive: true });
  writeFileSync(
    join(outDir, `${stamp}.json`),
    JSON.stringify({ stamp, models, fastModel, runs, judge, summary, results }, null, 2)
  );

  const pct = (v: number) => `${Math.round(v * 100)}%`;
  const md: string[] = [
    `# Architecture eval ${stamp}`,
    "",
    `${cases.length} cases × ${runs} run(s)${judge ? `, judged by ${judgeModel || "default smart model"}` : ""}.`,
    "",
    "| Model | Success | Checks | Fully passing | Repaired | Auto-fixed | Warnings/run | Services | Tokens | p50 s | p90 s | Judge (1-5) |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|",
    ...summary.map(
      (s) =>
        `| ${s.model} | ${pct(s.success_rate)} | ${pct(s.check_score)} | ${s.fully_passing}/${s.runs} | ${s.repaired_runs} | ${s.auto_fixed_runs} | ${s.avg_warnings.toFixed(1)} | ${s.avg_services.toFixed(1)} | ${Math.round(s.avg_tokens)} | ${s.p50_seconds.toFixed(1)} | ${s.p90_seconds.toFixed(1)} | ${s.judge_avg?.toFixed(2) ?? "–"} |`
    ),
    "",
    "## Failed checks",
    "",
  ];
  const failures = results
    .filter((r) => !r.ok || r.checks.some((c) => !c.pass))
    .sort((a, b) => a.caseId.localeCompare(b.caseId) || a.model.localeCompare(b.model));
  if (!failures.length) md.push("None.");
  for (const r of failures) {
    const what = r.ok
      ? r.checks.filter((c) => !c.pass).map((c) => `${c.name}${c.detail ? ` (${c.detail})` : ""}`).join("; ")
      : `ERROR: ${r.error}`;
    md.push(`- **${r.caseId}** [${r.model}#${r.run}]: ${what}`);
  }
  if (judge) {
    md.push("", "## Judge: biggest issues", "");
    for (const r of results.filter((r) => r.judge?.biggest_issue)) {
      md.push(`- **${r.caseId}** [${r.model}] ${r.judgeAvg?.toFixed(1) ?? ""}: ${r.judge!.biggest_issue}`);
    }
  }
  writeFileSync(join(outDir, `${stamp}.md`), md.join("\n") + "\n");

  console.log("\n" + md.slice(0, 7 + summary.length).join("\n"));
  console.log(`\nFull report: ${join("evals", "architecture", "results", `${stamp}.md`)}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
