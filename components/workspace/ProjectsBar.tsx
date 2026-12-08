"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { ChevronUp, Clock, FolderOpen, Loader2, MessageSquarePlus, Network, Search, Server } from "lucide-react";
import { twMerge } from "tailwind-merge";
import type { ArchitectureBlueprint } from "@/lib/types";

interface ProjectsBarProps {
  projects: ArchitectureBlueprint[];
  loading: boolean;
  activeId?: string | number | null;
  onOpen: (project: ArchitectureBlueprint) => void;
  onNewChat: () => void;
}

function relativeDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const days = Math.floor((Date.now() - date.getTime()) / 86_400_000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return `${days} days ago`;
  if (days < 30) return `${Math.floor(days / 7)} weeks ago`;
  if (days < 365) return `${Math.floor(days / 30)} months ago`;
  return date.toLocaleDateString();
}

const titleOf = (p: ArchitectureBlueprint) =>
  (p.prompt || p.summary || "Untitled project").split(/\s+-\s+Iteration:/i)[0];

/**
 * A one-line strip under the chat. Past projects open upward, over the chat,
 * so the conversation keeps all its room.
 */
export function ProjectsBar({ projects, loading, activeId, onOpen, onNewChat }: ProjectsBarProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? projects.filter((p) => titleOf(p).toLowerCase().includes(q)) : projects;
  }, [projects, query]);

  const active = projects.find((p) => String(p.id) === String(activeId ?? ""));

  return (
    <div ref={rootRef} className="relative shrink-0">
      {/* Opens upward, over the chat. */}
      <div
        className={twMerge(
          "absolute inset-x-0 bottom-full z-30 mb-2 origin-bottom overflow-hidden rounded-xl border border-slate-700/60 bg-slate-900/95 shadow-2xl backdrop-blur-xl transition-all duration-200",
          open ? "translate-y-0 scale-100 opacity-100" : "pointer-events-none translate-y-2 scale-[0.98] opacity-0"
        )}
        aria-hidden={!open}
      >
        {projects.length > 4 && (
          <div className="border-b border-slate-800 p-2">
            <div className="flex items-center gap-2 rounded-md bg-slate-950/60 px-2 py-1.5">
              <Search className="h-3.5 w-3.5 text-slate-500" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search projects"
                tabIndex={open ? 0 : -1}
                className="w-full bg-transparent text-xs text-slate-200 placeholder:text-slate-500 focus:outline-none"
              />
            </div>
          </div>
        )}
        <div className="custom-scrollbar max-h-[min(22rem,55vh)] space-y-1 overflow-y-auto p-2">
          {loading && !projects.length ? (
            <div className="flex items-center justify-center gap-2 py-4 text-xs text-slate-500">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Loading projects…
            </div>
          ) : !shown.length ? (
            <div className="py-4 text-center text-xs text-slate-500">
              {query ? "No matching projects" : "No saved projects yet"}
            </div>
          ) : (
            shown.map((p) => {
              const isActive = String(p.id) === String(activeId ?? "");
              return (
                <button
                  key={p.id}
                  type="button"
                  tabIndex={open ? 0 : -1}
                  onClick={() => {
                    onOpen(p);
                    setOpen(false);
                  }}
                  className={twMerge(
                    "group flex w-full flex-col gap-1.5 rounded-lg border px-3 py-2 text-left transition-colors",
                    isActive
                      ? "border-blue-500/50 bg-blue-500/10"
                      : "border-transparent hover:border-slate-700 hover:bg-slate-800/60"
                  )}
                >
                  <span className="line-clamp-2 text-xs font-medium text-slate-200 group-hover:text-blue-300">
                    {titleOf(p)}
                  </span>
                  <span className="flex items-center gap-3 text-[10px] text-slate-500">
                    <span className="flex items-center gap-1">
                      <Clock className="h-3 w-3" />
                      {relativeDate(p.updated_at)}
                    </span>
                    <span className="ml-auto flex items-center gap-1">
                      <Server className="h-3 w-3" />
                      {p.services?.length ?? 0}
                    </span>
                    <span className="flex items-center gap-1">
                      <Network className="h-3 w-3" />
                      {p.connections?.length ?? 0}
                    </span>
                  </span>
                </button>
              );
            })
          )}
        </div>
      </div>

      <div className="flex items-center gap-1.5 rounded-xl border border-slate-800/60 bg-slate-900/60 p-1 backdrop-blur-xl">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="group flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-slate-800/60"
        >
          <FolderOpen className="h-4 w-4 shrink-0 text-blue-400" />
          <span className="text-xs font-semibold text-slate-200">Projects</span>
          <span className="rounded bg-slate-800/70 px-1.5 text-[10px] font-medium text-slate-400">
            {loading && !projects.length ? "…" : projects.length}
          </span>
          {active && (
            <span className="min-w-0 truncate text-[11px] text-slate-500" title={titleOf(active)}>
              · {titleOf(active)}
            </span>
          )}
          <ChevronUp
            className={twMerge(
              "ml-auto h-4 w-4 shrink-0 text-slate-500 transition-transform duration-200 group-hover:text-blue-400",
              !open && "rotate-180"
            )}
          />
        </button>
        <button
          type="button"
          onClick={() => {
            setOpen(false);
            onNewChat();
          }}
          title="Start a new chat"
          className="flex shrink-0 items-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium text-slate-300 hover:bg-blue-500/10 hover:text-blue-400"
        >
          <MessageSquarePlus className="h-4 w-4" />
          New
        </button>
      </div>
    </div>
  );
}
