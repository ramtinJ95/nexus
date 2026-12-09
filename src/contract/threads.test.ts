import { test } from "node:test";
import assert from "node:assert/strict";
import { callOf } from "./route.ts";
import { parseErrorBody, threadRoutes } from "./threads.ts";
import { startSchema } from "./threads-parse.ts";
import { itemSchema, projectAddSchema, sharedSeatsWhy } from "./projects-parse.ts";

test("a call's path encodes its thread, and its query decodes on the server to what the client gave", () => {
  assert.equal(callOf(threadRoutes.show, { thread: "th 1/x" }).path, "/v1/threads/th%201%2Fx");
  assert.deepEqual(callOf(threadRoutes.message, { thread: "th-1", body: { text: "hi", requestId: "msg:1" } }), { path: "/v1/threads/th-1/messages", body: { text: "hi", requestId: "msg:1" } });
  for (const query of [{}, { project: "nexus" }, { deleted: false as const }, { project: "a b&c=d", deleted: false as const }]) {
    const { path } = callOf(threadRoutes.list, { query });
    assert.deepEqual(threadRoutes.list.query!.decode(new URL(path, "http://nexus").searchParams), query, path);
  }
  assert.equal(callOf(threadRoutes.list, { query: { project: undefined } }).path, "/v1/threads");
  assert.equal(callOf(threadRoutes.queued, { query: { project: "nexus" } }).path, "/v1/queued?project=nexus");
  for (const query of [{ status: "queued" as const }, { project: "nexus", status: "queued" as const }]) {
    const { path } = callOf(threadRoutes.queued, { query });
    assert.deepEqual(threadRoutes.queued.query!.decode(new URL(path, "http://nexus").searchParams), query, path);
  }
  assert.deepEqual(threadRoutes.queued.query!.decode(new URLSearchParams("status=archived")), {});
  assert.deepEqual(threadRoutes.list.query!.decode(new URLSearchParams("deleted=true")), {});
});

test("a call of either of two routes takes what both take", () => {
  const pick = (show: boolean) => show ? threadRoutes.show : threadRoutes.start;
  const either = pick(true);
  // @ts-expect-error show needs a thread
  assert.throws(() => callOf(either, { body: { project: "nexus", title: "t" } }), /needs thread/);
});

test("a start or item without a title parses to the fields a caller that sent its brief's first line as the title gets, in the same order", () => {
  const brief = { project: "p", message: "\n  Fix the build  \nand run the tests", node: "auto" };
  for (const schema of [startSchema, itemSchema]) {
    assert.equal(JSON.stringify(schema.parse(brief)), JSON.stringify(schema.parse({ ...brief, title: "Fix the build" })));
  }
  assert.equal(startSchema.parse({ project: "p", claude: "x".repeat(90) }).title, `${"x".repeat(80)}...`);
});

test("a start or item takes any model by name, which the control plane checks against the install's managed settings", () => {
  for (const schema of [startSchema, itemSchema]) {
    for (const model of ["claude-fable-5-2", "Fable[1m]", "claude-opus-5-5", "opus", "claude-sonnet-5-5[1m]", "haiku"]) {
      assert.equal(schema.parse({ project: "p", claude: "fix it", model }).model, model, model);
    }
  }
});

test("a start or item keeps agent default with its message for the builder seat, takes a named agent's message as its prompt, and leaves one that names none as it was", () => {
  for (const schema of [startSchema, itemSchema]) {
    assert.deepEqual(schema.parse({ project: "p", agent: "default", message: "fix it", model: "m-1" }), { model: "m-1", project: "p", title: "fix it", message: "fix it", agent: "default" });
    assert.deepEqual(schema.parse({ project: "p", agent: "fake-acp", message: " fix it " }), { project: "p", title: "fix it", agent: "fake-acp", claude: "fix it" });
    assert.deepEqual(schema.parse({ project: "p", message: "fix it" }), { project: "p", title: "fix it", message: "fix it" });
    assert.throws(() => schema.parse({ project: "p", agent: "default", claude: "fix it" }), /agent starts that agent's worker with message as its first prompt/);
  }
  assert.deepEqual(startSchema.parse({ project: "p", agent: "default", message: "fix it", after: ["th-1"] }).agent, "default", "a queued start takes the builder seat too");
  assert.throws(() => startSchema.parse({ project: "p", agent: "default", message: "fix it", planning: true }), /agent starts that agent's worker, and planning a Nexus agent thread/);
});

test("worker prompt errors generalize beyond Claude Code while shared reviewer seats stay Claude-only", () => {
  assert.throws(() => startSchema.parse({ project: "p", agent: "codex", message: "fix\0it" }), /a worker prompt cannot hold a NUL character/);
  assert.throws(() => projectAddSchema.parse({ id: "p", repoUrl: null, standingRules: "bad\0rule" }), /which no worker prompt can/);
  assert.equal(sharedSeatsWhy({ reviewer: { agent: "claude-code" } }), null);
  assert.match(sharedSeatsWhy({ reviewer: { agent: "codex" } }) ?? "", /must be a claude-code seat or absent/);
  assert.match(sharedSeatsWhy({ reviewer: { agent: "nexus" } }) ?? "", /must be a claude-code seat or absent/);
  assert.match(sharedSeatsWhy({ reviewer: { rule: "other-family" } }) ?? "", /must be a claude-code seat or absent/);
  assert.match(sharedSeatsWhy({ secondReviewer: { agent: "claude-code" } }) ?? "", /secondReviewer must be null or absent/);
});

test("parseErrorBody decodes wire error bodies, defaults missing fields, and drops malformed conflict metadata", () => {
  assert.deepEqual(
    parseErrorBody({ error: "duplicate", code: null, retryable: false, conflict: { threadId: "th-1", status: "active", mismatch: true } }, "fallback"),
    { error: "duplicate", code: null, retryable: false, conflict: { threadId: "th-1", status: "active", mismatch: true } },
  );
  assert.deepEqual(
    parseErrorBody({ error: "starting", code: "draining", retryable: true }, "fallback"),
    { error: "starting", code: "draining", retryable: true },
  );
  assert.deepEqual(
    parseErrorBody({ error: "old", conflict: { threadId: 42, status: "active", mismatch: false } }, "fallback"),
    { error: "old", code: null, retryable: false },
  );
  assert.deepEqual(
    parseErrorBody(null, "GET /v1/x failed with 500"),
    { error: "GET /v1/x failed with 500", code: null, retryable: false },
  );
});
