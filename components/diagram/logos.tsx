"use client";

import React, { useEffect, useRef, useState } from "react";
import { Ban, Loader2, Search, Sparkles, Upload } from "lucide-react";
import { twMerge } from "tailwind-merge";

/**
 * Component logos. A node's `logo` is:
 *   undefined     -> automatic, from its technology ("Redis Cluster" -> Redis)
 *   "si:<slug>"   -> a brand logo the user picked
 *   "data:image/" -> a logo the user uploaded (normalized to a small PNG)
 *   "none"        -> no logo, the role icon
 */

export const LOGO_NONE = "none";
const UPLOAD_PX = 96;
const UPLOAD_MAX_BYTES = 2 * 1024 * 1024;

export const logoUrl = (slug: string) => `/api/logos/${encodeURIComponent(slug)}`;

// --- automatic logos: one batched request for all technologies on screen ---

const resolved = new Map<string, string | null>();
const waiting = new Map<string, Array<(slug: string | null) => void>>();
let timer: ReturnType<typeof setTimeout> | null = null;

function flush() {
  timer = null;
  const batch = Array.from(waiting.entries());
  waiting.clear();
  const techs = batch.map(([t]) => t);
  fetch(`/api/logos?resolve=${encodeURIComponent(JSON.stringify(techs))}`)
    .then((r) => (r.ok ? r.json() : { results: {} }))
    .catch(() => ({ results: {} }))
    .then((data: { results?: Record<string, string | null> }) => {
      for (const [tech, cbs] of batch) {
        const slug = data.results?.[tech] ?? null;
        resolved.set(tech, slug);
        cbs.forEach((cb) => cb(slug));
      }
    });
}

function resolveTech(tech: string, cb: (slug: string | null) => void) {
  if (resolved.has(tech)) return cb(resolved.get(tech)!);
  const list = waiting.get(tech);
  if (list) list.push(cb);
  else waiting.set(tech, [cb]);
  if (!timer) timer = setTimeout(flush, 30);
}

/** Brand slug for a technology string, or null (also while unknown). */
export function useAutoLogo(technology: string | undefined, enabled = true): string | null {
  const tech = (technology || "").trim();
  const [slug, setSlug] = useState<string | null>(() => (tech ? resolved.get(tech) ?? null : null));
  useEffect(() => {
    if (!enabled || !tech || /^pending/i.test(tech)) return setSlug(null);
    let live = true;
    resolveTech(tech, (s) => live && setSlug(s));
    return () => {
      live = false;
    };
  }, [tech, enabled]);
  return slug;
}

/** The image to show for a node, or null for the role icon. */
export function useNodeLogoSrc(logo: string | undefined, technology: string | undefined): string | null {
  const auto = useAutoLogo(technology, !logo);
  if (logo === LOGO_NONE) return null;
  if (logo?.startsWith("data:image/")) return logo;
  if (logo?.startsWith("si:")) return logoUrl(logo.slice(3));
  return auto ? logoUrl(auto) : null;
}

/** Logo on a white tile (brand colours read in both themes), or the fallback. */
export function LogoTile({
  src,
  fallback,
  className,
}: {
  src: string | null;
  fallback: React.ReactNode;
  className?: string;
}) {
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [src]);
  if (!src || broken) return <>{fallback}</>;
  return (
    <span
      className={twMerge(
        "flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-white p-1 shadow-sm ring-1 ring-black/5",
        className
      )}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={src} alt="" className="h-full w-full object-contain" draggable={false} onError={() => setBroken(true)} />
    </span>
  );
}

/**
 * Any image the user picks becomes a small PNG data URL: bounded size, and an
 * uploaded SVG is rasterized so none of its markup is ever kept or rendered.
 */
export async function normalizeUploadedLogo(file: File): Promise<string> {
  if (!file.type.startsWith("image/")) throw new Error("Choose an image file (PNG, SVG, JPG, WebP).");
  if (file.size > UPLOAD_MAX_BYTES) throw new Error("Logo files can be up to 2 MB.");
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("That image could not be read."));
      el.src = url;
    });
    const w = img.naturalWidth || UPLOAD_PX;
    const h = img.naturalHeight || UPLOAD_PX;
    // Shrink rasters to the tile; render vectors at tile size, never at their
    // (often tiny) intrinsic size.
    const fit = UPLOAD_PX / Math.max(w, h);
    const scale = file.type === "image/svg+xml" ? fit : Math.min(1, fit);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("This browser cannot process images.");
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png");
  } finally {
    URL.revokeObjectURL(url);
  }
}

interface BrandHit {
  slug: string;
  title: string;
}

/**
 * Choose a node's logo: automatic, a brand from ~3,500 logos, an upload, or
 * none. Calls onChange with the new `logo` value (undefined = automatic).
 */
export function LogoPicker({
  value,
  technology,
  onChange,
}: {
  value: string | undefined;
  technology: string | undefined;
  onChange: (logo: string | undefined) => void;
}) {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<BrandHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const current = useNodeLogoSrc(value, technology);
  const auto = useAutoLogo(technology);

  useEffect(() => {
    const q = query.trim();
    if (!q) return setHits([]);
    let live = true;
    setSearching(true);
    const t = setTimeout(() => {
      fetch(`/api/logos?q=${encodeURIComponent(q)}`)
        .then((r) => (r.ok ? r.json() : { icons: [] }))
        .then((d: { icons?: BrandHit[] }) => live && setHits(d.icons || []))
        .catch(() => live && setHits([]))
        .finally(() => live && setSearching(false));
    }, 180);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [query]);

  const mode = !value ? "auto" : value === LOGO_NONE ? "none" : value.startsWith("data:") ? "upload" : "brand";

  const chip = (active: boolean) =>
    twMerge(
      "flex items-center gap-1 rounded-md border px-2 py-1 text-xs transition-colors",
      active
        ? "border-indigo-500 bg-indigo-50 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300"
        : "border-gray-300 text-gray-600 hover:border-indigo-400 dark:border-gray-600 dark:text-gray-300"
    );

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-3">
        <LogoTile
          src={current}
          className="h-10 w-10"
          fallback={
            <span className="flex h-10 w-10 items-center justify-center rounded-md border border-dashed border-gray-300 text-[10px] text-gray-400 dark:border-gray-600">
              icon
            </span>
          }
        />
        <div className="flex flex-wrap gap-1.5">
          <button type="button" className={chip(mode === "auto")} onClick={() => onChange(undefined)} title={auto ? `Detected from technology` : "Nothing detected from the technology yet"}>
            <Sparkles className="h-3 w-3" /> Auto
          </button>
          <button type="button" className={chip(mode === "upload")} onClick={() => fileRef.current?.click()}>
            <Upload className="h-3 w-3" /> Upload
          </button>
          <button type="button" className={chip(mode === "none")} onClick={() => onChange(LOGO_NONE)}>
            <Ban className="h-3 w-3" /> None
          </button>
        </div>
        <input
          ref={fileRef}
          type="file"
          accept="image/png,image/svg+xml,image/jpeg,image/webp,image/gif"
          className="hidden"
          onChange={async (e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (!file) return;
            setError(null);
            try {
              onChange(await normalizeUploadedLogo(file));
            } catch (err) {
              setError((err as Error).message);
            }
          }}
        />
      </div>

      <div className="flex items-center gap-2 rounded-md border border-gray-300 px-2 py-1.5 dark:border-gray-600">
        {searching ? <Loader2 className="h-3.5 w-3.5 animate-spin text-gray-400" /> : <Search className="h-3.5 w-3.5 text-gray-400" />}
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search 3,500 brand logos"
          className="w-full bg-transparent text-xs text-gray-800 placeholder:text-gray-400 focus:outline-none dark:text-gray-100"
        />
      </div>
      {hits.length > 0 && (
        <div className="grid max-h-40 grid-cols-6 gap-1.5 overflow-y-auto custom-scrollbar">
          {hits.map((h) => (
            <button
              key={h.slug}
              type="button"
              title={h.title}
              onClick={() => onChange(`si:${h.slug}`)}
              className={twMerge(
                "flex aspect-square items-center justify-center rounded-md bg-white p-1.5 ring-1 ring-black/10 transition hover:ring-2 hover:ring-indigo-400",
                value === `si:${h.slug}` && "ring-2 ring-indigo-500"
              )}
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={logoUrl(h.slug)} alt={h.title} className="h-full w-full object-contain" loading="lazy" />
            </button>
          ))}
        </div>
      )}
      {query.trim() && !searching && !hits.length && (
        <p className="text-xs text-gray-400">No brand logo matches. Upload one instead.</p>
      )}
      {error && <p className="text-xs text-red-500">{error}</p>}
    </div>
  );
}
