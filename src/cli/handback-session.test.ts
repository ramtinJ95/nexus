import { test } from "node:test";
import assert from "node:assert/strict";
import { notCarriedWhy, resumeId } from "./handback-session.ts";

test("a handed-back conversation's ID comes from the thread and the pylon session alone", () => {
  const id = resumeId("th-0123456789ab", "6f1c2a9e-0d3b-4c55-9a51-3e2f7b8d9c10");
  assert.equal(resumeId("th-0123456789ab", "6f1c2a9e-0d3b-4c55-9a51-3e2f7b8d9c10"), id, "a rerun finds the same file");
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(id, "6f1c2a9e-0d3b-4c55-9a51-3e2f7b8d9c10", "never the session's own, which a handoff may have brought from this machine");
  assert.notEqual(resumeId("th-ba9876543210", "6f1c2a9e-0d3b-4c55-9a51-3e2f7b8d9c10"), id);
  assert.notEqual(resumeId("th-0123456789ab", "6f1c2a9e-0d3b-4c55-9a51-3e2f7b8d9c11"), id);
});

test("only a Claude Code worker with a session has its conversation carried; another agent's gets the notice", () => {
  assert.equal(notCarriedWhy({ harness: "claude-code", session: "s1" }, "Claude Code"), null);
  assert.equal(notCarriedWhy({ harness: "claude-code", session: null }, "Claude Code"), "the Claude Code worker has no session yet");
  for (const [harness, label] of [["pi", "pi"], ["codex", "Codex"], ["antigravity", "Antigravity"]]) {
    assert.equal(notCarriedWhy({ harness: harness!, session: "s1" }, label!), `${label} handback is not built yet`);
  }
});
