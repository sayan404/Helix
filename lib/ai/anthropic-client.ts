/**
 * Claude (Anthropic) backend for the AI pipeline.
 *
 * gemini-client.ts stays the single entry point: it routes any model id that
 * starts with "claude-" here, so Gemini and Claude models can be mixed per
 * task (and compared side by side in evals).
 *
 * Credentials: the SDK reads ANTHROPIC_API_KEY (or an `ant auth login`
 * profile) from the environment.
 */
import Anthropic from "@anthropic-ai/sdk";

type BetaMessage = Anthropic.Beta.Messages.BetaMessage;
type BetaMessageParam = Anthropic.Beta.Messages.BetaMessageParam;
type BetaContentBlockParam = Anthropic.Beta.Messages.BetaContentBlockParam;
type BetaTool = Anthropic.Beta.Messages.BetaTool;

export type ClaudeEffort = "low" | "medium" | "high" | "xhigh" | "max";

export interface ClaudeUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export function isClaudeModel(model: string | undefined): boolean {
  return !!model && /^claude-/i.test(model);
}

let client: Anthropic | null = null;
function getClient(): Anthropic {
  // Lazy, so Gemini-only deployments never need Anthropic credentials.
  client ??= new Anthropic();
  return client;
}

// Models that take the server-side refusal fallback: if a safety classifier
// declines, the API re-runs the request on a fallback model in the same call.
const SERVER_FALLBACK_MODELS = new Set([
  "claude-opus-5-5",
  "claude-sonnet-5-5",
  "claude-opus-5",
  "claude-fable-5-1",
  "claude-fable-5-2",
]);

// Keywords Claude's structured outputs do not accept. They are only hints for
// the model here: every response is validated with Zod afterwards anyway.
const UNSUPPORTED_SCHEMA_KEYS = new Set([
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "pattern",
  "minItems",
  "maxItems",
  "uniqueItems",
  "default",
]);

/** Adapt a JSON schema to the subset Claude's structured outputs support. */
export function toClaudeSchema(schema: unknown): Record<string, unknown> {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== "object") return node;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      if (UNSUPPORTED_SCHEMA_KEYS.has(key)) continue;
      out[key] = key === "properties"
        ? Object.fromEntries(Object.entries(value as object).map(([k, v]) => [k, walk(v)]))
        : walk(value);
    }
    if (out.type === "object") out.additionalProperties = false;
    return out;
  };
  return walk(schema) as Record<string, unknown>;
}

function usageOf(message: BetaMessage): ClaudeUsage {
  const u = message.usage;
  const inputTokens =
    (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
  // output_tokens already includes thinking tokens.
  const outputTokens = u.output_tokens || 0;
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
}

function textOf(message: BetaMessage): string {
  return message.content
    .map((b) => (b.type === "text" ? b.text : ""))
    .join("");
}

/**
 * One Messages API call (streamed, so long outputs never hit HTTP timeouts).
 * Throws on refusal or truncation instead of returning partial output.
 */
export async function claudeCall(opts: {
  model: string;
  messages: BetaMessageParam[];
  system?: string;
  jsonSchema?: unknown;
  tools?: BetaTool[];
  effort?: ClaudeEffort;
  maxTokens?: number;
}): Promise<{ message: BetaMessage; text: string; usage: ClaudeUsage }> {
  const fallback = SERVER_FALLBACK_MODELS.has(opts.model);
  const params = {
    model: opts.model,
    max_tokens: opts.maxTokens ?? 32000,
    messages: opts.messages,
    ...(opts.system ? { system: opts.system } : {}),
    ...(opts.tools?.length ? { tools: opts.tools } : {}),
    output_config: {
      effort: opts.effort ?? "medium",
      ...(opts.jsonSchema
        ? { format: { type: "json_schema" as const, schema: toClaudeSchema(opts.jsonSchema) } }
        : {}),
    },
    ...(fallback
      ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const }
      : {}),
  };

  // The SDK already retries 429/5xx/overloaded. Here we only re-issue a turn
  // whose stream dropped or whose tool input could not be parsed.
  let message: BetaMessage | undefined;
  for (let attempt = 1; !message; attempt++) {
    try {
      message = await getClient().beta.messages.stream(params).finalMessage();
    } catch (err) {
      if (err instanceof Anthropic.APIError || attempt >= 2) throw err;
    }
  }

  if (message.stop_reason === "refusal") {
    const category = message.stop_details?.category;
    throw new Error(`Claude declined the request${category ? ` (${category})` : ""}`);
  }
  if (message.stop_reason === "max_tokens") {
    // Callers may retry with a smaller request; the tokens were still spent.
    throw Object.assign(
      new Error(
        `Claude output was cut off at max_tokens (${params.max_tokens}; ` +
          `blocks: ${message.content.map((b) => b.type).join(",") || "none"}; ` +
          `text ${textOf(message).length} chars)`
      ),
      { truncated: true, usage: usageOf(message) }
    );
  }
  return { message, text: textOf(message), usage: usageOf(message) };
}

// ---------------------------------------------------------------------------
// Tool-calling turns for the optimizer agent
// ---------------------------------------------------------------------------

// The agent loop keeps its history in Gemini's Content/Part shape. These are
// the structural pieces of it this adapter reads and writes.
interface Part {
  text?: string;
  functionCall?: { id?: string; name?: string; args?: Record<string, unknown> };
  functionResponse?: { id?: string; name?: string; response?: Record<string, unknown> };
}
interface Content {
  role?: string;
  parts?: Part[];
  /** Claude's own content blocks for this turn, replayed verbatim. */
  claudeContent?: BetaMessage["content"];
}
export interface ToolDecl {
  name?: string;
  description?: string;
  parametersJsonSchema?: unknown;
}

function toClaudeMessages(contents: Content[]): BetaMessageParam[] {
  return contents.map((c): BetaMessageParam => {
    if (c.role === "model") {
      // Replay Claude's turn unchanged (thinking blocks must not be edited).
      if (c.claudeContent) return { role: "assistant", content: c.claudeContent };
      const blocks: BetaContentBlockParam[] = [];
      for (const p of c.parts || []) {
        if (p.text) blocks.push({ type: "text", text: p.text });
        if (p.functionCall?.id && p.functionCall.name) {
          blocks.push({
            type: "tool_use",
            id: p.functionCall.id,
            name: p.functionCall.name,
            input: p.functionCall.args || {},
          });
        }
      }
      return { role: "assistant", content: blocks };
    }
    const results: BetaContentBlockParam[] = [];
    const texts: BetaContentBlockParam[] = [];
    for (const p of c.parts || []) {
      if (p.functionResponse?.id) {
        results.push({
          type: "tool_result",
          tool_use_id: p.functionResponse.id,
          content: JSON.stringify(p.functionResponse.response ?? {}),
        });
      } else if (p.text) {
        texts.push({ type: "text", text: p.text });
      }
    }
    // Tool results go first in a user turn.
    return { role: "user", content: [...results, ...texts] };
  });
}

/**
 * One agent turn on Claude. Tool choice stays "auto": current Claude models
 * reject forced tool use, and the agent loop already re-prompts when a turn
 * has no tool call.
 */
export async function claudeToolTurn(opts: {
  model: string;
  contents: Content[];
  tools: ToolDecl[];
  system?: string;
  effort?: ClaudeEffort;
}) {
  const tools: BetaTool[] = opts.tools.map((t) => ({
    name: t.name || "",
    description: t.description,
    input_schema: (t.parametersJsonSchema as BetaTool["input_schema"]) || { type: "object" },
    // Inputs stream as they are generated; the agent validates every input.
    eager_input_streaming: true,
  }));
  const { message, text, usage } = await claudeCall({
    model: opts.model,
    system: opts.system,
    messages: toClaudeMessages(opts.contents),
    tools,
    effort: opts.effort,
  });

  const calls = message.content.flatMap((b) =>
    b.type === "tool_use"
      ? [{ id: b.id, name: b.name, args: (b.input ?? {}) as Record<string, unknown> }]
      : []
  );
  const content: Content = {
    role: "model",
    parts: [
      ...(text ? [{ text }] : []),
      ...calls.map((call) => ({ functionCall: call })),
    ],
    claudeContent: message.content,
  };
  return { content, calls, text, usage };
}
