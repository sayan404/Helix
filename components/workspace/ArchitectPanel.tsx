"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Bot,
  Box,
  Check,
  CheckCircle2,
  ChevronDown,
  Cloud,
  Crosshair,
  Database,
  Flag,
  Gauge,
  Globe,
  Layers,
  Loader2,
  MessageSquare,
  Monitor,
  Network,
  Send,
  Server,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Split,
  Target,
  Wand2,
  Wrench,
  X,
  XCircle,
  Zap,
} from "lucide-react";
import { twMerge } from "tailwind-merge";
import { Textarea } from "@/components/ui/textarea";
import type { ArchitectureBlueprint, ScalabilityMetrics } from "@/lib/types";
import type { SimSnapshot } from "@/lib/agent/optimizer";

// ---------------------------------------------------------------- types

export type ChatMode = "generate" | "evaluate";

export interface DesignCardData {
  isIteration: boolean;
  summary: string;
  services: Array<{ id: string; name: string; type: string; technology?: string }>;
  connectionCount: number;
  patterns: string[];
  scalingModel: string;
  monthlyCost?: number;
  validation?: { warnings: string[]; repairAttempts: number; autoFixed: string[] };
}

export interface AgentStep {
  step: number;
  tool: string;
  ok: boolean;
  summary: string;
  rationale?: string;
  applied?: string[];
  errors?: string[];
  metrics?: SimSnapshot;
}

export interface AgentRun {
  goal: { targetRps: number; maxP95Ms?: number };
  status: "running" | "done" | "error";
  baseline?: SimSnapshot;
  steps: AgentStep[];
  result?: {
    architecture: ArchitectureBlueprint;
    before: SimSnapshot;
    after: SimSnapshot;
    goalMet: boolean;
    changes: string[];
    summary: string;
    stopReason: string;
    metrics: ScalabilityMetrics;
    tokens: number;
  };
  error?: string;
  decision?: "applied" | "discarded";
}

export type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  mode: ChatMode;
  timestamp: string;
  design?: DesignCardData;
  agent?: AgentRun;
};

interface ArchitectPanelProps {
  messages: ChatMessage[];
  isChatting: boolean;
  chatInput: string;
  onChatInputChange: (v: string) => void;
  onSubmit: (e?: React.FormEvent<HTMLFormElement>) => void;
  chatMode: ChatMode;
  onChatModeChange: (m: ChatMode) => void;
  tokensExhausted: boolean;
  hasArchitecture: boolean;
  /** Current max RPS (if simulated) to suggest an optimizer goal. */
  currentMaxRps?: number;
  isOptimizing: boolean;
  isSimulating: boolean;
  onFocusComponent: (id: string) => void;
  onSimulate: () => void;
  onReview: () => void;
  onOptimize: (goal: { targetRps: number; maxP95Ms?: number }) => void;
  onApplyAgentRun: (messageId: string) => void;
  onDiscardAgentRun: (messageId: string) => void;
  listRef: React.RefObject<HTMLDivElement>;
}

// ---------------------------------------------------------------- visuals

const TYPE_META: Record<string, { label: string; icon: React.ElementType; dot: string; chip: string }> = {
  frontend: { label: "Clients", icon: Globe, dot: "bg-sky-400", chip: "hover:border-sky-400/60 hover:bg-sky-400/10" },
  mobile: { label: "Clients", icon: Smartphone, dot: "bg-sky-400", chip: "hover:border-sky-400/60 hover:bg-sky-400/10" },
  desktop: { label: "Clients", icon: Monitor, dot: "bg-sky-400", chip: "hover:border-sky-400/60 hover:bg-sky-400/10" },
  cdn: { label: "Edge", icon: Cloud, dot: "bg-violet-400", chip: "hover:border-violet-400/60 hover:bg-violet-400/10" },
  "load-balancer": { label: "Edge", icon: Split, dot: "bg-violet-400", chip: "hover:border-violet-400/60 hover:bg-violet-400/10" },
  gateway: { label: "Edge", icon: Network, dot: "bg-violet-400", chip: "hover:border-violet-400/60 hover:bg-violet-400/10" },
  service: { label: "Services", icon: Server, dot: "bg-emerald-400", chip: "hover:border-emerald-400/60 hover:bg-emerald-400/10" },
  cache: { label: "Data", icon: Zap, dot: "bg-amber-400", chip: "hover:border-amber-400/60 hover:bg-amber-400/10" },
  queue: { label: "Messaging", icon: Layers, dot: "bg-orange-400", chip: "hover:border-orange-400/60 hover:bg-orange-400/10" },
  database: { label: "Data", icon: Database, dot: "bg-blue-400", chip: "hover:border-blue-400/60 hover:bg-blue-400/10" },
};
const GROUP_ORDER = ["Clients", "Edge", "Services", "Messaging", "Data", "Other"];
const metaFor = (type: string) =>
  TYPE_META[type] || { label: "Other", icon: Box, dot: "bg-slate-400", chip: "hover:border-slate-400/60 hover:bg-slate-400/10" };

const SUGGESTIONS = [
  "URL shortener handling 10k redirects/sec",
  "Real-time chat with rooms and history",
  "E-commerce with cart, checkout and payments",
  "Video platform with uploads and transcoding",
];

const fmt = (n: number) => Math.round(n).toLocaleString("en-US");

/** Locale-independent h:mm AM/PM, so server and client render the same text. */
function formatTime(iso: string) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const h = d.getHours();
  return `${((h + 11) % 12) + 1}:${String(d.getMinutes()).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}

function niceTarget(maxRps?: number) {
  if (!maxRps || maxRps <= 0) return 10_000;
  const t = maxRps * 2;
  const mag = Math.pow(10, Math.floor(Math.log10(t)));
  return Math.ceil(t / mag) * mag;
}

// ---------------------------------------------------------------- mini markdown

/** Minimal, safe Markdown for evaluation replies (no HTML injection). */
function inline(text: string, keyBase: string): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const tok = m[0];
    out.push(
      tok.startsWith("**") ? (
        <strong key={`${keyBase}-${i++}`} className="font-semibold text-slate-100">
          {tok.slice(2, -2)}
        </strong>
      ) : (
        <code key={`${keyBase}-${i++}`} className="rounded bg-slate-800 px-1 py-0.5 text-[0.85em] text-sky-300">
          {tok.slice(1, -1)}
        </code>
      )
    );
    last = m.index + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function MiniMarkdown({ text }: { text: string }) {
  const blocks: React.ReactNode[] = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let list: { ordered: boolean; items: string[] } | null = null;

  const flush = () => {
    if (!list) return;
    const L = list;
    const Tag = L.ordered ? "ol" : "ul";
    blocks.push(
      <Tag
        key={`l-${blocks.length}`}
        className={twMerge("my-1.5 space-y-1 pl-4", L.ordered ? "list-decimal" : "list-disc marker:text-slate-500")}
      >
        {L.items.map((it, i) => (
          <li key={i}>{inline(it, `li-${blocks.length}-${i}`)}</li>
        ))}
      </Tag>
    );
    list = null;
  };

  lines.forEach((raw, idx) => {
    const line = raw.trimEnd();
    const bullet = line.match(/^\s*[-*•]\s+(.*)$/);
    const num = line.match(/^\s*\d+[.)]\s+(.*)$/);
    const heading = line.match(/^#{1,4}\s+(.*)$/);
    if (bullet || num) {
      const ordered = Boolean(num);
      if (!list || list.ordered !== ordered) {
        flush();
        list = { ordered, items: [] };
      }
      list.items.push((bullet || num)![1]);
      return;
    }
    flush();
    if (heading) {
      blocks.push(
        <p key={`h-${idx}`} className="mt-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
          {inline(heading[1], `h-${idx}`)}
        </p>
      );
    } else if (line.trim()) {
      blocks.push(
        <p key={`p-${idx}`} className="my-1">
          {inline(line, `p-${idx}`)}
        </p>
      );
    }
  });
  flush();
  return <div className="leading-relaxed">{blocks}</div>;
}

// ---------------------------------------------------------------- design card

function DesignResultCard({
  data,
  isLatest,
  onFocusComponent,
  onSimulate,
  onReview,
  onOpenOptimizer,
  isSimulating,
}: {
  data: DesignCardData;
  isLatest: boolean;
  onFocusComponent: (id: string) => void;
  onSimulate: () => void;
  onReview: () => void;
  onOpenOptimizer: () => void;
  isSimulating: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [showChecks, setShowChecks] = useState(false);

  const groups = useMemo(() => {
    const g = new Map<string, DesignCardData["services"]>();
    for (const s of data.services) {
      const label = metaFor(s.type).label;
      if (!g.has(label)) g.set(label, []);
      g.get(label)!.push(s);
    }
    return GROUP_ORDER.filter((l) => g.has(l)).map((l) => ({ label: l, items: g.get(l)! }));
  }, [data.services]);

  const LIMIT = 9;
  let shown = 0;
  const v = data.validation;
  const notes = [...(v?.autoFixed || []).map((x) => `Auto-fixed: ${x}`), ...(v?.warnings || [])];

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <span
          className={twMerge(
            "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider",
            data.isIteration ? "bg-violet-500/15 text-violet-300" : "bg-blue-500/15 text-blue-300"
          )}
        >
          <Sparkles className="h-3 w-3" />
          {data.isIteration ? "Updated design" : "New design"}
        </span>
      </div>

      {data.summary && (
        <div>
          <p className={twMerge("text-slate-300", !expanded && "line-clamp-3")}>{data.summary}</p>
          {data.summary.length > 160 && (
            <button
              type="button"
              onClick={() => setExpanded((x) => !x)}
              className="mt-1 text-xs text-blue-400 hover:text-blue-300"
            >
              {expanded ? "Show less" : "Show more"}
            </button>
          )}
        </div>
      )}

      <div className="flex flex-wrap gap-1.5 text-[11px]">
        <Stat icon={Box} label={`${data.services.length} components`} />
        <Stat icon={Network} label={`${data.connectionCount} links`} />
        <Stat icon={Activity} label={`${data.scalingModel} scaling`} />
        {typeof data.monthlyCost === "number" && <Stat icon={Gauge} label={`~$${fmt(data.monthlyCost)}/mo`} />}
      </div>

      {!!data.patterns.length && (
        <div className="flex flex-wrap gap-1">
          {data.patterns.slice(0, 6).map((p) => (
            <span key={p} className="rounded-md border border-slate-700/60 px-1.5 py-0.5 text-[10px] text-slate-400">
              {p}
            </span>
          ))}
        </div>
      )}

      <div className="space-y-2">
        {groups.map((g) => {
          const visible = showAll ? g.items : g.items.filter(() => shown++ < LIMIT);
          if (!visible.length) return null;
          return (
            <div key={g.label}>
              <p className="mb-1 text-[10px] font-medium uppercase tracking-wider text-slate-500">{g.label}</p>
              <div className="flex flex-wrap gap-1.5">
                {visible.map((s) => {
                  const m = metaFor(s.type);
                  const Icon = m.icon;
                  return (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => onFocusComponent(s.id)}
                      title={`${s.technology || s.type} · click to locate on canvas`}
                      className={twMerge(
                        "group inline-flex max-w-full items-center gap-1.5 rounded-lg border border-slate-700/60 bg-slate-900/60 px-2 py-1 text-xs text-slate-200 transition-all duration-150 hover:-translate-y-px",
                        m.chip
                      )}
                    >
                      <span className={twMerge("h-1.5 w-1.5 shrink-0 rounded-full", m.dot)} />
                      <Icon className="h-3 w-3 shrink-0 text-slate-400 group-hover:text-slate-200" />
                      <span className="truncate">{s.name}</span>
                      <Crosshair className="h-3 w-3 shrink-0 opacity-0 transition-opacity group-hover:opacity-70" />
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
        {data.services.length > LIMIT && (
          <button type="button" onClick={() => setShowAll((x) => !x)} className="text-xs text-blue-400 hover:text-blue-300">
            {showAll ? "Show fewer" : `Show all ${data.services.length} components`}
          </button>
        )}
      </div>

      {v && (
        <div
          className={twMerge(
            "rounded-lg border px-2.5 py-2 text-xs",
            notes.length ? "border-amber-500/30 bg-amber-500/5" : "border-emerald-500/30 bg-emerald-500/5"
          )}
        >
          {notes.length ? (
            <>
              <button
                type="button"
                onClick={() => setShowChecks((x) => !x)}
                className="flex w-full items-center justify-between text-amber-300"
              >
                <span className="inline-flex items-center gap-1.5">
                  <AlertTriangle className="h-3.5 w-3.5" />
                  {notes.length} design note{notes.length === 1 ? "" : "s"}
                </span>
                <ChevronDown className={twMerge("h-3.5 w-3.5 transition-transform", showChecks && "rotate-180")} />
              </button>
              {showChecks && (
                <ul className="mt-2 list-disc space-y-1 pl-4 text-slate-300 marker:text-amber-400/70">
                  {notes.map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              )}
            </>
          ) : (
            <span className="inline-flex items-center gap-1.5 text-emerald-300">
              <ShieldCheck className="h-3.5 w-3.5" />
              All design checks passed{v.repairAttempts ? " (self-repaired)" : ""}
            </span>
          )}
        </div>
      )}

      {isLatest && (
        <div className="flex flex-wrap gap-1.5 pt-1">
          <ActionButton icon={Activity} onClick={onSimulate} disabled={isSimulating}>
            {isSimulating ? "Simulating…" : "Simulate load"}
          </ActionButton>
          <ActionButton icon={Wand2} onClick={onOpenOptimizer} accent>
            Optimize
          </ActionButton>
          <ActionButton icon={ShieldCheck} onClick={onReview}>
            Review risks
          </ActionButton>
        </div>
      )}
    </div>
  );
}

function Stat({ icon: Icon, label }: { icon: React.ElementType; label: string }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-md bg-slate-800/70 px-1.5 py-0.5 text-slate-300">
      <Icon className="h-3 w-3 text-slate-400" />
      {label}
    </span>
  );
}

function ActionButton({
  icon: Icon,
  children,
  onClick,
  disabled,
  accent,
}: {
  icon: React.ElementType;
  children: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  accent?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={twMerge(
        "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-all duration-150 disabled:cursor-not-allowed disabled:opacity-50",
        accent
          ? "border-violet-500/40 bg-violet-500/15 text-violet-200 hover:bg-violet-500/25"
          : "border-slate-700 bg-slate-800/60 text-slate-200 hover:border-slate-600 hover:bg-slate-800"
      )}
    >
      <Icon className="h-3.5 w-3.5" />
      {children}
    </button>
  );
}

// ---------------------------------------------------------------- agent card

function RpsMeter({ goal, before, current }: { goal: number; before: number; current: number }) {
  const scale = Math.max(goal, before, current, 1) * 1.15;
  const pct = (n: number) => `${Math.min(100, (n / scale) * 100)}%`;
  const met = current >= goal;
  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between text-[11px]">
        <span className="text-slate-500">Max sustainable RPS</span>
        <span className={twMerge("font-semibold tabular-nums", met ? "text-emerald-300" : "text-slate-200")}>
          {fmt(current)}
          {current !== before && <span className="ml-1 font-normal text-slate-500">from {fmt(before)}</span>}
        </span>
      </div>
      <div className="relative h-2.5 rounded-full bg-slate-800">
        <div className="absolute inset-y-0 left-0 rounded-full bg-slate-600/70" style={{ width: pct(before) }} />
        <div
          className={twMerge(
            "absolute inset-y-0 left-0 rounded-full transition-[width] duration-700 ease-out",
            met ? "bg-gradient-to-r from-emerald-500 to-emerald-300" : "bg-gradient-to-r from-blue-600 to-violet-400"
          )}
          style={{ width: pct(current) }}
        />
        <div className="absolute -top-1 bottom-[-4px] w-0.5 rounded bg-white/80" style={{ left: pct(goal) }} title={`Goal ${fmt(goal)} RPS`} />
      </div>
      <div className="flex justify-end text-[10px] text-slate-500">
        <Target className="mr-1 h-3 w-3" /> goal {fmt(goal)}
      </div>
    </div>
  );
}

const TOOL_ICON: Record<string, React.ElementType> = {
  simulate_load: Activity,
  apply_changes: Wrench,
  finish: Flag,
};

const STOP_REASON: Record<string, string> = {
  max_steps: "Stopped at the step limit.",
  token_budget: "Stopped at the token budget.",
  no_progress: "Stopped after repeated invalid changes.",
};

function AgentRunCard({
  run,
  onApply,
  onDiscard,
}: {
  run: AgentRun;
  onApply: () => void;
  onDiscard: () => void;
}) {
  const last = [...run.steps].reverse().find((s) => s.metrics)?.metrics;
  const current = run.result?.after ?? last ?? run.baseline;
  const before = run.result?.before ?? run.baseline;
  const r = run.result;

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-200">
          <Bot className="h-4 w-4 text-violet-300" />
          Performance agent
        </span>
        <StatusPill run={run} />
      </div>
      <p className="text-xs text-slate-400">
        Goal: sustain <span className="text-slate-200">{fmt(run.goal.targetRps)} RPS</span>
        {run.goal.maxP95Ms ? (
          <>
            {" "}
            with p95 ≤ <span className="text-slate-200">{run.goal.maxP95Ms} ms</span>
          </>
        ) : null}
      </p>

      {before && current && <RpsMeter goal={run.goal.targetRps} before={before.max_rps} current={current.max_rps} />}

      {current && (
        <div className="grid grid-cols-3 gap-1.5 text-center text-[10px]">
          <Metric label="p95" value={`${fmt(current.p95_ms)} ms`} />
          <Metric label="success" value={`${Math.round(current.success_rate * 100)}%`} />
          <Metric label="bottleneck" value={current.bottleneck || "none"} />
        </div>
      )}

      <ol className="relative space-y-2 border-l border-slate-800 pl-4">
        {run.steps.map((s) => {
          const Icon = s.ok ? TOOL_ICON[s.tool] || Wrench : XCircle;
          return (
            <li key={s.step} className="relative animate-in fade-in slide-in-from-bottom-1 duration-300">
              <span
                className={twMerge(
                  "absolute -left-[25px] top-0.5 flex h-[18px] w-[18px] items-center justify-center rounded-full ring-4 ring-slate-900",
                  !s.ok ? "bg-red-500/20 text-red-300" : s.tool === "apply_changes" ? "bg-violet-500/20 text-violet-300" : "bg-slate-700 text-slate-300"
                )}
              >
                <Icon className="h-2.5 w-2.5" />
              </span>
              <p className={twMerge("text-xs", s.ok ? "text-slate-200" : "text-red-300")}>{s.summary}</p>
              {s.rationale && <p className="mt-0.5 text-[11px] italic text-slate-500">{s.rationale}</p>}
              {s.errors?.length ? (
                <ul className="mt-0.5 list-disc pl-4 text-[11px] text-red-300/80">
                  {s.errors.slice(0, 3).map((e) => (
                    <li key={e}>{e}</li>
                  ))}
                </ul>
              ) : null}
              {s.tool === "apply_changes" && s.ok && s.metrics && (
                <p className="mt-0.5 text-[11px] text-slate-500">
                  → max {fmt(s.metrics.max_rps)} RPS
                  {s.metrics.bottleneck ? `, next bottleneck ${s.metrics.bottleneck}` : ""}
                </p>
              )}
            </li>
          );
        })}
        {run.status === "running" && (
          <li className="relative">
            <span className="absolute -left-[25px] top-0.5 flex h-[18px] w-[18px] items-center justify-center rounded-full bg-slate-800 ring-4 ring-slate-900">
              <Loader2 className="h-2.5 w-2.5 animate-spin text-slate-300" />
            </span>
            <p className="text-xs text-slate-500">Thinking…</p>
          </li>
        )}
      </ol>

      {run.status === "error" && <p className="text-xs text-red-300">{run.error || "The optimizer failed."}</p>}

      {r && (
        <div className="space-y-2.5 rounded-lg border border-slate-800 bg-slate-950/50 p-2.5">
          <div className="text-[13px] text-slate-300">
            <MiniMarkdown text={r.summary} />
          </div>
          {STOP_REASON[r.stopReason] && <p className="text-[11px] text-slate-500">{STOP_REASON[r.stopReason]}</p>}
          {!!r.changes.length && (
            <ul className="space-y-1 text-xs text-slate-300">
              {r.changes.map((c, i) => (
                <li key={`${c}-${i}`} className="flex gap-1.5">
                  <Check className="mt-0.5 h-3 w-3 shrink-0 text-emerald-400" />
                  {c}
                </li>
              ))}
            </ul>
          )}
          {r.changes.length > 0 &&
            (run.decision ? (
              <p className={twMerge("text-xs font-medium", run.decision === "applied" ? "text-emerald-300" : "text-slate-500")}>
                {run.decision === "applied" ? "✓ Applied to the design" : "Discarded"}
              </p>
            ) : (
              <div className="flex gap-1.5">
                <button
                  type="button"
                  onClick={onApply}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white shadow-lg shadow-emerald-900/30 transition-colors hover:bg-emerald-500"
                >
                  <Check className="h-3.5 w-3.5" />
                  Apply {r.changes.length} change{r.changes.length === 1 ? "" : "s"}
                </button>
                <button
                  type="button"
                  onClick={onDiscard}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300 transition-colors hover:bg-slate-800"
                >
                  <X className="h-3.5 w-3.5" />
                  Discard
                </button>
              </div>
            ))}
        </div>
      )}
    </div>
  );
}

function StatusPill({ run }: { run: AgentRun }) {
  const base = "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold";
  if (run.status === "running")
    return (
      <span className={twMerge(base, "bg-blue-500/15 text-blue-300")}>
        <Loader2 className="h-3 w-3 animate-spin" /> Running
      </span>
    );
  if (run.status === "error") return <span className={twMerge(base, "bg-red-500/15 text-red-300")}>Failed</span>;
  return run.result?.goalMet ? (
    <span className={twMerge(base, "bg-emerald-500/15 text-emerald-300")}>
      <CheckCircle2 className="h-3 w-3" /> Goal met
    </span>
  ) : (
    <span className={twMerge(base, "bg-amber-500/15 text-amber-300")}>Goal not met</span>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md bg-slate-800/60 px-1.5 py-1">
      <p className="text-slate-500">{label}</p>
      <p className="truncate font-semibold text-slate-200" title={value}>
        {value}
      </p>
    </div>
  );
}

// ---------------------------------------------------------------- optimizer composer

function OptimizeComposer({
  defaultTarget,
  onRun,
  onCancel,
}: {
  defaultTarget: number;
  onRun: (goal: { targetRps: number; maxP95Ms?: number }) => void;
  onCancel: () => void;
}) {
  const [target, setTarget] = useState(String(defaultTarget));
  const [p95, setP95] = useState("");
  const t = Number(target);
  const valid = Number.isFinite(t) && t >= 1;
  const presets = [1_000, 10_000, 50_000, 100_000];

  return (
    <div className="space-y-2.5 rounded-xl border border-violet-500/30 bg-violet-500/5 p-3 animate-in fade-in slide-in-from-bottom-2 duration-200">
      <div className="flex items-center justify-between">
        <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-violet-200">
          <Wand2 className="h-3.5 w-3.5" /> Optimize for load
        </span>
        <button type="button" onClick={onCancel} className="text-slate-500 hover:text-slate-300" aria-label="Close optimizer">
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      <div className="flex flex-wrap gap-1">
        {presets.map((p) => (
          <button
            key={p}
            type="button"
            onClick={() => setTarget(String(p))}
            className={twMerge(
              "rounded-md border px-2 py-0.5 text-[11px] transition-colors",
              Number(target) === p
                ? "border-violet-400/60 bg-violet-500/20 text-violet-100"
                : "border-slate-700 text-slate-400 hover:text-slate-200"
            )}
          >
            {p >= 1000 ? `${p / 1000}k` : p} RPS
          </button>
        ))}
      </div>
      <div className="grid grid-cols-2 gap-2">
        <label className="text-[10px] text-slate-500">
          Target RPS
          <input
            type="number"
            min={1}
            value={target}
            onChange={(e) => setTarget(e.target.value)}
            className="mt-0.5 h-8 w-full rounded-md border border-slate-700 bg-slate-950 px-2 text-xs text-slate-100 focus:border-violet-400/60 focus:outline-none"
          />
        </label>
        <label className="text-[10px] text-slate-500">
          Max p95 ms (optional)
          <input
            type="number"
            min={1}
            value={p95}
            placeholder="any"
            onChange={(e) => setP95(e.target.value)}
            className="mt-0.5 h-8 w-full rounded-md border border-slate-700 bg-slate-950 px-2 text-xs text-slate-100 placeholder:text-slate-600 focus:border-violet-400/60 focus:outline-none"
          />
        </label>
      </div>
      <button
        type="button"
        disabled={!valid}
        onClick={() => onRun({ targetRps: Math.round(t), maxP95Ms: Number(p95) > 0 ? Math.round(Number(p95)) : undefined })}
        className="w-full rounded-lg bg-violet-600 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-violet-500 disabled:opacity-50"
      >
        Run performance agent
      </button>
      <p className="text-[10px] leading-snug text-slate-500">
        The agent simulates, edits the design and re-simulates until the goal is met. You review the changes before anything is saved.
      </p>
    </div>
  );
}

// ---------------------------------------------------------------- panel

export function ArchitectPanel(props: ArchitectPanelProps) {
  const {
    messages,
    isChatting,
    chatInput,
    onChatInputChange,
    onSubmit,
    chatMode,
    onChatModeChange,
    tokensExhausted,
    hasArchitecture,
    currentMaxRps,
    isOptimizing,
    isSimulating,
    listRef,
  } = props;
  const [showOptimizer, setShowOptimizer] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    if (!hasArchitecture) setShowOptimizer(false);
  }, [hasArchitecture]);

  const latestDesignId = useMemo(
    () => [...messages].reverse().find((m) => m.design)?.id,
    [messages]
  );
  const busy = isChatting || isOptimizing;

  return (
    <div className="flex h-full min-h-[28rem] flex-col overflow-hidden rounded-xl border border-slate-800/50 bg-slate-900/50 shadow-2xl backdrop-blur-xl">
      {/* Header */}
      <div className="flex items-center justify-between gap-2 border-b border-slate-800/60 px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <div className="rounded-lg bg-blue-500/10 p-1.5">
            <MessageSquare className="h-4 w-4 text-blue-400" />
          </div>
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold text-slate-100">AI System Architect</p>
            <p className="truncate text-[11px] text-slate-500">
              {chatMode === "generate" ? "Design or change a system" : "Ask about risks and trade-offs"}
            </p>
          </div>
        </div>
        <div className="flex shrink-0 rounded-lg bg-slate-950/70 p-0.5 text-[11px]" role="tablist" aria-label="Chat mode">
          {(["generate", "evaluate"] as const).map((m) => (
            <button
              key={m}
              type="button"
              role="tab"
              aria-selected={chatMode === m}
              onClick={() => onChatModeChange(m)}
              className={twMerge(
                "rounded-md px-2 py-1 font-medium transition-colors",
                chatMode === m ? "bg-slate-800 text-slate-100 shadow" : "text-slate-500 hover:text-slate-300"
              )}
            >
              {m === "generate" ? "Design" : "Review"}
            </button>
          ))}
        </div>
      </div>

      {/* Messages */}
      <div ref={listRef} className="custom-scrollbar flex-1 space-y-3 overflow-y-auto px-3 py-3">
        {messages.length === 0 && (
          <div className="flex h-full flex-col items-center justify-center gap-3 px-2 text-center">
            <div className="rounded-2xl bg-gradient-to-br from-blue-500/20 to-violet-500/20 p-3">
              <Sparkles className="h-6 w-6 text-blue-300" />
            </div>
            <div>
              <p className="text-sm font-semibold text-slate-200">What are we building?</p>
              <p className="mt-1 text-xs text-slate-500">Describe a system and get an architecture you can simulate, optimize and export.</p>
            </div>
            <div className="flex w-full flex-col gap-1.5">
              {SUGGESTIONS.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => onChatInputChange(s)}
                  className="rounded-lg border border-slate-800 bg-slate-950/50 px-3 py-2 text-left text-xs text-slate-300 transition-all hover:border-blue-500/40 hover:bg-blue-500/5 hover:text-slate-100"
                >
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}

        {messages.map((msg) => {
          const isAssistant = msg.role === "assistant";
          if (!isAssistant) {
            return (
              <div key={msg.id} className="flex justify-end animate-in fade-in slide-in-from-bottom-1 duration-200">
                <div className="max-w-[88%] rounded-2xl rounded-br-md bg-blue-600/90 px-3 py-2 text-sm text-white shadow-lg shadow-blue-950/30">
                  <p className="whitespace-pre-wrap leading-relaxed">{msg.content}</p>
                </div>
              </div>
            );
          }
          return (
            <div key={msg.id} className="flex gap-2 animate-in fade-in slide-in-from-bottom-1 duration-200">
              <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-blue-500 to-violet-500 text-white shadow">
                {msg.agent ? <Bot className="h-3.5 w-3.5" /> : <Sparkles className="h-3.5 w-3.5" />}
              </div>
              <div className="min-w-0 flex-1 rounded-2xl rounded-tl-md border border-slate-800 bg-slate-900/80 px-3 py-2.5 text-sm text-slate-200">
                {msg.agent ? (
                  <AgentRunCard
                    run={msg.agent}
                    onApply={() => props.onApplyAgentRun(msg.id)}
                    onDiscard={() => props.onDiscardAgentRun(msg.id)}
                  />
                ) : msg.design ? (
                  <DesignResultCard
                    data={msg.design}
                    isLatest={msg.id === latestDesignId}
                    onFocusComponent={props.onFocusComponent}
                    onSimulate={props.onSimulate}
                    onReview={props.onReview}
                    onOpenOptimizer={() => setShowOptimizer(true)}
                    isSimulating={isSimulating}
                  />
                ) : (
                  <MiniMarkdown text={msg.content} />
                )}
                <p className="mt-1.5 text-[10px] text-slate-600" suppressHydrationWarning>
                  {formatTime(msg.timestamp)}
                </p>
              </div>
            </div>
          );
        })}

        {isChatting && (
          <div className="flex items-center gap-2 pl-8 text-xs text-slate-500">
            <span className="flex gap-1">
              <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-slate-500 [animation-delay:-0.3s]" />
              <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-slate-500 [animation-delay:-0.15s]" />
              <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-slate-500" />
            </span>
            {chatMode === "generate" ? "Designing, validating and checking the graph…" : "Reviewing the design…"}
          </div>
        )}
      </div>

      {/* Composer */}
      <div className="space-y-2 border-t border-slate-800/60 p-3">
        {showOptimizer && hasArchitecture && (
          <OptimizeComposer
            defaultTarget={niceTarget(currentMaxRps)}
            onCancel={() => setShowOptimizer(false)}
            onRun={(goal) => {
              setShowOptimizer(false);
              props.onOptimize(goal);
            }}
          />
        )}
        <form ref={formRef} onSubmit={onSubmit} className="relative">
          <Textarea
            value={chatInput}
            onChange={(e) => onChatInputChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                if (chatInput.trim() && !busy && !tokensExhausted) formRef.current?.requestSubmit();
              }
            }}
            rows={3}
            placeholder={
              tokensExhausted
                ? "Token limit reached. Please support the project to continue..."
                : chatMode === "generate"
                ? hasArchitecture
                  ? "Change the design, e.g. “add a search service”…"
                  : "Describe the system you need..."
                : "Ask for feedback, risks, or improvements..."
            }
            disabled={busy || tokensExhausted}
            className={twMerge(
              "resize-none rounded-xl border-slate-800 bg-slate-950/60 pb-10 pr-3 text-sm text-slate-200 placeholder:text-slate-600 focus:border-blue-500/50 focus:ring-blue-500/20",
              tokensExhausted && "cursor-not-allowed opacity-50"
            )}
          />
          <div className="absolute inset-x-2 bottom-2 flex items-center justify-between">
            <div className="flex items-center gap-1">
              {hasArchitecture && (
                <button
                  type="button"
                  onClick={() => setShowOptimizer((x) => !x)}
                  disabled={busy}
                  title="Optimize this design for a load goal"
                  className={twMerge(
                    "inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] transition-colors disabled:opacity-50",
                    showOptimizer ? "bg-violet-500/20 text-violet-200" : "text-slate-500 hover:bg-slate-800 hover:text-slate-300"
                  )}
                >
                  <Wand2 className="h-3.5 w-3.5" /> Optimize
                </button>
              )}
              <span className="hidden text-[10px] text-slate-600 xl:inline">Shift+Enter for newline</span>
            </div>
            <button
              type="submit"
              disabled={busy || !chatInput.trim() || tokensExhausted}
              aria-label="Send"
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-blue-600 text-white transition-all hover:bg-blue-500 disabled:bg-slate-800 disabled:text-slate-600"
            >
              {isChatting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
