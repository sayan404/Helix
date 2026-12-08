import { test } from "node:test";
import assert from "node:assert/strict";
import { isClaudeModel, toClaudeSchema } from "./anthropic-client.ts";
import { ARCHITECTURE_JSON_SCHEMA } from "./architecture-schema.ts";
import { DESIGN_OP_JSON_SCHEMA } from "../agent/design-ops.ts";

test("isClaudeModel routes only claude-* ids", () => {
  assert.equal(isClaudeModel("claude-sonnet-5-5"), true);
  assert.equal(isClaudeModel("gemini-3.6-flash"), false);
  assert.equal(isClaudeModel(undefined), false);
});

test("toClaudeSchema closes objects and drops unsupported keywords", () => {
  const out = toClaudeSchema({
    type: "object",
    properties: {
      // Property names that collide with keywords must survive.
      pattern: { type: "string", minLength: 2 },
      count: { type: "integer", minimum: 1, maximum: 50 },
      items: { type: "array", minItems: 1, items: { type: "object", properties: { a: { type: "string" } } } },
    },
    required: ["pattern"],
  });
  assert.deepEqual(out, {
    type: "object",
    properties: {
      pattern: { type: "string" },
      count: { type: "integer" },
      items: {
        type: "array",
        items: { type: "object", properties: { a: { type: "string" } }, additionalProperties: false },
      },
    },
    required: ["pattern"],
    additionalProperties: false,
  });
});

test("toClaudeSchema leaves no unsupported keywords in the app's schemas", () => {
  const banned = /"(minimum|maximum|minLength|maxLength|minItems|maxItems|pattern|multipleOf)":/;
  for (const schema of [ARCHITECTURE_JSON_SCHEMA, DESIGN_OP_JSON_SCHEMA]) {
    const json = JSON.stringify(toClaudeSchema(schema));
    // Only property *names* may match; keyword positions must be gone.
    const walk = (n: unknown): void => {
      if (!n || typeof n !== "object") return;
      if (Array.isArray(n)) return n.forEach(walk);
      const o = n as Record<string, unknown>;
      if (o.type === "object") assert.equal(o.additionalProperties, false);
      for (const [k, v] of Object.entries(o)) {
        if (k === "properties") Object.values(v as object).forEach(walk);
        else {
          assert.ok(!banned.test(`"${k}":`), `unsupported keyword ${k} left in schema`);
          walk(v);
        }
      }
    };
    walk(JSON.parse(json));
  }
});
