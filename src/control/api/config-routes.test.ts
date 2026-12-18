import { test } from "node:test";
import assert from "node:assert/strict";
import { releasePins } from "../../image/recipe.ts";
import { harnessIds, withBuiltIns } from "../../protocol/harnesses.ts";
import { defaultClaudeModel } from "../../protocol/models.ts";
import { defaultRoles, resolveRoles } from "../../protocol/roles.ts";
import { seedApi, testApi } from "../../test-support/api-kit.ts";
import { configRunnable } from "./config-routes.ts";

const release = await releasePins();
const nodeRepl = {
  label: "Node REPL", menu: { text: "New Node REPL", place: 9 }, activity: "herdr", signIn: null,
  session: { command: "node", flags: [], oneTerminal: false, prompt: false }, setup: { files: [] }, shared: false, install: { kind: "none" },
} as const;

test("with nothing set, config shows the solo defaults, this release's pins and the built-in harnesses, each from the default", async (t) => {
  const s = await testApi(t);
  const shown = await s.call("GET", "/v1/config");
  assert.equal(shown.status, 200, JSON.stringify(shown.body));
  assert.deepEqual(shown.body.roles, [
    { role: "builder", agent: "nexus", model: "gpt-6-astra", effort: null, rule: null, source: "default" },
    { role: "reviewer", agent: "claude-code", model: defaultClaudeModel, effort: "high", rule: "other-family", source: "default" },
    { role: "secondReviewer", agent: "claude-code", model: defaultClaudeModel, effort: "high", rule: null, source: "default" },
  ]);
  assert.deepEqual(shown.body.pins, Object.entries(release).map(([name, value]) => ({ name, value, source: "default" })));
  assert.deepEqual(shown.body.harnesses.map((h: { id: string; source: string }) => [h.id, h.source]), harnessIds.map((id) => [id, "default"]));
});

test("a seat, pin or harness set in control.json shows control.json as its source, with --project and without, until the project names its own", async (t) => {
  const s = await testApi(t, {
    controlRoles: { reviewer: { agent: "claude-code", model: "claude-sonnet-5-5" }, secondReviewer: null },
    harnesses: { "node-repl": nodeRepl },
    config: { pins: { release, overrides: { claudeCode: "9.9.9" } }, harnessModel: "gpt-6-astra" },
  });
  await seedApi(s);
  const reviewer = { role: "reviewer", agent: "claude-code", model: "claude-sonnet-5-5", effort: null, rule: null, source: "control.json" };
  const second = { role: "secondReviewer", agent: null, model: null, effort: null, rule: null, source: "control.json" };
  for (const path of ["/v1/config", "/v1/config?project=acme"]) {
    const shown = await s.call("GET", path);
    assert.deepEqual(shown.body.roles.slice(1), [reviewer, second], path);
    assert.deepEqual(shown.body.pins.find((p: { name: string }) => p.name === "claudeCode"), { name: "claudeCode", value: "9.9.9", source: "control.json" }, path);
    assert.deepEqual(shown.body.pins.find((p: { name: string }) => p.name === "pi"), { name: "pi", value: release.pi, source: "default" }, path);
    assert.deepEqual(shown.body.harnesses.map((h: { id: string; source: string }) => [h.id, h.source]), [...harnessIds.map((id) => [id, "default"]), ["node-repl", "control.json"]], path);
  }
  assert.equal((await s.call("GET", "/v1/config?project=acme")).body.project, "acme");

  assert.equal((await s.call("PATCH", "/v1/projects/acme", { roles: { reviewer: { agent: "nexus" } } })).status, 200);
  assert.deepEqual((await s.call("GET", "/v1/config?project=acme")).body.roles.slice(1), [
    { role: "reviewer", agent: "nexus", model: "gpt-6-astra", effort: null, rule: null, source: "project" },
    second,
  ]);
  assert.deepEqual((await s.call("GET", "/v1/config")).body.roles[1], reviewer, "without --project the project's seat does not apply");
});

test("config shows the round limit of reviews that start on their own: the default, or with --project the project's own until an edit drops it", async (t) => {
  const s = await testApi(t);
  await seedApi(s);
  const fallback = { value: 5, source: "default" };
  assert.deepEqual((await s.call("GET", "/v1/config")).body.reviewRounds, fallback);
  assert.deepEqual((await s.call("GET", "/v1/config?project=acme")).body.reviewRounds, fallback);
  assert.equal((await s.call("PATCH", "/v1/projects/acme", { reviewRounds: 3 })).status, 200);
  assert.deepEqual((await s.call("GET", "/v1/config?project=acme")).body.reviewRounds, { value: 3, source: "project" });
  assert.deepEqual((await s.call("GET", "/v1/config")).body.reviewRounds, fallback, "without --project the project's limit does not apply");
  assert.equal((await s.call("PATCH", "/v1/projects/acme", { reviewRounds: null })).status, 200);
  assert.deepEqual((await s.call("GET", "/v1/config?project=acme")).body.reviewRounds, fallback);
});

test("config for a project that does not exist is a 404 that names it", async (t) => {
  const s = await testApi(t);
  assert.deepEqual(await s.call("GET", "/v1/config?project=nosuch"), { status: 404, body: { error: "no project nosuch", code: null, retryable: false } });
});

test("GET /v1/harnesses answers every definition, built-in and control.json's, with its worker, its session variable, its mark and its conversation", async (t) => {
  const conversation = { store: { path: ".acme" }, files: [{ path: "sessions/{id}.jsonl", snapshot: "lines" }] } as const;
  const acme = { ...nodeRepl, label: "Acme", session: { ...nodeRepl.session, command: "acme", sessionEnv: "ACME_SESSION_ID", markEnv: "ACME_AGENT" }, worker: { driver: "acp", argv: ["acme", "acp"] }, conversation } as const;
  const s = await testApi(t, { harnesses: { acme, "node-repl": nodeRepl }, config: { pins: { release, overrides: {} }, harnessModel: "gpt-6-astra" } });
  const shown = await s.call("GET", "/v1/harnesses");
  assert.equal(shown.status, 200, JSON.stringify(shown.body));
  assert.deepEqual(shown.body.map((h: { id: string }) => h.id), [...harnessIds, "acme", "node-repl"]);
  const byId = Object.fromEntries(shown.body.map((h: { id: string }) => [h.id, h]));
  assert.deepEqual(byId["claude-code"], {
    id: "claude-code", label: "Claude Code", worker: true, sessionEnv: "CLAUDE_CODE_SESSION_ID", markEnv: "CLAUDECODE",
    conversation: { store: { path: ".claude", env: "CLAUDE_CONFIG_DIR" }, files: [{ path: "projects/*/{id}.jsonl", snapshot: "lines" }] },
  });
  assert.deepEqual(byId["pi"], { id: "pi", label: "pi", worker: true, sessionEnv: "PI_SESSION_ID", markEnv: "PI_CODING_AGENT", conversation: { store: { path: ".pi" }, files: [{ path: "agent/sessions/*/*_{id}.jsonl", snapshot: "lines" }] } });
  assert.deepEqual(byId["shell"], { id: "shell", label: "Shell", worker: false, sessionEnv: null, markEnv: null, conversation: null });
  assert.deepEqual(byId["acme"], { id: "acme", label: "Acme", worker: true, sessionEnv: "ACME_SESSION_ID", markEnv: "ACME_AGENT", conversation });
  assert.deepEqual(byId["node-repl"], { id: "node-repl", label: "Node REPL", worker: false, sessionEnv: null, markEnv: null, conversation: null });
  assert.deepEqual((await s.call("GET", "/v1/config")).body.harnesses.filter((h: { conversation: unknown }) => h.conversation !== null).map((h: { id: string }) => h.id), ["claude-code", "pi", "codex", "antigravity", "acme"], "config shows which harnesses carry a conversation");
});

test("configRunnable derives every built-in and custom worker from HarnessDefinitions and WorkerDriver", () => {
  const acme = { ...nodeRepl, label: "Acme", worker: { driver: "acp", argv: ["acme", "acp"] } } as const;
  const runnable = configRunnable("gpt-6-astra", withBuiltIns({ acme, "node-repl": nodeRepl }));
  const resolved = resolveRoles(defaultRoles(false), runnable, undefined, [{
    builder: { agent: "codex", model: "gpt-6-astra" },
    reviewer: { agent: "antigravity", model: "gemini-3" },
    secondReviewer: { agent: "acme", model: "acme-1" },
  }]);
  assert.deepEqual(resolved.builder, { agent: "codex", model: "gpt-6-astra" });
  assert.deepEqual(resolved.reviewer, { agent: "antigravity", model: "gemini-3" });
  assert.deepEqual(resolved.secondReviewer, { agent: "acme", model: "acme-1" });
  assert.equal(runnable["node-repl"], undefined, "a non-worker harness is not runnable as a role");
});
