import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  judgeAverage,
  percentile,
  scoreArchitecture,
  type EvalCase,
  type ScoredArchitecture,
} from "./scoring.ts";

const chat: ScoredArchitecture = {
  services: [
    { id: "web", name: "Web", type: "frontend", technology: "React" },
    { id: "api", name: "Chat API", type: "service", technology: "Node.js", description: "Socket.IO gateway" },
    { id: "db", name: "Messages", type: "database", technology: "MongoDB" },
  ],
  connections: [{ source: "web", target: "api", type: "sync", protocol: "WebSocket" }],
  patterns: ["Event-Driven"],
};

test("passes matching expectations", () => {
  const checks = scoreArchitecture(chat, {
    must_have_types: ["database"],
    must_mention_any: [["websocket", "ws"]],
    patterns_any: ["event-driven"],
    max_services: 5,
  });
  assert.ok(checks.every((c) => c.pass), JSON.stringify(checks));
});

test("short terms match whole words only", () => {
  // "go" must not match "MongoDB"
  const [c] = scoreArchitecture(chat, { must_mention_any: [["go", "golang"]] });
  assert.equal(c.pass, false);
  const [p] = scoreArchitecture(chat, { must_mention_any: [["socket"]] });
  assert.equal(p.pass, true, "longer terms match as a word prefix");
});

test("kind checks catch the wrong side of the stack", () => {
  const [fe] = scoreArchitecture(chat, { kind: "frontend-only" });
  assert.equal(fe.pass, false);
  assert.match(fe.detail!, /api, db/);
  const [be] = scoreArchitecture(chat, { kind: "backend-only" });
  assert.equal(be.pass, false);
});

test("bounds and forbidden types", () => {
  const checks = scoreArchitecture(chat, { forbid_types: ["queue", "database"], min_services: 4 });
  assert.deepEqual(checks.map((c) => c.pass), [true, false, false]);
});

test("judge average and percentile helpers", () => {
  assert.equal(judgeAverage({ requirements_coverage: 4, reliability: 2 }), 3);
  assert.equal(judgeAverage(undefined), null);
  assert.equal(percentile([5, 1, 3, 2, 4], 50), 3);
  assert.equal(percentile([], 90), 0);
});

test("every bundled case is well-formed", () => {
  const cases: EvalCase[] = JSON.parse(
    readFileSync(new URL("./cases.json", import.meta.url), "utf8")
  );
  assert.ok(cases.length >= 25);
  const ids = new Set<string>();
  const types = ["service", "database", "cache", "queue", "gateway", "cdn", "load-balancer", "frontend", "mobile", "desktop"];
  for (const c of cases) {
    assert.ok(!ids.has(c.id), `duplicate id ${c.id}`);
    ids.add(c.id);
    assert.ok(c.prompt.length > 20, c.id);
    for (const t of [...(c.expect.must_have_types || []), ...(c.expect.forbid_types || [])]) {
      assert.ok(types.includes(t), `${c.id}: unknown type ${t}`);
    }
    // Each case must actually check something.
    assert.ok(scoreArchitecture({ services: [], connections: [] }, c.expect).length > 0, c.id);
  }
});
