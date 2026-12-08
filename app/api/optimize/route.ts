import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import * as Sentry from "@sentry/nextjs";
import type { Content, FunctionDeclaration } from "@google/genai";
import { getCurrentUser } from "@/lib/auth/get-user";
import { db, schema } from "@/lib/db/drizzle";
import { monitorApiRoute } from "@/lib/monitoring/api-monitoring";
import { getUserTokenQuota } from "@/lib/utils/token-quota";
import { generateWithTools } from "@/lib/ai/gemini-client";
import {
  runOptimizer,
  type AgentModel,
  type OptimizerEvent,
} from "@/lib/agent/optimizer";
import type { ArchitectureBlueprint } from "@/lib/types";

export const dynamic = "force-dynamic";
// Agent runs make several model calls.
export const maxDuration = 120;

const MAX_TARGET_RPS = 10_000_000;

/**
 * POST /api/optimize  (Server-Sent Events)
 * body: { architecture, architectureId?, targetRps, maxP95Ms? }
 *
 * Streams `start`, `step`, then `done` (proposed design + before/after) or
 * `error`. Nothing is saved: the client applies the proposal explicitly.
 */
export async function POST(request: NextRequest) {
  return monitorApiRoute(
    { route: "/api/optimize", method: "POST", request },
    async () => {
      const body = await request.json().catch(() => null);
      const targetRps = Math.round(Number(body?.targetRps));
      const maxP95Ms = Number(body?.maxP95Ms) > 0 ? Math.round(Number(body.maxP95Ms)) : undefined;

      if (!Number.isFinite(targetRps) || targetRps < 1 || targetRps > MAX_TARGET_RPS) {
        return NextResponse.json(
          { error: `targetRps must be between 1 and ${MAX_TARGET_RPS.toLocaleString("en-US")}` },
          { status: 400 }
        );
      }

      const user = await getCurrentUser();
      if (!user) {
        return NextResponse.json({ error: "Authentication required" }, { status: 401 });
      }
      if (!db) {
        return NextResponse.json({ error: "Database connection unavailable" }, { status: 503 });
      }

      const quota = await getUserTokenQuota(user.id);
      if (quota.tokensLeft <= 0) {
        return NextResponse.json(
          { error: "Token limit reached", redirect: "/support-my-work", quota },
          { status: 403 }
        );
      }

      // Prefer the saved, owned design; fall back to the client's copy
      // (unsaved designs or unsaved whiteboard edits).
      const requestedId = Number(body?.architectureId) || null;
      let archIdNum: number | null = null;
      if (requestedId) {
        const [owned] = await db
          .select({ id: schema.architectures.id })
          .from(schema.architectures)
          .where(and(eq(schema.architectures.id, requestedId), eq(schema.architectures.userId, user.id)))
          .limit(1);
        archIdNum = owned ? owned.id : null;
      }
      let architecture: ArchitectureBlueprint | null =
        body?.architecture && Array.isArray(body.architecture.services) && Array.isArray(body.architecture.connections)
          ? (body.architecture as ArchitectureBlueprint)
          : null;
      if (!architecture && archIdNum) {
        const [row] = await db
          .select()
          .from(schema.architectures)
          .where(and(eq(schema.architectures.id, archIdNum), eq(schema.architectures.userId, user.id)))
          .limit(1);
        if (row) {
          architecture = {
            id: String(row.id),
            prompt: row.prompt,
            services: row.services as ArchitectureBlueprint["services"],
            connections: row.connections as ArchitectureBlueprint["connections"],
            patterns: (row.patterns as string[]) || [],
            scaling_model: row.scalingModel as ArchitectureBlueprint["scaling_model"],
            summary: row.summary || "",
            created_at: row.createdAt.toISOString(),
            updated_at: row.updatedAt.toISOString(),
          };
        }
      }
      if (!architecture || !architecture.services.length) {
        return NextResponse.json({ error: "A design with components is required" }, { status: 400 });
      }
      if (architecture.services.length > 150 || architecture.connections.length > 600) {
        return NextResponse.json({ error: "Design is too large to optimize" }, { status: 413 });
      }

      // Cap the agent's spend at what the user has left.
      const tokenBudget = Math.max(5_000, Math.min(80_000, quota.tokensLeft));

      // Count tokens per model call so partial runs that fail are still billed.
      const spent = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      const model: AgentModel = async ({ contents, tools, system }) => {
        const turn = await generateWithTools({
          contents: contents as Content[],
          functionDeclarations: tools as FunctionDeclaration[],
          systemInstruction: system,
          forceToolCall: true,
        });
        spent.inputTokens += turn.usage.inputTokens;
        spent.outputTokens += turn.usage.outputTokens;
        spent.totalTokens += turn.usage.totalTokens;
        return {
          content: turn.content as any,
          calls: turn.calls as any,
          text: turn.text,
          usage: turn.usage,
        };
      };

      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const send = (event: string, data: unknown) =>
            controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));

          try {
            const result = await runOptimizer({
              architecture: architecture!,
              goal: { targetRps, maxP95Ms },
              model,
              maxSteps: 8,
              tokenBudget,
              onEvent: (e: OptimizerEvent) => send(e.type, e),
            });
            send("done", {
              architecture: result.architecture,
              before: result.before,
              after: result.after,
              goalMet: result.goalMet,
              changes: result.changes,
              summary: result.summary,
              steps: result.steps,
              stopReason: result.stopReason,
              metrics: result.metrics,
              tokens: spent.totalTokens,
            });
          } catch (error) {
            console.error("Error in optimize agent:", error);
            Sentry.captureException(error);
            const anyErr = error as { name?: string; message?: string; retryAfterSec?: number };
            send("error", {
              error:
                anyErr?.name === "AIServiceUnavailableError"
                  ? anyErr.message
                  : "The optimizer failed. Please try again.",
              retryAfterSec: anyErr?.retryAfterSec,
            });
          } finally {
            if (spent.totalTokens > 0) {
              await db!
                .insert(schema.tokenUsage)
                .values({
                  userId: user.id,
                  operation: "architecture_optimization",
                  inputTokens: spent.inputTokens,
                  outputTokens: spent.outputTokens,
                  totalTokens: spent.totalTokens,
                  architectureId: archIdNum,
                })
                .catch((e) => console.error("Failed to record optimizer usage:", e));
            }
            controller.close();
          }
        },
      });

      return new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        },
      });
    }
  );
}
