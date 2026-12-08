import { NextRequest } from "next/server";
import { brandSvg } from "@/lib/logos/brand-logos";

/** One brand logo as SVG, in its brand colour. Immutable per slug. */
export async function GET(_request: NextRequest, { params }: { params: { slug: string } }) {
  const slug = (params.slug || "").toLowerCase();
  const svg = /^[a-z0-9]{1,60}$/.test(slug) ? await brandSvg(slug) : null;
  if (!svg) return new Response("Not found", { status: 404 });
  return new Response(svg, {
    headers: {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Cache-Control": "public, max-age=604800, immutable",
      // Served as an image only; nothing in it may run.
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
