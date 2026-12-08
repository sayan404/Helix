import {
  FunctionCallingConfigMode,
  GoogleGenAI,
  type Content,
  type ContentListUnion,
  type FunctionCall,
  type FunctionDeclaration,
  type GenerateContentConfig,
  type GenerateContentResponse,
} from "@google/genai";
import { ArchitectureBlueprint } from "@/lib/types";
import {
  ARCHITECTURE_JSON_SCHEMA,
  CODE_FILES_JSON_SCHEMA,
  CodeFilesSchema,
  PROMPT_ANALYSIS_JSON_SCHEMA,
  PromptAnalysisSchema,
  carryOverReplicas,
  ROLE_PROMPT_HINT,
  withoutLogos,
  checkArchitectureText,
  parseModelJson,
  sanitizeArchitecture,
  type ArchitectureOutput,
  type PromptAnalysis,
} from "@/lib/ai/architecture-schema";
import {
  claudeCall,
  claudeToolTurn,
  isClaudeModel,
  type ClaudeEffort,
} from "@/lib/ai/anthropic-client";

// Created on first use (reads GEMINI_API_KEY), so Claude-only setups need no
// Gemini key.
let gemini: GoogleGenAI | null = null;
function geminiClient(): GoogleGenAI {
  gemini ??= new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  return gemini;
}

// Provider: AI_PROVIDER=anthropic (or "claude") switches the default models
// to Claude. Any call can still name a model from either provider: model ids
// starting with "claude-" go to Anthropic, everything else to Gemini.
export const AI_PROVIDER: "gemini" | "anthropic" = /^(anthropic|claude)$/i.test(
  process.env.AI_PROVIDER || ""
)
  ? "anthropic"
  : "gemini";

// Model routing: a cheap model for light tasks, a stronger one for design.
// Override per deployment without a code change.
const MODELS =
  AI_PROVIDER === "anthropic"
    ? {
        fast: process.env.ANTHROPIC_MODEL_FAST || "claude-haiku-5-5",
        smart: process.env.ANTHROPIC_MODEL_SMART || "claude-sonnet-5-5",
        code:
          process.env.ANTHROPIC_MODEL_CODE ||
          process.env.ANTHROPIC_MODEL_FAST ||
          "claude-haiku-5-5",
      }
    : {
        fast: process.env.GEMINI_MODEL_FAST || "gemini-3.5-flash-lite",
        smart: process.env.GEMINI_MODEL_SMART || "gemini-3.6-flash",
        code:
          process.env.GEMINI_MODEL_CODE ||
          process.env.GEMINI_MODEL_FAST ||
          "gemini-3.5-flash-lite",
      };

/** The models in use (for logs and evals). */
export const AI_MODELS: Readonly<typeof MODELS> = MODELS;

// Claude effort: light tasks run at "low"; design, review and the optimizer at
// ANTHROPIC_EFFORT (default "medium").
const CLAUDE_EFFORT: ClaudeEffort = (
  ["low", "medium", "high", "xhigh", "max"] as const
).includes(process.env.ANTHROPIC_EFFORT as ClaudeEffort)
  ? (process.env.ANTHROPIC_EFFORT as ClaudeEffort)
  : "medium";
function claudeEffortFor(model: string): ClaudeEffort {
  return model === MODELS.fast || model === MODELS.code ? "low" : CLAUDE_EFFORT;
}

// How many times the model may be asked to fix its own invalid output.
const MAX_REPAIR_ATTEMPTS = Math.max(
  0,
  Number(process.env.AI_MAX_REPAIR_ATTEMPTS ?? 1) || 0
);

/**
 * Output cap for one service's code. Includes the model's thinking (Claude
 * Haiku 5.5 always thinks, often ~8K tokens here), so it is roughly 2x the
 * code itself; a runaway answer still fails in about a minute.
 */
const CODE_MAX_OUTPUT_TOKENS = 28000;

class AIServiceUnavailableError extends Error {
  status = 503 as const;
  retryAfterSec?: number;

  constructor(message: string, retryAfterSec?: number) {
    super(message);
    this.name = "AIServiceUnavailableError";
    this.retryAfterSec = retryAfterSec;
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractHttpStatus(err: unknown): number | null {
  if (!err || typeof err !== "object") return null;

  const anyErr = err as any;
  const status = anyErr?.status;
  if (typeof status === "number") return status;

  const code = anyErr?.code;
  if (typeof code === "number" && code >= 100 && code <= 599) return code;

  const msg = typeof anyErr?.message === "string" ? anyErr.message : "";
  const m = msg.match(/(?:got status:|status:)\s*(\d{3})/i);
  if (m?.[1]) return Number(m[1]);

  return null;
}

function isModelOverloaded(err: unknown): boolean {
  const status = extractHttpStatus(err);
  if (status === 503) return true;

  if (!err || typeof err !== "object") return false;
  const anyErr = err as any;
  const msg = `${anyErr?.message || ""}`.toLowerCase();
  return msg.includes("overloaded") || msg.includes("unavailable");
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface ArchitectureValidation {
  /** Design smells found in the final architecture (not blocking). */
  warnings: string[];
  /** How many times the model was asked to repair its output. */
  repairAttempts: number;
  /** Problems the model failed to repair that were fixed by dropping edges. */
  autoFixed: string[];
}

export interface ArchitectureGenerationResult {
  architecture: ArchitectureOutput;
  tokenUsage: TokenUsage;
  validation: ArchitectureValidation;
}

// Estimate token usage (rough approximation: 1 token ≈ 4 characters)
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function emptyUsage(): TokenUsage {
  return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
}

function addUsage(into: TokenUsage, add: TokenUsage): TokenUsage {
  into.inputTokens += add.inputTokens;
  into.outputTokens += add.outputTokens;
  into.totalTokens += add.totalTokens;
  return into;
}

interface ModelCallResult {
  text: string;
  usage: TokenUsage;
  /** Gemini's raw response (absent for Claude models). */
  response?: GenerateContentResponse;
}

/** Gemini-shaped contents (a prompt string or text-only turns) to Claude messages. */
function toClaudeTextMessages(contents: ContentListUnion) {
  if (typeof contents === "string") {
    return [{ role: "user" as const, content: contents }];
  }
  const list = (Array.isArray(contents) ? contents : [contents]) as Content[];
  return list.map((c) => ({
    role: c.role === "model" ? ("assistant" as const) : ("user" as const),
    content: (c.parts || []).map((p) => p.text || "").join(""),
  }));
}

/**
 * One generateContent call with backoff on transient overloads, JSON mode when
 * a schema is given, and token accounting that includes thinking tokens
 * (billed as output but reported separately from candidatesTokenCount).
 */
async function callModel(opts: {
  model: string;
  contents: ContentListUnion;
  jsonSchema?: unknown;
  config?: GenerateContentConfig;
}): Promise<ModelCallResult> {
  if (isClaudeModel(opts.model)) {
    const system = opts.config?.systemInstruction;
    const res = await claudeCall({
      model: opts.model,
      messages: toClaudeTextMessages(opts.contents),
      system: typeof system === "string" ? system : undefined,
      jsonSchema: opts.jsonSchema,
      effort: claudeEffortFor(opts.model),
      maxTokens: opts.config?.maxOutputTokens,
    });
    return { text: res.text, usage: res.usage };
  }

  // Overloads (503) usually clear within seconds; give them ~10s in total.
  const maxAttempts = 4;

  for (let attempt = 1; ; attempt++) {
    try {
      const response = await geminiClient().models.generateContent({
        model: opts.model,
        contents: opts.contents,
        config: opts.jsonSchema
          ? {
              ...opts.config,
              responseMimeType: "application/json",
              responseJsonSchema: opts.jsonSchema,
            }
          : opts.config,
      });

      // Read text parts directly: the .text getter warns on tool-call parts.
      const text =
        response.candidates?.[0]?.content?.parts
          ?.map((p) => p.text || "")
          .join("") ?? "";
      const meta = response.usageMetadata;
      let usage: TokenUsage;
      if (meta) {
        const inputTokens = meta.promptTokenCount || 0;
        const outputTokens =
          (meta.candidatesTokenCount || 0) + (meta.thoughtsTokenCount || 0);
        usage = {
          inputTokens,
          outputTokens,
          totalTokens: inputTokens + outputTokens,
        };
      } else {
        const inputTokens = estimateTokens(
          typeof opts.contents === "string"
            ? opts.contents
            : JSON.stringify(opts.contents)
        );
        const outputTokens = estimateTokens(text);
        usage = {
          inputTokens,
          outputTokens,
          totalTokens: inputTokens + outputTokens,
        };
      }
      return { text, usage, response };
    } catch (e) {
      if (!isModelOverloaded(e) || attempt >= maxAttempts) throw e;
      // Exponential backoff with jitter: ~1.5s, 3s, 6s.
      const base = 1500 * Math.pow(2, attempt - 1);
      await sleep(base + Math.floor(Math.random() * 500));
    }
  }
}

function toServiceError(error: unknown, fallbackMessage: string): Error {
  if (error instanceof AIServiceUnavailableError) return error;
  if (extractHttpStatus(error) === 404) {
    // Usually a retired or misspelled model id: make the fix obvious in logs.
    console.error(
      `[AI] Model not found or retired (${MODELS.fast} / ${MODELS.smart} / ${MODELS.code}). ` +
        `Update the ${AI_PROVIDER === "anthropic" ? "ANTHROPIC" : "GEMINI"}_MODEL_FAST / _SMART / _CODE settings to a model your key can use.`
    );
  }
  if (isModelOverloaded(error)) {
    return new AIServiceUnavailableError(
      "The AI model is overloaded. Please try again in a moment.",
      5
    );
  }
  // Keep the underlying error for logs/evals; routes only expose the message.
  return new Error(fallbackMessage, { cause: error });
}

const DEFAULT_ANALYSIS = (prompt: string): PromptAnalysis =>
  PromptAnalysisSchema.parse({
    component_type: "both",
    rationale: "Default: assuming both frontend and backend needed",
    enhanced_description: prompt,
    architecture_pattern: "microservices",
    pattern_rationale: "Default pattern",
    communication_patterns: ["REST API"],
    scalability_approach: "Horizontal scaling",
    sustainability_considerations: "Standard practices",
    vendor_lock_in_mitigation: "Open-source technologies",
  });

function buildRepairPrompt(problems: string[]): string {
  return `Your previous response has problems that MUST be fixed:
${problems.map((p) => `- ${p}`).join("\n")}

Return the COMPLETE corrected architecture JSON using the same schema.
Keep every part that was already correct unchanged; only fix the problems listed above.
Every connection "source" and "target" must be the "id" of a component in "services".`;
}

export async function generateArchitecture(
  prompt: string,
  existingArchitecture?: ArchitectureBlueprint,
  /** Per-call model override (used by the eval harness to compare models). */
  options: { fastModel?: string; smartModel?: string } = {}
): Promise<ArchitectureGenerationResult> {
  const fastModel = options.fastModel || MODELS.fast;
  const smartModel = options.smartModel || MODELS.smart;
  // Step 1: Analyze the user prompt and determine what components are needed
  const analysisPrompt = `You are a senior system architect. Analyze the following user prompt and determine what type of architecture is needed.

CRITICAL: First, determine if the prompt requires:
- "frontend-only" → If the prompt can be satisfied with just UI components (e.g., "Create a card", "Build a landing page", etc.)
- "backend-only" → If the prompt is about APIs, services, or data processing without UI (e.g., "Create a REST API", "Build a data pipeline", etc.)
- "both" → If the prompt requires both frontend and backend (e.g., "Build a todo app", "Create an e-commerce platform")

Then create an enhanced, comprehensive description that:
1. Identifies the core requirements and use cases
2. Determines the optimal architecture pattern (monolith, microservices, serverless, hybrid, etc.) based on scalability, sustainability, and avoiding vendor lock-in
3. Only includes frontend requirements if needed (frontend-only or both)
4. Only includes backend requirements if needed (backend-only or both)
5. Identifies communication patterns needed between components (only if both frontend and backend are needed)
6. Ensures the architecture is scalable, sustainable, and vendor-agnostic

User Prompt:
${prompt}

Output a JSON object with this structure:
{
  "component_type": "frontend-only|backend-only|both",
  "rationale": "Brief explanation of why this component type was chosen",
  "enhanced_description": "A comprehensive description of the system architecture that explains the best possible architecture both scalability-wise and sustainability-wise with no vendor lock-in",
  "architecture_pattern": "monolith|microservices|serverless|hybrid|layered|event-driven|etc",
  "pattern_rationale": "Brief explanation of why this pattern was chosen",
  "frontend_requirements": ["list of frontend requirements"] (only if component_type is "frontend-only" or "both"),
  "backend_requirements": ["list of backend requirements"] (only if component_type is "backend-only" or "both"),
  "communication_patterns": ["REST API", "GraphQL", "WebSocket", "gRPC", "Event Streaming", etc] (only if component_type is "both", otherwise empty array),
  "scalability_approach": "Description of how the system will scale",
  "sustainability_considerations": "Description of sustainability aspects",
  "vendor_lock_in_mitigation": "How vendor lock-in is avoided"
}

Output ONLY valid JSON, no markdown, no code fences.`;

  const usage = emptyUsage();
  let enhancedDescription: PromptAnalysis;

  try {
    const analysis = await callModel({
      model: fastModel,
      contents: analysisPrompt,
      jsonSchema: PROMPT_ANALYSIS_JSON_SCHEMA,
    });
    // Count these tokens: they were previously dropped from the user's quota.
    addUsage(usage, analysis.usage);
    enhancedDescription = PromptAnalysisSchema.parse(
      parseModelJson(analysis.text)
    );
    if (!enhancedDescription.enhanced_description) {
      enhancedDescription.enhanced_description = prompt;
    }
  } catch (error) {
    // Analysis is an optional enrichment step: degrade quietly and keep going.
    if (isModelOverloaded(error)) {
      console.warn(
        `[AI] Prompt analysis skipped: ${MODELS.fast} is overloaded (503). Using the original prompt.`
      );
    } else {
      console.error("Error analyzing prompt, using original:", error);
    }
    enhancedDescription = DEFAULT_ANALYSIS(prompt);
  }

  const componentType = enhancedDescription.component_type || "both";
  const needsFrontend =
    componentType === "frontend-only" || componentType === "both";
  const needsBackend =
    componentType === "backend-only" || componentType === "both";

  // Step 2: Generate architecture based on component type
  let systemPrompt = `
You are a senior system architect. Your task is to convert the enhanced description into a well-structured system design.
You MUST output only valid JSON. Do not include commentary, markdown, code fences, headings, apologies, or extra text.
CRITICAL OUTPUT CONSTRAINTS (failure if violated):
- Output must be a SINGLE JSON object only (not an array), starting with "{" and ending with "}".
- Do NOT wrap the JSON in \`\`\` fences.
- Do NOT include any text before or after the JSON.
- Do NOT include explanations, notes, or formatting outside JSON.
- Do NOT include additional keys outside the specified schema.
- Other than a architecture JSON, do not output anything else.

Component Type Required: ${componentType}
Rationale: ${enhancedDescription.rationale || ""}

Enhanced Architecture Description:
${enhancedDescription.enhanced_description || prompt}

Architecture Pattern: ${
    enhancedDescription.architecture_pattern || "microservices"
  }
Pattern Rationale: ${enhancedDescription.pattern_rationale || ""}
${
  needsFrontend
    ? `Frontend Requirements: ${JSON.stringify(
        enhancedDescription.frontend_requirements || []
      )}`
    : ""
}
${
  needsBackend
    ? `Backend Requirements: ${JSON.stringify(
        enhancedDescription.backend_requirements || []
      )}`
    : ""
}
${
  componentType === "both"
    ? `Communication Patterns: ${JSON.stringify(
        enhancedDescription.communication_patterns || []
      )}`
    : ""
}

Follow these rules strictly:

1. Generate architecture components based on the component type:
   ${
     needsFrontend
       ? "- Frontend components (web apps, mobile apps, desktop apps if needed)"
       : ""
   }
   ${
     needsBackend
       ? "- Backend services (authentication, gateway, domain services, storage, cache, async processing, external integrations)"
       : ""
   }
   ${
     needsBackend
       ? "- Infrastructure components (databases, caches, queues, gateways, CDNs, load balancers)"
       : ""
   }
   ${
     componentType === "both"
       ? "- Communication patterns between frontend and backend"
       : ""
   }
   
   IMPORTANT: 
   - If component_type is "frontend-only", ONLY generate frontend components. Do NOT include any backend services, databases, or APIs.
   - If component_type is "backend-only", ONLY generate backend services and infrastructure. Do NOT include any frontend components.
   - If component_type is "both", generate both frontend and backend with communication patterns.

2. Architecture Pattern Selection:
   - DO NOT assume microservices by default. Choose the pattern that best fits the requirements:
     * Monolith: For simple applications, small teams, or when microservices overhead isn't justified
     * Microservices: For complex systems with independent scaling needs, multiple teams, or domain boundaries
     * Serverless: For event-driven, sporadic workloads, or cost optimization
     * Layered: For traditional enterprise applications
     * Event-driven: For real-time systems, decoupled services
     * Hybrid: When different parts need different patterns
   - The pattern should align with: ${
     enhancedDescription.architecture_pattern || "microservices"
   }

3. Choose technologies following BEST PRACTICES and INDUSTRY STANDARDS:
   - ALWAYS use industry-standard, well-documented, and widely-adopted technologies
   - Follow best practices for each technology stack (e.g., RESTful API design, REST conventions, proper HTTP methods, status codes)
   - If the user DOES NOT explicitly require a specific tech stack, you MUST minimize tech variety and standardize the stack across the architecture.
   - Prefer one primary application stack across most services (same language + framework) rather than mixing stacks.
   - Prefer one primary database (unless a second DB is clearly justified), one cache, and one queue/stream.
   - Only introduce a new technology when there is a clear reason (compliance, special workload, strong functional requirement).
   - If the user DOES specify technologies, follow them and keep the rest consistent with that choice.
   - AVOID vendor lock-in: Prefer open-source, portable technologies (PostgreSQL over proprietary DBs, Redis over vendor-specific caches, etc.)
   - Use semantic versioning, follow security best practices, implement proper error handling, logging, and monitoring patterns
   - Apply SOLID principles, clean architecture patterns, and design patterns where appropriate
   - BACKEND LANGUAGE SELECTION (CRITICAL): 
     * DEFAULT to Node.js (TypeScript/JavaScript) for backend services in common cases (REST APIs, microservices, web services, real-time applications, etc.)
     * ONLY use Python or other scripting languages when they are EXPLICITLY the best choice, such as:
       - Data science, machine learning, or AI/ML workloads
       - Data processing pipelines or ETL jobs
       - Scientific computing or numerical analysis
       - When the user explicitly requests Python or a specific scripting language
       - When there are strong domain-specific requirements (e.g., existing Python ML libraries needed)
     * For general-purpose backend services (APIs, business logic, CRUD operations, authentication, etc.), ALWAYS prefer Node.js over Python
     * This ensures consistency, better performance for I/O-bound operations, and easier maintenance with a unified JavaScript/TypeScript stack

4. Platform & project scaffolding assumptions:
   - Assume the user will pass this architecture JSON to an AI coding agent or platform (e.g., Cursor) that will generate the actual codebase.
   - The architecture MUST be compatible with generating, at minimum, the following project-level files for any non-trivial app:
     * A ".env.example" file listing ALL required environment variables (for frontend and backend), with sensible placeholder values.
     * A "SETUP.md" file that explains how to install dependencies, configure environment variables, and run the app (dev and production).
   - If a web SPA frontend is appropriate, prefer **React + Vite** (latest stable versions) over Create React App. NEVER suggest Create React App.
   - When suggesting libraries/frameworks (React, Vite, Node.js, FastAPI, etc.), assume **latest stable major versions** that are widely adopted in 2025+ (do NOT pick obviously outdated stacks).
   - Keep tooling choices modern and lightweight so that an AI agent can scaffold the project quickly (e.g., Vite over CRA, modern bundlers, etc.).

5. Docker and Containerization:
   - DO NOT assume Docker/containerization is required unless:
     * The user explicitly mentions Docker, containers, or containerization in their prompt
     * The architecture absolutely requires containerization (e.g., complex microservices with multiple databases, or specific deployment requirements)
   - Prefer native/local development setups when possible (e.g., npm/pnpm for Node.js, pip/poetry for Python, etc.)
   - Only include Docker-related components or services if they are explicitly requested or absolutely necessary for the architecture to function
   - Focus on the application architecture itself, not deployment infrastructure unless specifically requested

6. Assign realistic and commonly used technologies for each service based on industry standards. Prefer:
   - Frontend: React, Vue, Angular, Next.js, Svelte, Flutter, React Native, etc.
   - Backend: 
     * DEFAULT to Node.js (TypeScript/Express) for most backend services unless there's a compelling reason otherwise
     * Use Python (FastAPI/Flask/Django) ONLY when explicitly required for ML/AI, data science, or when the user specifically requests it
     * Use Java (Spring Boot) for enterprise applications requiring JVM ecosystem
     * Use Go for high-performance, low-latency services or when explicitly requested
     * Use C# (.NET) for Microsoft ecosystem integrations or when explicitly requested
   - Databases: PostgreSQL, MongoDB, MySQL, Cassandra, DynamoDB etc.
   - Cache: Redis, Memcached, Edge Cache etc.
   - Message Queue: Kafka, RabbitMQ, Redis Streams etc.
   - API Gateway: NGINX, Envoy, Kong etc.
   - Object Storage: S3-compatible storage
   - CDN: Cloudflare, AWS CloudFront, etc.

7. For each service/component, write a COMPREHENSIVE and DETAILED description that includes:
   - Primary responsibility and purpose
   - Key functionalities and features it handles
   - Data it processes or manages
   - Dependencies and integrations
   - Business logic or rules it enforces
   - Performance considerations if relevant
   - Security requirements if applicable
   - Use industry-standard terminology and best practices
   - Be as detailed as possible to enable smooth code generation later
   - Example: Instead of "Authentication service", write "Handles user authentication using JWT tokens, password hashing with bcrypt, session management, OAuth2 integration for social logins, rate limiting to prevent brute force attacks, and multi-factor authentication support"

8. Clearly define connections:
   ${
     componentType === "both"
       ? `- Use 'sync' for API calls (HTTP/gRPC/REST/GraphQL)
   - Use 'async' / 'pub-sub' for event-driven communication (Kafka, RabbitMQ, Redis Streams etc.)
   - Include connections between frontend and backend components
   - Specify protocols: HTTP, HTTPS, WebSocket, gRPC, GraphQL, AMQP, Kafka, etc.`
       : componentType === "frontend-only"
       ? `- Only include connections between frontend components if needed (e.g., component composition, state management)
   - Do NOT include any backend API connections`
       : `- Use 'sync' for API calls (HTTP/gRPC/REST/GraphQL)
   - Use 'async' / 'pub-sub' for event-driven communication (Kafka, RabbitMQ, Redis Streams etc.)
   - Include connections between backend services and infrastructure
   - Specify protocols: HTTP, HTTPS, WebSocket, gRPC, GraphQL, AMQP, Kafka, etc.`
   }

9. Determine patterns from the architecture such as:
   ["microservices", "event-driven", "layered", "cqrs", "pub-sub", "monolith", "serverless", "api-gateway", "bff", ... etc]

10. Infer scaling model:
   - "horizontal" → if using microservices / stateless services / serverless
   - "vertical" → if a single core service grows vertically (monolith)
   - "hybrid" → if mixed`;

  // If existing architecture is provided, include it as context for iteration
  if (existingArchitecture) {
    systemPrompt += `

IMPORTANT: You are iterating on an existing architecture. The user wants to modify or enhance it based on their new request.
Here is the current architecture:

Current Architecture:
${JSON.stringify(withoutLogos(existingArchitecture), null, 2)}

Your task is to:
- Understand the existing architecture
- Apply the user's new request as modifications/enhancements to the existing design
- Preserve relevant parts of the existing architecture that should remain unchanged
- Update or add services, connections, and patterns as requested
- Maintain consistency with the existing design where appropriate
- Keep each existing component's "id" and its "replicas" value (if set) unless the request is about changing that component's scale`;
  }

  systemPrompt += `

The JSON output MUST match this schema exactly:

{
  "services": [
    {
      "id": "unique-id-lowercase-hyphenated",
      "name": "Component Name",
      "type": "${ROLE_PROMPT_HINT}",
      "technology": "Any concrete technology, product or stack that fits best (e.g., React, Bun + Hono, Supabase, Temporal, ClickHouse, Stripe)",
      "description": "Plain-language explanation of the component role"
    }
  ],
  "connections": [
    {
      "source": "component-id",
      "target": "component-id",
      "type": "sync|async|pub-sub",
      "protocol": "HTTP|HTTPS|WebSocket|gRPC|GraphQL|AMQP|Redis-Streams|Kafka"
    }
  ],
  "patterns": ["microservices", "event-driven", "layered", "monolith", "serverless", ...],
  "scaling_model": "horizontal|vertical|hybrid",
  "summary": "1-3 sentence human readable explanation of the complete architecture",
  "product_description": "A comprehensive 2-4 paragraph description of the product/system, its purpose, key features, and target users",
  "workflow_documentation": {
    "components": [
      {
        "id": "component-id",
        "name": "Component Name",
        "description": "DETAILED description of what this component does, its responsibilities, data handling, business logic, and integrations",
        "endpoints": [
          {
            "method": "GET|POST|PUT|DELETE|PATCH",
            "path": "/api/v1/resource",
            "description": "DETAILED description including: purpose, business logic, validation rules, error handling, authentication/authorization requirements, rate limiting, and expected behavior",
            "request": {
              "body": "DETAILED request body structure with field names, types, validation rules, required/optional fields, example values, and constraints",
              "query": "DETAILED query parameters with names, types, validation, default values, and usage examples",
              "headers": "DETAILED required headers including authentication tokens, content-type, custom headers with descriptions"
            },
            "response": {
              "status": "HTTP status codes (200, 201, 400, 401, 403, 404, 500, etc.)",
              "body": "DETAILED response body structure with field names, types, example values, and error response formats"
            },
            "authentication": "Authentication method required (JWT, API Key, OAuth2, etc.)",
            "authorization": "Authorization rules (roles, permissions, resource ownership)",
            "validation": "Input validation rules and constraints",
            "error_handling": "Error scenarios and corresponding status codes with error message formats"
          }
        ]
      }
    ],
    "workflows": [
      {
        "name": "Workflow Name (e.g., User Registration Flow)",
        "description": "Description of the workflow",
        "steps": [
          {
            "component": "component-id",
            "action": "Action performed (e.g., POST /api/auth/register)",
            "description": "DETAILED description of what happens in this step including: data flow, transformations, validations, side effects, error scenarios, and next steps"
          }
        ]
      }
    ]
  }
}

IMPORTANT NOTES:
${
  needsFrontend
    ? `- Include frontend components (type: "frontend", "mobile", or "desktop") in the services array`
    : ""
}
${
  needsBackend
    ? `- Include backend services and infrastructure components in the services array`
    : ""
}
${
  componentType === "both"
    ? `- Include connections from frontend to backend (e.g., frontend -> API Gateway -> Backend Service)`
    : componentType === "frontend-only"
    ? `- Only include connections between frontend components if needed`
    : `- Include connections between backend services and infrastructure`
}
${
  needsBackend
    ? `- Generate DETAILED endpoints for backend services that expose APIs
   - For each endpoint, provide comprehensive details: purpose, request/response schemas with field types and validation rules, authentication/authorization requirements, error handling, rate limiting, and business logic
   - Follow RESTful API best practices: proper HTTP methods, status codes, resource naming conventions, versioning strategy
   - Include detailed request/response examples with realistic data structures
   - Specify validation rules, constraints, and error scenarios for each endpoint`
    : `- Do NOT generate endpoints for frontend-only architecture`
}
- Generate DETAILED workflows that show how different components interact to complete user journeys
   - Each workflow step should include: component involved, action performed, data transformations, validation checks, error handling, and next steps
   - Describe the complete flow with all edge cases and error scenarios
- The product_description should be comprehensive and explain what the system does, its value proposition, and key features
- The workflow_documentation should include all major user flows and system interactions with DETAILED step-by-step descriptions
- A service may carry an optional integer "replicas" (instance count). Omit it on new components unless the user asks for a specific scale; when iterating, keep any value the current architecture has.
- CRITICAL: All descriptions must be DETAILED and COMPREHENSIVE to enable smooth code generation. Include enough context, business logic, validation rules, error handling, and technical specifications for an AI agent to generate production-ready code.
${
  componentType === "frontend-only"
    ? `- CRITICAL: Do NOT include any backend services, databases, APIs, or infrastructure components. Only frontend components.`
    : componentType === "backend-only"
    ? `- CRITICAL: Do NOT include any frontend components. Only backend services and infrastructure.`
    : ""
}

Return ONLY the JSON.`;

  try {
    // Generate → validate (schema + graph) → ask the model to repair → repeat.
    let contents: ContentListUnion = systemPrompt;
    let repairAttempts = 0;
    let check: ReturnType<typeof checkArchitectureText>;

    for (;;) {
      const res = await callModel({
        model: smartModel,
        contents,
        jsonSchema: ARCHITECTURE_JSON_SCHEMA,
      });
      addUsage(usage, res.usage);
      check = checkArchitectureText(res.text);

      if (check.ok || repairAttempts >= MAX_REPAIR_ATTEMPTS) break;

      repairAttempts++;
      console.warn(
        `[AI] Architecture invalid, repair attempt ${repairAttempts}:`,
        check.problems
      );
      contents = [
        { role: "user", parts: [{ text: systemPrompt }] },
        { role: "model", parts: [{ text: res.text }] },
        { role: "user", parts: [{ text: buildRepairPrompt(check.problems) }] },
      ];
    }

    if (check.ok) {
      return {
        architecture: carryOverReplicas(check.data, existingArchitecture),
        tokenUsage: usage,
        validation: {
          warnings: check.report.warnings,
          repairAttempts,
          autoFixed: [],
        },
      };
    }

    // Schema-valid but the graph is still broken: drop the bad edges rather
    // than failing the whole request (and wasting the user's tokens).
    if (check.data) {
      return {
        architecture: carryOverReplicas(sanitizeArchitecture(check.data), existingArchitecture),
        tokenUsage: usage,
        validation: {
          warnings: check.report?.warnings ?? [],
          repairAttempts,
          autoFixed: check.problems,
        },
      };
    }

    console.error("[AI] Architecture output unusable:", check.problems);
    throw new Error("Model returned an invalid architecture");
  } catch (error) {
    if (extractHttpStatus(error) === 429) {
      // Quota/rate limit: the stack trace adds nothing, the message is enough.
      console.warn(`[AI] Rate limit or quota exceeded (429) for ${smartModel}.`);
    } else {
      console.error("Error generating architecture:", error);
    }
    throw toServiceError(error, "Failed to generate architecture");
  }
}

/**
 * Run a prompt in JSON mode against a schema and return the parsed value.
 * Used for auxiliary tasks such as LLM-as-judge scoring in evals.
 */
export async function generateJson(opts: {
  prompt: string;
  jsonSchema: unknown;
  model?: string;
}): Promise<{ value: unknown; tokenUsage: TokenUsage }> {
  const res = await callModel({
    model: opts.model || MODELS.smart,
    contents: opts.prompt,
    jsonSchema: opts.jsonSchema,
  });
  return { value: parseModelJson(res.text), tokenUsage: res.usage };
}

export interface ToolTurn {
  /** The model's turn, to append to history verbatim (keeps thought signatures). */
  content: Content;
  calls: FunctionCall[];
  text: string;
  usage: TokenUsage;
}

/**
 * One turn of a tool-using conversation. With `forceToolCall` the model must
 * call one of the declared functions (FunctionCallingConfigMode.ANY).
 */
export async function generateWithTools(opts: {
  contents: Content[];
  functionDeclarations: FunctionDeclaration[];
  systemInstruction?: string;
  model?: string;
  forceToolCall?: boolean;
}): Promise<ToolTurn> {
  const model = opts.model || MODELS.smart;
  try {
    if (isClaudeModel(model)) {
      const turn = await claudeToolTurn({
        model,
        contents: opts.contents,
        tools: opts.functionDeclarations,
        system: opts.systemInstruction,
        effort: CLAUDE_EFFORT,
      });
      return {
        content: turn.content as Content,
        calls: turn.calls,
        text: turn.text,
        usage: turn.usage,
      };
    }
    const res = await callModel({
      model,
      contents: opts.contents,
      config: {
        systemInstruction: opts.systemInstruction,
        tools: [{ functionDeclarations: opts.functionDeclarations }],
        toolConfig: opts.forceToolCall
          ? { functionCallingConfig: { mode: FunctionCallingConfigMode.ANY } }
          : undefined,
      },
    });
    const content = res.response?.candidates?.[0]?.content || {
      role: "model",
      parts: [{ text: res.text }],
    };
    return {
      content: { ...content, role: "model" },
      calls: res.response?.functionCalls || [],
      text: res.text,
      usage: res.usage,
    };
  } catch (error) {
    console.error("Error in tool-calling turn:", error);
    throw toServiceError(error, "AI tool call failed");
  }
}

export interface CodeGenerationResult {
  files: { [filename: string]: string };
  tokenUsage: TokenUsage;
}

type CodeStack = {
  language:
    | "typescript"
    | "javascript"
    | "python"
    | "java"
    | "go"
    | "csharp"
    | "unknown";
  framework: string;
  buildTool: string;
  entrypointHint: string;
  filesToGenerate: string[];
};

function slugifyServiceName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "")
    .slice(0, 48);
}

function inferCodeStack(technology?: string): CodeStack {
  const tech = (technology || "").toLowerCase();

  // Python
  if (/(python|fastapi|flask|django)/.test(tech)) {
    const framework = /django/.test(tech)
      ? "Django"
      : /flask/.test(tech)
      ? "Flask"
      : "FastAPI";

    return {
      language: "python",
      framework,
      buildTool: "pip",
      entrypointHint:
        framework === "Django" ? "manage.py" : "app/main.py (ASGI/WSGI entry)",
      filesToGenerate:
        framework === "Django"
          ? ["manage.py", "requirements.txt", "Dockerfile", "README.md"]
          : [
              "app/main.py",
              "app/routes.py",
              "requirements.txt",
              "Dockerfile",
              "README.md",
            ],
    };
  }

  // Java
  if (/(java|spring)/.test(tech)) {
    const framework = /spring/.test(tech) ? "Spring Boot" : "Java (plain)";
    return {
      language: "java",
      framework,
      buildTool: /gradle/.test(tech) ? "Gradle" : "Maven",
      entrypointHint: "src/main/java/**/Application.java",
      filesToGenerate: [
        "src/main/java/com/helix/service/Application.java",
        "src/main/java/com/helix/service/controller/HealthController.java",
        "src/main/resources/application.yml",
        "pom.xml",
        "Dockerfile",
        "README.md",
      ],
    };
  }

  // Go
  if (/(golang|go\b|gin|fiber)/.test(tech)) {
    const framework = /fiber/.test(tech)
      ? "Fiber"
      : /gin/.test(tech)
      ? "Gin"
      : "net/http";
    return {
      language: "go",
      framework,
      buildTool: "go mod",
      entrypointHint: "main.go",
      filesToGenerate: ["main.go", "go.mod", "Dockerfile", "README.md"],
    };
  }

  // C#
  if (/(c#|dotnet|\.net|asp\.net)/.test(tech)) {
    return {
      language: "csharp",
      framework: "ASP.NET Core Minimal API",
      buildTool: "dotnet",
      entrypointHint: "Program.cs",
      filesToGenerate: [
        "Program.cs",
        "appsettings.json",
        "HelixService.csproj",
        "Dockerfile",
        "README.md",
      ],
    };
  }

  // Node / TS / JS
  if (/(node|javascript|typescript|express|nest)/.test(tech) || !tech) {
    const framework = /nest/.test(tech) ? "NestJS" : "Express";
    const language = /javascript/.test(tech) ? "javascript" : "typescript";
    const isNest = framework === "NestJS";

    return {
      language,
      framework,
      buildTool: "pnpm/npm",
      entrypointHint: isNest
        ? "src/main.ts"
        : `src/index.${language === "javascript" ? "js" : "ts"}`,
      filesToGenerate: isNest
        ? [
            "src/main.ts",
            "src/app.module.ts",
            "package.json",
            "tsconfig.json",
            "Dockerfile",
            "README.md",
          ]
        : [
            `src/index.${language === "javascript" ? "js" : "ts"}`,
            `src/routes.${language === "javascript" ? "js" : "ts"}`,
            "package.json",
            language === "typescript" ? "tsconfig.json" : "README.md",
            "Dockerfile",
            "README.md",
          ].filter((v, i, a) => a.indexOf(v) === i),
    };
  }

  return {
    language: "unknown",
    framework: "unknown",
    buildTool: "unknown",
    entrypointHint: "unknown",
    filesToGenerate: ["Dockerfile", "README.md"],
  };
}

export async function generateServiceCode(
  serviceName: string,
  serviceType: string,
  technology?: string,
  /** Rendered design context (endpoints, dependencies, workflows). */
  designContext?: string
): Promise<CodeGenerationResult> {
  const stack = inferCodeStack(technology);
  const serviceSlug = slugifyServiceName(serviceName);
  const packageHint = `com.helix.${serviceSlug.replace(/-/g, "")}`;
  const fileList = stack.filesToGenerate
    .map((f) =>
      f.replaceAll(
        "com/helix/service",
        `com/helix/${serviceSlug.replace(/-/g, "")}`
      )
    )
    .join("\n  - ");

  const hasContext = Boolean(designContext?.trim());

  const contextBlock = hasContext
    ? `
Design context (from the system architecture; the code MUST reflect it):
${designContext!.trim()}
`
    : "";

  const contextRequirements = hasContext
    ? `9) Implement EVERY endpoint listed in the design context as a real route with the given method and path:
   - Validate the request as described (idiomatic for the stack, e.g. zod / pydantic / bean validation).
   - Return the described response shape and status codes, with proper error responses.
   - Where business logic needs details not given, write a compiling placeholder with a TODO comment.
10) For EVERY dependency in the design context, add a client/connection module configured from the named
    env var (fail fast at startup if a required env var is missing) and use it from the relevant routes.
11) Add a ".env.example" listing PORT and every env var the service reads, with placeholder values.
12) You MAY add files beyond those listed below (e.g. one route module per resource, a config module,
    dependency clients), up to 12 files total, in the conventional layout for the stack.
`
    : "";

  // Starter code, not a finished product: an unbounded request makes models
  // write until they hit the output limit, and the whole service is lost.
  const sizeBudget = (compact: boolean) =>
    compact
      ? `SIZE LIMIT (strict): your previous answer was too long and was cut off. Generate at most 8 files,
each under 60 lines. Route handlers: validate input, return the documented shape, and leave business
logic as a TODO. No tests, no comments beyond one line per function.`
      : `SIZE LIMIT: this is runnable starter code, not a finished product. Keep each file under ~100 lines
and the whole answer under ~700 lines (it must fit in one response). Route handlers validate input and return the documented shape;
put deeper business logic behind a clearly marked TODO. No tests.`;

  const buildPrompt = (compact: boolean) => `You are a senior backend engineer.
Generate runnable *boilerplate* code for ONE microservice.

${sizeBudget(compact)}

Service details:
- Service Name: ${serviceName}
- Type: ${serviceType}
- Technology (requested by architecture): ${technology || "(not specified)"}
${contextBlock}
Target stack (infer from Technology; MUST follow it):
- Language: ${stack.language}
- Framework: ${stack.framework}
- Build/Tooling: ${stack.buildTool}
- Entrypoint hint: ${stack.entrypointHint}

Hard requirements:
1) Generate code in the target language/framework. Do NOT generate TypeScript/Node if Technology indicates Python/Java/etc.
2) Include a health endpoint:
   - HTTP GET /health returns 200 and JSON { "status": "ok" }.
3) Include a sensible project structure and minimal dependencies.
4) Include configuration via environment variables (e.g. PORT) with reasonable defaults.
5) Include a Dockerfile that builds and runs the service.
6) If the stack is Java Spring Boot:
   - Use package name: ${packageHint}
   - Provide pom.xml (Maven) unless Gradle was explicitly requested.
7) If the stack is Python:
   - Prefer FastAPI unless Flask/Django is explicitly mentioned.
   - Provide requirements.txt.
8) Output MUST be only valid JSON (no markdown fences, no commentary).
${contextRequirements}
Generate the following files (use these exact paths as the "path" values):
  - ${fileList}

Output JSON format:
{
  "files": [
    { "path": "path/to/file", "content": "file content" }
  ]
}`;

  const usage = emptyUsage();
  try {
    // Regenerate once if the output is malformed or was cut off at the
    // output limit (truncated JSON); the retry asks for a smaller service.
    let compact = false;
    for (let attempt = 0; ; attempt++) {
      let text: string | null = null;
      try {
        const res = await callModel({
          model: MODELS.code,
          contents: buildPrompt(compact),
          jsonSchema: CODE_FILES_JSON_SCHEMA,
          // Cap the output so a runaway answer fails in ~1 minute, not 3.
          config: { maxOutputTokens: CODE_MAX_OUTPUT_TOKENS },
        });
        addUsage(usage, res.usage);
        text = res.text;
      } catch (err) {
        const truncated = err as Error & { truncated?: boolean; usage?: TokenUsage };
        if (!truncated?.truncated) throw err;
        if (truncated.usage) addUsage(usage, truncated.usage);
        console.warn(`[AI] ${truncated.message}`);
      }

      let parsed: ReturnType<typeof CodeFilesSchema.safeParse> | null = null;
      try {
        parsed = text == null ? null : CodeFilesSchema.safeParse(parseModelJson(text));
      } catch {
        parsed = null;
      }

      if (parsed?.success) {
        const files: { [filename: string]: string } = {};
        for (const f of parsed.data.files) files[f.path] = f.content;
        return { files, tokenUsage: usage };
      }

      // Always allow the one smaller-budget retry: a cut-off answer is common.
      if (attempt >= Math.max(1, MAX_REPAIR_ATTEMPTS)) {
        throw new Error(
          text == null
            ? "Generated code was too long and got cut off. Try again, or simplify the service."
            : "Model returned invalid code files JSON"
        );
      }
      compact = true;
      console.warn(
        `[AI] Code for "${serviceName}" was ${text == null ? "cut off" : "invalid"}, retrying with a smaller budget`
      );
    }
  } catch (error) {
    console.error("Error generating code:", error);
    throw toServiceError(error, "Failed to generate service code");
  }
}

export interface ArchitectureEvaluationResult {
  answer: string;
  tokenUsage: TokenUsage;
}

export async function evaluateArchitecture(
  architecture: ArchitectureBlueprint,
  request: string
): Promise<ArchitectureEvaluationResult> {
  const prompt = `You are a principal systems architect reviewing an existing design.
Analyze the following architecture JSON and respond to the user's question with specific, prioritized guidance.

Architecture:
${JSON.stringify(withoutLogos(architecture), null, 2)}

User question:
${request}

Respond with concise Markdown. Include:
- A short summary
- Actionable recommendations (bulleted)
- Risks or open questions if relevant
Avoid restating the entire JSON.`;

  try {
    const res = await callModel({ model: MODELS.smart, contents: prompt });

    if (!res.text) {
      throw new Error("No response text from Gemini");
    }

    let answer = res.text.trim();
    const fenced = answer.match(/^```(?:markdown|md)?\s*([\s\S]*?)\s*```$/i);
    if (fenced) answer = fenced[1];

    return { answer: answer.trim(), tokenUsage: res.usage };
  } catch (error) {
    console.error("Error evaluating architecture:", error);
    throw toServiceError(error, "Failed to evaluate architecture");
  }
}
