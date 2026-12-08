"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { guessRole, KIND_LABELS, kindOf, roleLabel, SUGGESTED_ROLES } from "@/lib/roles";
import { getComponentIcon, getThemeStyles, roleVisual } from "./utils/componentHelpers";
import { LogoTile, useNodeLogoSrc } from "./logos";

export interface NewComponent {
  name: string;
  type: string;
  technology: string;
}

/**
 * Add any component by typing what it is ("Supabase", "Temporal", "Stripe",
 * "Checkout service"). The role is guessed and can be changed to anything.
 */
export function AddComponentPopover({ onAdd }: { onAdd: (c: NewComponent) => void }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [technology, setTechnology] = useState("");
  const [role, setRole] = useState("");
  const [roleTouched, setRoleTouched] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const guessed = useMemo(() => guessRole(text || technology), [text, technology]);
  const effectiveRole = roleTouched && role.trim() ? role : guessed;
  // A product name ("Supabase") doubles as the technology; a description
  // ("Checkout service") does not.
  const isDescription = /\b(service|api|worker|app|server|backend|frontend|db|database|queue|cache|store)\b/i.test(text);
  const tech = technology.trim() || (isDescription ? "" : text.trim());
  const kind = kindOf(effectiveRole, tech);
  const visual = roleVisual(effectiveRole, tech);
  const Icon = getComponentIcon(visual.icon);
  const styles = getThemeStyles(visual.colorTheme);
  const logoSrc = useNodeLogoSrc(undefined, tech);

  useEffect(() => {
    if (!open) return;
    setTimeout(() => inputRef.current?.focus(), 0);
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

  const reset = () => {
    setText("");
    setTechnology("");
    setRole("");
    setRoleTouched(false);
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const name = text.trim();
    if (!name) return;
    onAdd({ name, type: effectiveRole, technology: tech });
    reset();
    setOpen(false);
  };

  const field =
    "w-full rounded-md border border-gray-300 bg-white px-2.5 py-1.5 text-sm text-gray-900 placeholder:text-gray-400 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/30 dark:border-gray-600 dark:bg-gray-700 dark:text-white";

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex items-center gap-1.5 rounded-md bg-indigo-600 px-2.5 py-1.5 text-xs font-semibold text-white shadow-sm transition-colors hover:bg-indigo-700"
        title="Add a component: any tool, product or stack"
      >
        <Plus className="h-4 w-4" />
        <span className="hidden sm:inline">Add component</span>
      </button>

      {open && (
        <form
          onSubmit={submit}
          className="absolute left-0 top-full z-[60] mt-2 w-80 space-y-3 rounded-xl border border-gray-200 bg-white p-3 shadow-2xl animate-in fade-in slide-in-from-top-1 duration-150 dark:border-gray-700 dark:bg-gray-800"
        >
          <div>
            <label className="mb-1 block text-xs font-medium text-gray-600 dark:text-gray-300">What is it?</label>
            <input
              ref={inputRef}
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="e.g. Supabase, Temporal, Stripe, Checkout service"
              className={field}
              maxLength={80}
            />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="mb-1 block text-xs font-medium text-gray-600 dark:text-gray-300">Role</label>
              <input
                list="helix-role-suggestions"
                value={roleTouched ? role : guessed}
                onChange={(e) => {
                  setRoleTouched(true);
                  setRole(e.target.value);
                }}
                placeholder="any role"
                className={field}
                maxLength={40}
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-gray-600 dark:text-gray-300">Technology</label>
              <input
                value={technology}
                onChange={(e) => setTechnology(e.target.value)}
                placeholder={tech || "any stack"}
                className={field}
                maxLength={80}
              />
            </div>
          </div>
          <datalist id="helix-role-suggestions">
            {SUGGESTED_ROLES.map((r) => (
              <option key={r} value={r} />
            ))}
          </datalist>

          {text.trim() && (
            <div className="flex items-center gap-2.5 rounded-lg border border-gray-200 bg-gray-50 p-2 dark:border-gray-700 dark:bg-gray-900/50">
              <LogoTile
                src={logoSrc}
                fallback={
                  <div className="rounded-md bg-white/60 p-1.5 ring-1 ring-black/5 dark:bg-black/40 dark:ring-white/10">
                    <Icon className={`h-4 w-4 ${styles.text} ${styles.darkText}`} />
                  </div>
                }
              />
              <div className="min-w-0 text-xs">
                <div className="truncate font-semibold text-gray-800 dark:text-gray-100">{text.trim()}</div>
                <div className="truncate text-gray-500 dark:text-gray-400">
                  {roleLabel(effectiveRole)}
                  {tech ? ` · ${tech}` : ""}
                </div>
                <div className="text-[10px] text-gray-400">Simulated as {KIND_LABELS[kind]}</div>
              </div>
            </div>
          )}

          <button
            type="submit"
            disabled={!text.trim()}
            className="w-full rounded-md bg-indigo-600 py-1.5 text-sm font-semibold text-white transition-colors hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Add to diagram
          </button>
          <p className="text-[10px] leading-snug text-gray-400">
            Connect it by dragging from a handle to another component. Change its logo in the properties panel.
          </p>
        </form>
      )}
    </div>
  );
}
