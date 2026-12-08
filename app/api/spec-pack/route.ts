import { NextRequest } from "next/server";
import archiver from "archiver";
import { PassThrough, Readable } from "stream";
import * as Sentry from "@sentry/nextjs";
import { getCurrentUser } from "@/lib/auth/get-user";
import { monitorApiRoute } from "@/lib/monitoring/api-monitoring";
import { buildSpecPack } from "@/lib/export/spec-pack";
import type { ArchitectureBlueprint, ScalabilityMetrics } from "@/lib/types";

export const dynamic = "force-dynamic";

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

/**
 * POST { architecture, simulation? } -> zip of the design's spec pack
 * (agent instructions, docs, OpenAPI per service). No model calls.
 */
export async function POST(request: NextRequest) {
  return monitorApiRoute(
    { route: "/api/spec-pack", method: "POST", request },
    async () => {
      try {
        const user = await getCurrentUser();
        if (!user) return json({ error: "Authentication required" }, 401);

        const body = (await request.json().catch(() => null)) as {
          architecture?: ArchitectureBlueprint;
          simulation?: ScalabilityMetrics | null;
        } | null;
        const arch = body?.architecture;
        if (!arch || !Array.isArray(arch.services) || !Array.isArray(arch.connections) || !arch.services.length) {
          return json({ error: "A design with at least one component is required" }, 400);
        }
        if (arch.services.length > 150 || arch.connections.length > 600) {
          return json({ error: "Design is too large to export" }, 413);
        }

        const pack = buildSpecPack(arch, { simulation: body?.simulation ?? null });

        const archive = archiver("zip", { zlib: { level: 9 } });
        const pass = new PassThrough();
        archive.on("error", (err) => pass.destroy(err));
        archive.pipe(pass);
        for (const [path, content] of Object.entries(pack.files)) {
          archive.append(content, { name: `${pack.name}/${path}` });
        }
        await archive.finalize();

        return new Response(Readable.toWeb(pass) as unknown as ReadableStream, {
          headers: {
            "Content-Type": "application/zip",
            "Content-Disposition": `attachment; filename="${pack.name}.zip"`,
            "Cache-Control": "no-store",
          },
        });
      } catch (error) {
        console.error("Error exporting spec pack:", error);
        Sentry.captureException(error);
        return json({ error: "Failed to export spec pack" }, 500);
      }
    }
  );
}
