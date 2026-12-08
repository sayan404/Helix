import { NextRequest, NextResponse } from "next/server";
import { resolveBrand, searchBrands } from "@/lib/logos/brand-logos";

/**
 * GET ?q=post            -> { icons: [{ slug, title, hex }] }   (logo picker)
 * GET ?resolve=["Redis"] -> { results: { "Redis": "redis" } }   (auto logos)
 * Public brand data, no user data: no auth, cacheable.
 */
export async function GET(request: NextRequest) {
  const q = request.nextUrl.searchParams.get("q");
  const resolve = request.nextUrl.searchParams.get("resolve");

  if (resolve != null) {
    let list: unknown;
    try {
      list = JSON.parse(resolve);
    } catch {
      return NextResponse.json({ error: "resolve must be a JSON array of strings" }, { status: 400 });
    }
    if (!Array.isArray(list)) {
      return NextResponse.json({ error: "resolve must be a JSON array of strings" }, { status: 400 });
    }
    const results: Record<string, string | null> = {};
    for (const t of list.slice(0, 100)) {
      if (typeof t === "string") results[t] = resolveBrand(t);
    }
    return NextResponse.json(
      { results },
      { headers: { "Cache-Control": "public, max-age=86400" } }
    );
  }

  return NextResponse.json(
    { icons: searchBrands((q || "").slice(0, 60)) },
    { headers: { "Cache-Control": "public, max-age=86400" } }
  );
}
