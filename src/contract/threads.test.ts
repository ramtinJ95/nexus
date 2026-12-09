import { test } from "node:test";
import assert from "node:assert/strict";
import { callOf } from "./route.ts";
import { matchedParams, pathPattern } from "../util/route-path.ts";
import { threadRoutes } from "./threads.ts";
import { startSchema } from "./threads-parse.ts";
import { itemSchema, projectAddSchema, sharedSeatsWhy } from "./projects-parse.ts";

/** Each route's method and RegExp as thread-routes.ts declared them before the contract. seen and unseen shared one. */
const before = [
  ["GET", /^\/v1\/threads$/, ["list"]],
  ["POST", /^\/v1\/threads$/, ["start"]],
  ["GET", /^\/v1\/queued$/, ["queued"]],
  ["GET", /^\/v1\/queued\/([^/]+)$/, ["queuedThread"]],
  ["POST", /^\/v1\/threads\/([^/]+)\/start$/, ["startQueued"]],
  ["GET", /^\/v1\/threads\/([^/]+)$/, ["show"]],
  ["DELETE", /^\/v1\/threads\/([^/]+)$/, ["delete"]],
  ["POST", /^\/v1\/threads\/([^/]+)\/(seen|unseen)$/, ["seen", "unseen"]],
  ["POST", /^\/v1\/threads\/([^/]+)\/archive$/, ["archive"]],
  ["POST", /^\/v1\/threads\/([^/]+)\/unarchive$/, ["unarchive"]],
  ["POST", /^\/v1\/threads\/([^/]+)\/activity$/, ["activity"]],
  ["POST", /^\/v1\/threads\/([^/]+)\/messages$/, ["message"]],
  ["POST", /^\/v1\/threads\/([^/]+)\/abort$/, ["abort"]],
  ["POST", /^\/v1\/threads\/([^/]+)\/retry$/, ["retry"]],
  ["POST", /^\/v1\/threads\/([^/]+)\/pylon\/retry$/, ["retryPylon"]],
  ["GET", /^\/v1\/threads\/([^/]+)\/conversation$/, ["conversation"]],
] as const satisfies readonly (readonly [string, RegExp, readonly (keyof typeof threadRoutes)[]])[];

const corpus = [
  "/v1/threads", "/v1/threads/", "/v1/threadsx", "/v1/queued", "/v1/queued/", "/v1/queued/th-1", "/v1/queued/th-1/x",
  "/v1/threads/th-1", "/v1/threads/th%2F1", "/v1/threads/th-1/", "/v1/threads//start", "/v1/threads/a/b",
  ...["start", "seen", "unseen", "archive", "unarchive", "activity", "messages", "abort", "retry", "pylon/retry", "conversation", "events", "attach", "seenx", "pylon"]
    .flatMap((tail) => [`/v1/threads/th-1/${tail}`, `/v1/threads/th-1/${tail}/`, `/v1/threads/th.1/${tail}`]),
  "/v1/threads/th-1/pylon/retry/x", "/v2/threads/th-1", "v1/threads",
];

test("each route's path template matches the paths its old RegExp did, with the same thread captured", () => {
  assert.deepEqual(before.flatMap(([, , names]) => names).sort(), Object.keys(threadRoutes).sort());
  for (const [method, old, names] of before) {
    for (const path of corpus) {
      const was = old.exec(path);
      const now = names.flatMap((name) => {
        const route = threadRoutes[name];
        assert.equal(route.method, method, name);
        const m = pathPattern(route.path).exec(path);
        return m === null ? [] : [{ name, params: matchedParams(route.path, m) }];
      });
      assert.equal(now.length, was === null ? 0 : 1, `${method} ${path}`);
      if (was === null) continue;
      if (was[1] !== undefined) assert.deepEqual(now[0]!.params, { thread: was[1] }, `${method} ${path}`);
      if (was[2] !== undefined) assert.equal(now[0]!.name, was[2], `${method} ${path}`);
    }
  }
});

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
