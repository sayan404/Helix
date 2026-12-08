import { NextRequest, NextResponse } from "next/server";
import { generateServiceCode } from "@/lib/ai/gemini-client";
import { getCurrentUser } from "@/lib/auth/get-user";
import { db, schema } from "@/lib/db/drizzle";
import { and, eq } from "drizzle-orm";
import { monitorApiRoute } from "@/lib/monitoring/api-monitoring";
import * as Sentry from "@sentry/nextjs";
import { getUserTokenQuota } from "@/lib/utils/token-quota";
import {
  buildServiceContext,
  renderServiceContext,
  type ContextArchitecture,
} from "@/lib/ai/service-context";

export const dynamic = 'force-dynamic';

/** Services generated in parallel within one streamed request. */
const CODEGEN_CONCURRENCY = 3;

export async function POST(request: NextRequest) {
  return monitorApiRoute(
    { route: "/api/generate-code", method: "POST", request },
    async () => {
      try {
        const url = new URL(request.url);
        const isStream = url.searchParams.get("stream") === "1";

        const body = await request.json();
        const {
          serviceName,
          serviceType,
          technology,
          serviceId,
          architectureId,
          services,
          architecture: clientArchitecture,
        }: {
          serviceName?: string;
          serviceType?: string;
          technology?: string;
          serviceId?: string;
          architectureId?: number | string | null;
          services?: Array<{
            serviceName: string;
            serviceType: string;
            technology?: string;
            serviceId?: string;
          }>;
          /** Used for context only when the architecture is not saved yet. */
          architecture?: ContextArchitecture;
        } = body || {};

        if (
          (!serviceName || !serviceType) &&
          (!Array.isArray(services) || services.length === 0)
        ) {
          return NextResponse.json(
            { error: "Service name and type are required" },
            { status: 400 }
          );
        }

        // Get current user
        const user = await getCurrentUser();
        if (!user) {
          return NextResponse.json(
            { error: "Authentication required" },
            { status: 401 }
          );
        }

        if (!db) {
          return NextResponse.json(
            { error: "Database connection unavailable" },
            { status: 503 }
          );
        }

        const quota = await getUserTokenQuota(user.id);
        if (quota.tokensLeft <= 0) {
          return NextResponse.json(
            {
              error: "Token limit reached",
              redirect: "/support-my-work",
              quota,
            },
            { status: 403 }
          );
        }

        const archIdNum =
          typeof architectureId === "number"
            ? architectureId
            : architectureId
            ? parseInt(architectureId)
            : null;

        // Design context: prefer the saved (owned) architecture, which carries
        // endpoint + workflow docs; fall back to the client's unsaved copy.
        let contextArch: ContextArchitecture | null = null;
        if (archIdNum) {
          const [row] = await db
            .select()
            .from(schema.architectures)
            .where(
              and(
                eq(schema.architectures.id, archIdNum),
                eq(schema.architectures.userId, user.id)
              )
            )
            .limit(1);
          if (row) {
            contextArch = {
              services: (row.services as ContextArchitecture["services"]) || [],
              connections:
                (row.connections as ContextArchitecture["connections"]) || [],
              summary: row.summary ?? undefined,
              product_description: row.productDescription ?? undefined,
              workflow_documentation:
                (row.workflowDocumentation as ContextArchitecture["workflow_documentation"]) ??
                undefined,
            };
          }
        }
        if (
          !contextArch &&
          clientArchitecture &&
          Array.isArray(clientArchitecture.services) &&
          Array.isArray(clientArchitecture.connections)
        ) {
          contextArch = clientArchitecture;
        }

        const contextFor = (svc: { serviceId?: string; serviceName: string }) => {
          if (!contextArch) return undefined;
          try {
            const ctx = buildServiceContext(contextArch, {
              id: svc.serviceId,
              name: svc.serviceName,
            });
            return ctx ? renderServiceContext(ctx) : undefined;
          } catch (e) {
            // Malformed context must never block generation.
            console.warn("[generate-code] Could not build service context:", e);
            return undefined;
          }
        };

        const persistResult = async (
          svcName: string,
          result: Awaited<ReturnType<typeof generateServiceCode>>
        ) => {
          // Track token usage
          await db!.insert(schema.tokenUsage).values({
            userId: user.id,
            operation: "code_generation",
            inputTokens: result.tokenUsage.inputTokens,
            outputTokens: result.tokenUsage.outputTokens,
            totalTokens: result.tokenUsage.totalTokens,
            architectureId: archIdNum,
          });

          // Persist generated code into DB if architectureId is provided and belongs to user
          if (archIdNum) {
            const arch = await db!
              .select({ id: schema.architectures.id })
              .from(schema.architectures)
              .where(
                and(
                  eq(schema.architectures.id, archIdNum),
                  eq(schema.architectures.userId, user.id)
                )
              )
              .limit(1);

            if (arch.length) {
              await db!
                .insert(schema.codeTemplates)
                .values({
                  userId: user.id,
                  architectureId: archIdNum,
                  serviceName: svcName,
                  files: result.files || {},
                  updatedAt: new Date(),
                })
                .onConflictDoUpdate({
                  target: [
                    schema.codeTemplates.architectureId,
                    schema.codeTemplates.serviceName,
                  ],
                  set: {
                    files: result.files || {},
                    updatedAt: new Date(),
                  },
                });
            }
          }
        };

        // STREAM MODE (single request, progress + per-service results)
        if (isStream) {
          const encoder = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
              let closed = false;
              const send = (event: string, data: any) => {
                if (closed) return;
                try {
                  controller.enqueue(
                    encoder.encode(
                      `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
                    )
                  );
                } catch {
                  // Client went away; keep generating so results are saved.
                  closed = true;
                }
              };

              const list =
                Array.isArray(services) && services.length
                  ? services
                  : [
                      {
                        serviceName: serviceName as string,
                        serviceType: serviceType as string,
                        technology,
                        serviceId,
                      },
                    ];

              send("start", {
                total: list.length,
                services: list.map((s) => s.serviceName),
              });

              // A few services at a time: one-by-one made large designs take
              // many minutes before most of the code appeared.
              const runOne = async (i: number) => {
                const svc = list[i];
                send("service_start", {
                  index: i + 1,
                  total: list.length,
                  serviceName: svc.serviceName,
                });

                try {
                  const result = await generateServiceCode(
                    svc.serviceName,
                    svc.serviceType,
                    svc.technology,
                    contextFor(svc)
                  );
                  await persistResult(svc.serviceName, result);

                  send("service_complete", {
                    index: i + 1,
                    total: list.length,
                    service_name: svc.serviceName,
                    files: result.files || {},
                  });
                } catch (error) {
                  const anyErr = error as any;
                  if (anyErr?.name === "AIServiceUnavailableError") {
                    send("service_error", {
                      index: i + 1,
                      total: list.length,
                      serviceName: svc.serviceName,
                      status: 503,
                      kind: "MODEL_OVERLOADED",
                      retryAfterSec:
                        typeof anyErr?.retryAfterSec === "number"
                          ? anyErr.retryAfterSec
                          : 5,
                      error:
                        anyErr?.message ||
                        "The AI model is overloaded. Please try again later.",
                    });
                  } else {
                    send("service_error", {
                      index: i + 1,
                      total: list.length,
                      serviceName: svc.serviceName,
                      status: 500,
                      error:
                        typeof anyErr?.message === "string" && /too long/i.test(anyErr.message)
                          ? anyErr.message
                          : "Failed to generate code",
                    });
                  }
                }
              };
              let next = 0;
              await Promise.all(
                Array.from(
                  { length: Math.min(CODEGEN_CONCURRENCY, list.length) },
                  async () => {
                    while (next < list.length) await runOne(next++);
                  }
                )
              );

              send("done", { ok: true });
              if (!closed) controller.close();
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

        // NON-STREAM MODE (backwards compatible: one service per request)
        const result = await generateServiceCode(
          serviceName as string,
          serviceType as string,
          technology,
          contextFor({ serviceId, serviceName: serviceName as string })
        );
        await persistResult(serviceName as string, result);

        return NextResponse.json({
          service_name: serviceName,
          files: result.files || {},
        });
      } catch (error) {
        console.error("Error in generate-code API:", error);
        Sentry.captureException(error);

        // If the upstream AI provider is overloaded, surface a proper 503 so the UI can react.
        const anyErr = error as any;
        if (anyErr?.name === "AIServiceUnavailableError") {
          const retryAfterSec =
            typeof anyErr?.retryAfterSec === "number"
              ? anyErr.retryAfterSec
              : 5;
          return NextResponse.json(
            {
              error:
                anyErr?.message ||
                "The AI model is overloaded. Please try again later.",
              kind: "MODEL_OVERLOADED",
              retryAfterSec,
            },
            { status: 503 }
          );
        }

        return NextResponse.json(
          { error: "Failed to generate code" },
          { status: 500 }
        );
      }
    }
  );
}
