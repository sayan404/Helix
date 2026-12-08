import { test } from "node:test";
import assert from "node:assert/strict";
import type { ArchitectureBlueprint } from "../types";
import { applyDesignOps } from "./design-ops.ts";
import { runOptimizer, type AgentModel, type OptimizerEvent } from "./optimizer.ts";

const base: ArchitectureBlueprint = {
  id: "t",
  prompt: "",
  patterns: [],
  summary: "",
  created_at: "",
  updated_at: "",
  scaling_model: "horizontal",
  services: [
    { id: "web", name: "Web", type: "frontend", technology: "React" },
    { id: "api", name: "API", type: "service", technology: "Node.js" },
    { id: "db", name: "Postgres", type: "database", technology: "PostgreSQL" },
  ],
  connections: [
    { source: "web", target: "api", type: "sync" },
    { source: "api", target: "db", type: "sync" },
  ],
};

// ---------------------------------------------------------------- design ops

test("applies a valid batch and describes each change", () => {
  const r = applyDesignOps(base, [
    { op: "set_replicas", id: "api", replicas: 8 },
    { op: "add_component", id: "redis", name: "Redis", type: "cache", technology: "Redis" },
    { op: "add_connection", source: "api", target: "redis", connection_type: "sync", protocol: "TCP" },
  ]);
  assert.equal(r.ok, true, r.errors.join("\n"));
  assert.equal(r.architecture.services.find((s) => s.id === "api")!.replicas, 8);
  assert.equal(r.architecture.connections.length, 3);
  assert.deepEqual(r.applied, [
    "Scaled API to 8 replicas",
    "Added Redis (Redis cache)",
    "Connected API → Redis (sync, TCP)",
  ]);
  assert.equal(base.services[1].replicas, undefined, "input is not mutated");
});

test("a batch with any invalid change applies nothing", () => {
  const r = applyDesignOps(base, [
    { op: "set_replicas", id: "api", replicas: 4 },
    { op: "add_connection", source: "api", target: "nope", connection_type: "sync" },
  ]);
  assert.equal(r.ok, false);
  assert.match(r.errors.join(), /unknown target "nope"/);
  assert.equal(r.architecture, base);
});

test("guards: clients have no replicas, databases can't be removed, bad ids rejected", () => {
  assert.match(applyDesignOps(base, [{ op: "set_replicas", id: "web", replicas: 3 }]).errors[0], /client/);
  assert.match(applyDesignOps(base, [{ op: "remove_component", id: "db" }]).errors[0], /refusing/);
  assert.match(
    applyDesignOps(base, [{ op: "add_component", id: "Bad Id", name: "x", type: "cache", technology: "Redis" }]).errors[0],
    /lowercase/
  );
  assert.match(applyDesignOps(base, [{ op: "set_replicas", id: "api", replicas: 500 }]).errors[0], /replicas/);
});

test("removing a component also removes its connections", () => {
  const withWorker = applyDesignOps(base, [
    { op: "add_component", id: "worker", name: "Worker", type: "service", technology: "Go" },
    { op: "add_connection", source: "api", target: "worker", connection_type: "async" },
  ]).architecture;
  const r = applyDesignOps(withWorker, [{ op: "remove_component", id: "worker" }]);
  assert.equal(r.ok, true);
  assert.equal(r.architecture.connections.some((c) => c.target === "worker"), false);
});

test("added components get docs; removed ones lose their docs and workflow steps", () => {
  const documented: ArchitectureBlueprint = {
    ...base,
    workflow_documentation: {
      components: [{ id: "api", name: "API", description: "The API", endpoints: [] }],
      workflows: [
        {
          name: "Read",
          description: "",
          steps: [
            { component: "api", action: "GET", description: "" },
            { component: "worker", action: "job", description: "" },
          ],
        },
      ],
    },
  };
  const added = applyDesignOps(documented, [
    { op: "add_component", id: "redis", name: "Redis", type: "cache", technology: "Redis" },
    { op: "add_connection", source: "api", target: "redis", connection_type: "sync" },
  ]).architecture;
  const doc = added.workflow_documentation!.components.find((c) => c.id === "redis");
  assert.ok(doc, "new component is documented");
  assert.match(doc!.description, /Receives traffic from API/);
  assert.match(added.services.find((s) => s.id === "redis")!.description!, /Redis/);
  // Existing docs are untouched.
  assert.equal(added.workflow_documentation!.components[0].description, "The API");

  const withWorker = applyDesignOps(added, [
    { op: "add_component", id: "worker", name: "Worker", type: "service", technology: "Go", description: "Runs jobs" },
    { op: "add_connection", source: "api", target: "worker", connection_type: "async" },
  ]).architecture;
  const removed = applyDesignOps(withWorker, [{ op: "remove_component", id: "worker" }]).architecture;
  assert.equal(removed.workflow_documentation!.components.some((c) => c.id === "worker"), false);
  assert.deepEqual(removed.workflow_documentation!.workflows[0].steps.map((s) => s.component), ["api"]);
});

test("scaling alone leaves docs as they were (no empty doc invented)", () => {
  const r = applyDesignOps(base, [{ op: "set_replicas", id: "api", replicas: 4 }]);
  assert.equal(r.architecture.workflow_documentation, undefined);
});

// ---------------------------------------------------------------- agent loop

/** A fake model that replays scripted tool calls and records what it saw. */
function scripted(turns: Array<Array<{ name: string; args: Record<string, unknown> }>>) {
  const seen: unknown[][] = [];
  let i = 0;
  const model: AgentModel = async ({ contents }) => {
    seen.push(structuredClone(contents));
    const calls = turns[Math.min(i++, turns.length - 1)];
    return {
      content: { role: "model", parts: calls.map((c) => ({ functionCall: c })) },
      calls,
      text: "",
      usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
    };
  };
  return { model, seen };
}

test("iterates with tools until the simulator says the goal is met", async () => {
  const { model, seen } = scripted([
    [{ name: "simulate_load", args: {} }],
    // Invalid first attempt: rejected, design unchanged.
    [{ name: "apply_changes", args: { rationale: "x", changes: [{ op: "set_replicas", id: "ghost", replicas: 3 }] } }],
    [{ name: "apply_changes", args: { rationale: "API is saturated", changes: [{ op: "set_replicas", id: "api", replicas: 10 }] } }],
    [
      {
        name: "apply_changes",
        args: {
          rationale: "Database is next; cache hot reads",
          changes: [
            { op: "add_component", id: "cache", name: "Redis", type: "cache", technology: "Redis" },
            { op: "add_connection", source: "api", target: "cache", connection_type: "sync" },
          ],
        },
      },
    ],
    [{ name: "finish", args: { summary: "Scaled the API and cached reads." } }],
  ]);

  const events: OptimizerEvent[] = [];
  const r = await runOptimizer({
    architecture: base,
    goal: { targetRps: 10_000 },
    model,
    onEvent: (e) => events.push(e),
  });

  assert.equal(r.before.goal_met, false);
  assert.equal(r.before.max_rps, 3600);
  assert.equal(r.goalMet, true, JSON.stringify(r.after));
  assert.ok(r.after.max_rps >= 10_000);
  assert.equal(r.stopReason, "finished");
  assert.equal(r.summary, "Scaled the API and cached reads.");
  assert.deepEqual(r.changes, ["Scaled API to 10 replicas", "Added Redis (Redis cache)", "Connected API → Redis (sync)"]);
  assert.equal(r.steps, 5);
  assert.equal(r.tokenUsage.totalTokens, 600);

  const steps = events.filter((e) => e.type === "step");
  assert.equal(steps.length, 5);
  assert.equal(steps[1].type === "step" && steps[1].ok, false, "invalid batch reported as rejected");

  // The model received the rejection errors as a function response.
  const afterReject = JSON.stringify(seen[2]);
  assert.match(afterReject, /unknown component \\"ghost\\"/);
});

test("the simulator, not the model, decides whether the goal was met", async () => {
  const { model } = scripted([[{ name: "finish", args: { summary: "All good, goal met!" } }]]);
  const r = await runOptimizer({ architecture: base, goal: { targetRps: 50_000 }, model });
  assert.equal(r.goalMet, false);
  assert.equal(r.after.goal_met, false);
});

test("stops at the step budget, and skips the model when the goal is already met", async () => {
  const looping = scripted([[{ name: "simulate_load", args: {} }]]);
  const r = await runOptimizer({ architecture: base, goal: { targetRps: 10_000 }, model: looping.model, maxSteps: 3 });
  assert.equal(r.stopReason, "max_steps");
  assert.equal(r.steps, 3);

  let called = false;
  const never: AgentModel = async () => {
    called = true;
    throw new Error("should not be called");
  };
  const easy = await runOptimizer({ architecture: base, goal: { targetRps: 100 }, model: never });
  assert.equal(called, false);
  assert.equal(easy.stopReason, "goal_met");
  assert.equal(easy.changes.length, 0);
});

test("gives up after repeated invalid changes", async () => {
  const { model } = scripted([
    [{ name: "apply_changes", args: { rationale: "x", changes: [{ op: "remove_component", id: "db" }] } }],
  ]);
  const r = await runOptimizer({ architecture: base, goal: { targetRps: 10_000 }, model });
  assert.equal(r.stopReason, "no_progress");
  assert.equal(r.architecture, base);
});
