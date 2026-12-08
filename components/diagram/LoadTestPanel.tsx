"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Gauge, Pause, Play, RotateCcw } from "lucide-react";
import { twMerge } from "tailwind-merge";
import type { ScalabilityMetrics } from "@/lib/types";
import { dialMax, metricsAt } from "@/lib/sim/live-load";

/** How long a full ramp from 0 to the end of the dial takes. */
const RAMP_MS = 9000;
/** State updates per second while ramping (the dots animate on their own). */
const TICK_MS = 80;

interface LoadTestPanelProps {
  simulation: ScalabilityMetrics;
  /** Live entry load, or null to show the simulation's own target. */
  rps: number | null;
  onRpsChange: (rps: number | null) => void;
  visible: boolean;
  onToggleVisible: () => void;
}

const fmt = (n: number) => Math.round(n).toLocaleString("en-US");

const pressureTone = (p: number) =>
  p >= 1
    ? "text-red-600 dark:text-red-400"
    : p >= 0.8
    ? "text-orange-600 dark:text-orange-400"
    : p >= 0.6
    ? "text-amber-600 dark:text-amber-300"
    : "text-emerald-600 dark:text-emerald-400";

const pressureAccent = (p: number) =>
  p >= 1 ? "#ef4444" : p >= 0.8 ? "#f97316" : p >= 0.6 ? "#f59e0b" : "#10b981";

/**
 * Traffic dial for the diagram: drag to set the incoming load, or press play
 * to ramp it from zero past capacity and watch the bottleneck give way.
 */
export function LoadTestPanel({
  simulation,
  rps,
  onRpsChange,
  visible,
  onToggleVisible,
}: LoadTestPanelProps) {
  const top = useMemo(() => dialMax(simulation), [simulation]);
  const current = rps ?? simulation.target_rps ?? Math.round(simulation.max_rps * 0.6);
  const live = useMemo(() => metricsAt(simulation, current), [simulation, current]);
  const [playing, setPlaying] = useState(false);
  const fromRef = useRef(0);
  const onChangeRef = useRef(onRpsChange);
  onChangeRef.current = onRpsChange;

  // A new simulation stops any ramp in progress.
  useEffect(() => setPlaying(false), [simulation]);

  useEffect(() => {
    if (!playing) return;
    const from = fromRef.current;
    const total = Math.max(600, (RAMP_MS * (top - from)) / top);
    const start = performance.now();
    let last = 0;
    let raf = 0;
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / total);
      if (now - last >= TICK_MS || t === 1) {
        last = now;
        onChangeRef.current(Math.round(from + (top - from) * t));
      }
      if (t < 1) raf = requestAnimationFrame(tick);
      else setPlaying(false);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, top]);

  const togglePlay = () => {
    if (playing) return setPlaying(false);
    fromRef.current = rps == null || rps >= top ? 0 : rps;
    if (!visible) onToggleVisible();
    setPlaying(true);
  };

  const reset = () => {
    setPlaying(false);
    onRpsChange(null);
  };

  const capacityPct = Math.min(100, (simulation.max_rps / top) * 100);
  const fillPct = Math.min(100, (current / top) * 100);
  const accent = pressureAccent(live.pressure);
  const bn = simulation.bottleneck;

  return (
    <div className="w-72 rounded-lg border border-gray-200 bg-white/90 px-3 py-2.5 text-xs text-gray-600 shadow-sm backdrop-blur-sm dark:border-gray-700 dark:bg-gray-800/90 dark:text-gray-300">
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 font-semibold text-gray-800 dark:text-gray-100">
          <Gauge className="h-3.5 w-3.5" />
          {rps == null ? "Simulated load" : "Live load test"}
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={togglePlay}
            title={playing ? "Pause the ramp" : "Ramp traffic from 0 past capacity"}
            className={twMerge(
              "flex items-center gap-1 rounded-md px-2 py-1 font-semibold transition-colors",
              playing
                ? "bg-red-500/15 text-red-600 hover:bg-red-500/25 dark:text-red-300"
                : "bg-indigo-500/15 text-indigo-700 hover:bg-indigo-500/25 dark:text-indigo-300"
            )}
          >
            {playing ? <Pause className="h-3 w-3" /> : <Play className="h-3 w-3" />}
            {playing ? "Pause" : rps != null && rps >= top ? "Replay" : "Play"}
          </button>
          {rps != null && (
            <button
              type="button"
              onClick={reset}
              title="Back to the simulated target load"
              className="rounded-md p-1 text-gray-500 hover:bg-gray-500/15 hover:text-gray-800 dark:hover:text-gray-100"
            >
              <RotateCcw className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="button"
            onClick={onToggleVisible}
            className="ml-1 text-indigo-600 hover:underline dark:text-indigo-400"
          >
            {visible ? "Hide" : "Show"}
          </button>
        </div>
      </div>

      {visible && (
        <>
          <div className="mt-2 flex items-baseline justify-between">
            <span className="text-xl font-bold tabular-nums text-gray-900 dark:text-white">
              {fmt(current)}
              <span className="ml-1 text-xs font-medium text-gray-500">RPS</span>
            </span>
            <span className={twMerge("font-semibold tabular-nums", pressureTone(live.pressure))}>
              {Math.round(live.pressure * 100)}% of capacity
            </span>
          </div>

          <div className="mt-1 grid grid-cols-3 gap-1 tabular-nums">
            <Stat label="avg" value={`${fmt(live.avgMs)} ms`} />
            <Stat label="p95" value={`${fmt(live.p95Ms)} ms`} warn={live.p95Ms >= 1000} />
            <Stat
              label="success"
              value={`${(live.successRate * 100).toFixed(live.successRate < 0.995 ? 1 : 0)}%`}
              warn={live.successRate < 0.99}
            />
          </div>

          {/* Dial: track fill follows the pressure colour; the tick marks capacity. */}
          <div className="relative mt-3 h-5">
            <div className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 overflow-hidden rounded-full bg-gray-200 dark:bg-gray-700">
              <div
                className="h-full rounded-full transition-[background-color] duration-300"
                style={{ width: `${fillPct}%`, backgroundColor: accent }}
              />
            </div>
            <div
              className="pointer-events-none absolute top-0 h-5 w-0.5 rounded bg-red-500/80"
              style={{ left: `${capacityPct}%` }}
              title={`Capacity: ${fmt(simulation.max_rps)} RPS`}
            />
            <input
              type="range"
              aria-label="Incoming load (requests per second)"
              min={0}
              max={top}
              step={Math.max(1, Math.round(top / 400))}
              value={Math.min(top, current)}
              onChange={(e) => {
                setPlaying(false);
                onRpsChange(Number(e.target.value));
              }}
              className="load-dial absolute inset-0 h-5 w-full cursor-pointer appearance-none bg-transparent"
              style={{ ["--dial-accent" as string]: accent }}
            />
          </div>
          <div className="mt-0.5 flex justify-between text-[10px] text-gray-400">
            <span>0</span>
            <span>capacity {fmt(simulation.max_rps)}</span>
            <span>{fmt(top)}</span>
          </div>

          {bn &&
            (live.saturated ? (
              <div
                key="saturated"
                className="mt-2 rounded-md border border-red-500/40 bg-red-500/10 px-2 py-1.5 text-red-700 animate-in fade-in slide-in-from-top-1 duration-300 dark:text-red-300"
              >
                <div className="flex items-center gap-1 font-semibold">
                  <AlertTriangle className="h-3.5 w-3.5 animate-pulse" />
                  {bn.name} saturated at {fmt(simulation.max_rps)} RPS
                </div>
                <p className="mt-0.5 leading-snug text-red-700/80 dark:text-red-300/80">
                  {bn.on_request_path === false
                    ? "Requests still succeed, but its backlog grows without bound."
                    : `${Math.round((1 - live.successRate) * 100)}% of requests fail or time out.`}{" "}
                  {bn.suggestion}
                </p>
              </div>
            ) : (
              <div key="ok" className="mt-2 leading-snug">
                First to saturate:{" "}
                <span className="font-semibold text-red-600 dark:text-red-400">{bn.name}</span> at{" "}
                {fmt(simulation.max_rps)} RPS
              </div>
            ))}
        </>
      )}
    </div>
  );
}

function Stat({ label, value, warn }: { label: string; value: string; warn?: boolean }) {
  return (
    <div className="rounded bg-gray-500/10 px-1.5 py-1">
      <div className="text-[10px] uppercase tracking-wide text-gray-400">{label}</div>
      <div
        className={twMerge(
          "font-semibold text-gray-800 transition-colors dark:text-gray-100",
          warn && "text-red-600 dark:text-red-400"
        )}
      >
        {value}
      </div>
    </div>
  );
}
