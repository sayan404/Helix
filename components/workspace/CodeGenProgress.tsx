"use client";

import { useEffect, useState } from "react";
import { Check, CircleDashed, Loader2, X } from "lucide-react";

export type ServiceGenState = "pending" | "generating" | "done" | "error";

export interface CodeGenProgressState {
  startedAt: number;
  /** Service name -> state, in generation order. */
  services: Record<string, ServiceGenState>;
}

const ICON: Record<ServiceGenState, JSX.Element> = {
  pending: <CircleDashed className="h-3.5 w-3.5 text-slate-500" />,
  generating: <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-400" />,
  done: <Check className="h-3.5 w-3.5 text-emerald-400" />,
  error: <X className="h-3.5 w-3.5 text-red-400" />,
};

const CHIP: Record<ServiceGenState, string> = {
  pending: "border-slate-800 bg-slate-900/40 text-slate-500",
  generating: "border-blue-500/40 bg-blue-500/10 text-blue-200 shadow-[0_0_12px_rgba(59,130,246,0.25)]",
  done: "border-emerald-500/30 bg-emerald-500/10 text-emerald-200",
  error: "border-red-500/40 bg-red-500/10 text-red-200",
};

/** Live per-service progress while boilerplate is being generated. */
export function CodeGenProgress({ progress }: { progress: CodeGenProgressState }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const entries = Object.entries(progress.services);
  const finished = entries.filter(([, s]) => s === "done" || s === "error").length;
  const pct = entries.length ? Math.round((finished / entries.length) * 100) : 0;
  const elapsed = Math.max(0, Math.round((now - progress.startedAt) / 1000));

  return (
    <div className="rounded-xl border border-slate-800 bg-slate-950/50 p-4 animate-in fade-in slide-in-from-top-2 duration-300">
      <div className="flex items-center justify-between text-sm">
        <span className="font-medium text-slate-200">
          Generating code · {finished}/{entries.length} services
        </span>
        <span className="tabular-nums text-xs text-slate-500">
          {Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, "0")}
        </span>
      </div>
      <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-slate-800">
        <div
          className="relative h-full rounded-full bg-gradient-to-r from-blue-500 to-emerald-400 transition-[width] duration-700 ease-out"
          style={{ width: `${Math.max(pct, 4)}%` }}
        >
          <div className="absolute inset-0 animate-pulse bg-white/20" />
        </div>
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        {entries.map(([name, state]) => (
          <span
            key={name}
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-all duration-300 ${CHIP[state]}`}
          >
            {ICON[state]}
            {name}
          </span>
        ))}
      </div>
      <p className="mt-3 text-xs text-slate-500">
        Up to 3 services run at once; each takes about 15–60 seconds. Finished services appear below.
      </p>
    </div>
  );
}
