/** A thread whose worker is an ACP agent that control.json defines: its start, sends, abort and conversation through the API. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { claudeHook, claudeProjects, workersDir } from "../../../images/pylon/nexus-contract.ts";
import type { WorkerConversation } from "../../contract/worker-entry.ts";
import type { Thread } from "../../contract/threads.ts";
import type { WorkerEntry } from "../../contract/worker-entry.ts";
import type { CommandResult } from "../../protocol/commands.ts";
import { harnessDefinitionsSchema } from "../../protocol/agent-kinds.ts";
import { processStream } from "../../backends/process-stream.ts";
import { stoppedPylon, tempDir, testObservation, until } from "../../test-support/kit.ts";
import { claudeWorkerAt } from "../../test-support/registry-kit.ts";
import { callerOfAnswer, node, observeRunning, seedApi, sent, sharedProject, testApi, withThread } from "../../test-support/api-kit.ts";
import { peopleOf } from "../people.ts";
import { tailnet } from "../../test-support/people.ts";
import type { Person, ThreadId } from "../../foundation/ids.ts";
import type { PipelineItem } from "../../contract/projects.ts";

const fakeAgent = fileURLToPath(new URL("../../test-support/fake-acp-agent.mjs", import.meta.url));
/** The fake agent as control.json defines it, parsed as the control plane parses control.json. */
const harnesses = harnessDefinitionsSchema.parse({
  "fake-acp": { label: "Fake ACP", session: { command: "node" }, install: { kind: "none" }, worker: { driver: "acp", argv: ["node", fakeAgent] } },
});
const session = "5b1c7e0a-acp0-4f00-9d00-000000000001";

test("a start that names an ACP agent makes that agent's worker on its default model, and a start that names none starts what it did", async (t) => {
  const s = await withThread(t, { harnesses });
  const synced = await s.call("PUT", "/v1/own/setup", { files: [], leftOut: [], bundle: null, promptPrefix: { "claude-code": "/work-mode" } });
  assert.equal(synced.status, 200, JSON.stringify(synced.body));

  const started = await s.call("POST", "/v1/threads", { project: "acme", agent: "fake-acp", message: "fix the bug" });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const thread = started.body as Thread;
  assert.equal(thread.title, "fix the bug");
  assert.equal(thread.conversationId, null, "a worker thread starts no Nexus agent conversation");
  assert.deepEqual(s.registry.threads.claudeWorker(thread.id), { harness: "fake-acp", model: null, prompt: "fix the bug", state: "pending", session: null }, "no Claude prefix and no Claude model");
  assert.deepEqual(s.registry.threads.pylon(thread.pylonId)!.boot.harnesses, harnesses, "the pylon boots with the definition that names its driver");
  assert.deepEqual(s.calls.filter(([call]) => call === "send"), [], "the brief is the worker's first prompt, not a message to the Nexus agent");
  assert.equal((await s.call("GET", `/v1/threads/${thread.id}`)).body.worker.harness, "fake-acp");

  const modelled = await s.call("POST", "/v1/threads", { project: "acme", agent: "fake-acp", message: "fix it", model: "gemini-4-neon-high" });
  assert.equal(s.registry.threads.claudeWorker(modelled.body.id)!.model, "gemini-4-neon-high");
  const claude = await s.call("POST", "/v1/threads", { project: "acme", agent: "claude-code", message: "fix it" });
  assert.deepEqual(s.registry.threads.claudeWorker(claude.body.id), { harness: "claude-code", model: "claude-opus-5-5", prompt: "/work-mode fix it", state: "pending", session: null }, "naming Claude Code is a Claude worker start");
  const plain = await s.call("POST", "/v1/threads", { project: "acme", message: "fix it" });
  assert.equal(s.registry.threads.claudeWorker(plain.body.id), undefined, "no agent still starts the Nexus agent");
  assert.equal((await s.call("PUT", "/v1/own/setup", { files: [], leftOut: [], bundle: null, promptPrefix: { "fake-acp": "/plan" } })).status, 200);
  const prefixed = await s.call("POST", "/v1/threads", { project: "acme", agent: "fake-acp", message: "fix it" });
  assert.equal(s.registry.threads.claudeWorker(prefixed.body.id)!.prompt, "/plan fix it", "the agent's own prefix goes in front of its first prompt");

  const refusals: [Record<string, unknown>, RegExp][] = [
    [{ agent: "nosuch", message: "x" }, /^agent: no harness is named "nosuch"\. The harnesses are claude-code, pi, codex, antigravity, shell, fake-acp$/],
    [{ agent: "shell", message: "x" }, /^agent: a shell session cannot be a worker\. A worker runs claude-code, pi, codex, antigravity, fake-acp$/],
    [{ agent: "fake-acp", claude: "x" }, /agent starts that agent's worker with message as its first prompt/],
    [{ agent: "fake-acp", title: "no brief" }, /agent starts that agent's worker with message as its first prompt/],
    [{ agent: "fake-acp", message: "x", planning: true }, /agent starts that agent's worker, and planning a Nexus agent thread/],
    [{ agent: "Fake ACP", message: "x" }, /expected a harness ID/],
    [{ agent: "fake-acp", message: "fix\tit" }, /^fake-acp's first prompt, with project acme's standing rules if it has any, cannot be sent: the message holds a tab/],
    [{ agent: "fake-acp", message: "x".repeat(16_385) }, /expected string to have <=16384 characters\n  → at message$/],
    [{ agent: "claude-code", message: "fix\0it" }, /a worker prompt cannot hold a NUL character, which no command-line argument can\n  → at message$/],
    [{ agent: "fake-acp", message: "fix\0it" }, /a worker prompt cannot hold a NUL character, which no command-line argument can\n  → at message$/],
  ];
  const threads = s.registry.threads.threads().length;
  for (const [body, why] of refusals) {
    const refused = await s.call("POST", "/v1/threads", { project: "acme", ...body });
    assert.equal(refused.status, 400, JSON.stringify(body));
    assert.match(refused.body.error, why);
  }
  assert.equal((await s.call("PATCH", "/v1/projects/acme", { standingRules: "Keep\tthe indent." })).status, 200);
  const ruled = await s.call("POST", "/v1/threads", { project: "acme", agent: "fake-acp", message: "fix it" });
  assert.equal(ruled.status, 400, "a builder's first prompt carries the project's standing rules, which its send must take too");
  assert.match(ruled.body.error, /standing rules if it has any, cannot be sent: the message holds a tab/);
  assert.equal(s.registry.threads.threads().length, threads, "a refused start records nothing");
});

test("agent default starts the builder seat's agent, an explicit agent starts that one, and a start that names none keeps its meaning", async (t) => {
  const plain = await testApi(t, { harnesses });
  await seedApi(plain);
  const defaulted = await plain.call("POST", "/v1/threads", { project: "acme", agent: "default", message: "fix the bug" });
  assert.equal(defaulted.status, 201, JSON.stringify(defaulted.body));
  assert.equal(plain.registry.threads.claudeWorker(defaulted.body.id), undefined, "with no roles the builder seat is the Nexus agent");
  assert.equal(plain.fake.transcript(defaulted.body.id).messages[0]!.content, "fix the bug", "which gets the message as its first");
  const modelled = await plain.call("POST", "/v1/threads", { project: "acme", agent: "default", message: "fix it", model: "m-2" });
  assert.equal(modelled.status, 400);
  assert.match(modelled.body.error, /the builder seat is the Nexus agent/);

  const s = await testApi(t, { harnesses, controlRoles: { builder: { agent: "fake-acp", model: "m-1" } } });
  await seedApi(s);
  const seated = await s.call("POST", "/v1/threads", { project: "acme", agent: "default", message: "fix the bug" });
  assert.equal(seated.status, 201, JSON.stringify(seated.body));
  assert.deepEqual(s.registry.threads.claudeWorker(seated.body.id), { harness: "fake-acp", model: "m-1", prompt: "fix the bug", state: "pending", session: null }, "control.json's builder seat names the worker and its model");
  assert.equal(s.registry.threads.claudeWorker((await s.call("POST", "/v1/threads", { project: "acme", agent: "default", message: "fix it", model: "m-2" })).body.id)!.model, "m-2", "a start's model wins over the seat's");
  assert.equal(s.registry.threads.claudeWorker((await s.call("POST", "/v1/threads", { project: "acme", message: "fix it" })).body.id), undefined, "a start with no agent is still a Nexus agent thread");
  assert.equal(s.registry.threads.claudeWorker((await s.call("POST", "/v1/threads", { project: "acme", agent: "claude-code", message: "fix it" })).body.id)!.harness, "claude-code", "an explicit agent wins over the seat");
  assert.equal(s.registry.threads.claudeWorker((await s.call("POST", "/v1/threads", { project: "acme", claude: "fix it" })).body.id)!.harness, "claude-code");
  const long = await s.call("POST", "/v1/threads", { project: "acme", agent: "default", message: "x".repeat(16_385) });
  assert.equal(long.status, 400, "the seat's worker takes the message as a worker's first prompt is taken");
});

test("a pipeline item carries its agent, the builder seat's for default, and an item that names none starts what it did", async (t) => {
  const s = await testApi(t, { harnesses, pipeline: true, controlRoles: { builder: { agent: "fake-acp" } } });
  await seedApi(s);
  assert.equal((await s.call("PATCH", "/v1/projects/acme", { pipeline: { autoStart: true } })).status, 200);
  const add = async (body: Record<string, unknown>) => {
    const added = await s.call("POST", "/v1/items", { project: "acme", ...body });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    return added.body as PipelineItem;
  };
  const seated = await add({ title: "A", agent: "default", message: "Build A." });
  const named = await add({ title: "B", agent: "fake-acp", message: "Build B.", model: "m-1" });
  const none = await add({ title: "C", message: "Build C." });
  const claude = await add({ title: "D", claude: "Build D." });
  assert.deepEqual([seated, named, none, claude].map((i) => [i.agent, i.model]), [["fake-acp", null], ["fake-acp", "m-1"], [null, null], ["claude-code", "claude-opus-5-5"]]);
  await s.queue!.poll();
  const threadOf = async (i: PipelineItem) => ((await s.call("GET", `/v1/items/${i.id}`)).body as PipelineItem).thread as ThreadId;
  assert.deepEqual(s.registry.threads.claudeWorker(await threadOf(seated)), { harness: "fake-acp", model: null, prompt: "Build A.", state: "pending", session: null });
  assert.equal(s.registry.threads.claudeWorker(await threadOf(named))!.model, "m-1");
  assert.equal(s.registry.threads.claudeWorker(await threadOf(none)), undefined, "an item with no agent is a Nexus agent thread, as one added before items carried an agent is");
  assert.equal(s.fake.transcript(await threadOf(none)).messages[0]!.content, "Build C.");
  const items = s.registry.pipeline.items().length;
  for (const agent of ["nosuch", "shell"]) {
    const refused = await s.call("POST", "/v1/items", { project: "acme", title: "E", agent, message: "Build E." });
    assert.equal(refused.status, 400, `an item whose agent cannot be a worker is refused when added, not held: ${agent}`);
    assert.match(refused.body.error, /^agent: /);
  }
  assert.equal(s.registry.pipeline.items().length, items, "a refused item records nothing");
});

test("a queued start of agent default keeps the builder seat's agent, and its thread starts that worker", async (t) => {
  const s = await testApi(t, { harnesses, queue: true, controlRoles: { builder: { agent: "fake-acp", model: "m-1" } } });
  await seedApi(s);
  const builder = await s.call("POST", "/v1/threads", { project: "acme", title: "Builder" });
  const queued = await s.call("POST", "/v1/threads", { project: "acme", agent: "default", message: "fix the bug", after: [builder.body.id] });
  assert.equal(queued.status, 201, JSON.stringify(queued.body));
  const id = queued.body.id as ThreadId;
  assert.deepEqual([s.registry.queue.queuedThread(id)!.request.agent, s.registry.queue.queuedThread(id)!.request.model], ["fake-acp", "m-1"], "resolved when it is queued");
  const queuedCount = s.registry.queue.queuedThreads().length;
  for (const agent of ["nosuch", "shell"]) {
    const refused = await s.call("POST", "/v1/threads", { project: "acme", agent, message: "work", after: [builder.body.id] });
    assert.equal(refused.status, 400, `a queued start whose agent cannot be a worker is refused when it is queued: ${agent}`);
    assert.match(refused.body.error, /^agent: /);
  }
  assert.equal(s.registry.queue.queuedThreads().length, queuedCount, "and records nothing");
  assert.equal((await s.call("POST", `/v1/threads/${id}/start`)).status, 201);
  assert.deepEqual(s.registry.threads.claudeWorker(id), { harness: "fake-acp", model: "m-1", prompt: "fix the bug", state: "pending", session: null });
});

test("a repeat of a default start under its request ID is refused once the builder seat names another agent", async (t) => {
  const start = { project: "acme", agent: "default", message: "fix the bug", requestId: "r-seat" };
  const before = await testApi(t, { harnesses });
  await seedApi(before);
  assert.equal((await before.call("POST", "/v1/threads", start)).status, 201);
  assert.equal((await before.call("POST", "/v1/threads", start)).status, 201, "a repeat while the seat is the same answers its thread");
  await before.close();
  const after = await testApi(t, { harnesses, db: before.db, controlRoles: { builder: { agent: "fake-acp", model: "m-1" } } });
  const repeat = await after.call("POST", "/v1/threads", start);
  assert.equal(repeat.status, 409, "the Nexus agent thread it made never becomes the seat's new worker");
  assert.match(repeat.body.error, /with another body/);
});

test("on a shared install a start names only an agent whose definition is shared, as a session of it opens only then", async (t) => {
  const alice = tailnet.alice.UserProfile!.LoginName as Person;
  const both = { ...harnesses, ...harnessDefinitionsSchema.parse({ "shared-acp": { ...harnesses["fake-acp"], label: "Shared ACP", shared: true } }) };
  const s = await testApi(t, { harnesses: both, people: peopleOf({ [alice]: "admin" }), allowed: new Set(), whois: async () => callerOfAnswer(tailnet.alice) });
  await seedApi(s, sharedProject);
  const refused = await s.call("POST", "/v1/threads", { project: "acme", agent: "fake-acp", message: "fix it" });
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  assert.equal(refused.body.code, "pylon-agents-only");
  assert.match(refused.body.error, /^Fake ACP is off on a shared install, so no fake-acp worker starts there\. Start a Claude Code, Codex or Shared ACP worker instead$/);
  const started = await s.call("POST", "/v1/threads", { project: "acme", agent: "shared-acp", message: "fix it" });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  assert.equal(s.registry.threads.claudeWorker(started.body.id)!.harness, "shared-acp");
});

/** A started ACP worker thread whose pylon runs, with its log in a folder of this machine. */
async function withAcpWorker(t: import("node:test").TestContext) {
  const s = await withThread(t, { harnesses });
  const started = await s.call("POST", "/v1/threads", { project: "acme", agent: "fake-acp", message: "fix it" });
  const thread = started.body as Thread;
  claudeWorkerAt(s.registry, thread.id, "started", { session });
  const folder = await tempDir("nexus-acp-workers-", t);
  s.probePipes(async (argv) => processStream(argv[0]!, argv.slice(1).map((arg) => arg === workersDir ? folder : arg), () => {}));
  const c = { ...s, thread };
  observeRunning(c, {});
  return { ...c, log: join(folder, `${session}.jsonl`) };
}

test("an ACP worker's message and abort name its harness, so the probe reaches it through its driver", async (t) => {
  const s = await withAcpWorker(t);
  s.probeAnswers(async (command): Promise<CommandResult> => command.kind === "send-worker" ? sent("queued") : command.kind === "interrupt-worker" ? { kind: "interrupt-worker", outcome: "interrupted" } : assert.fail(command.kind));
  const message = await s.call("POST", `/v1/threads/${s.thread.id}/messages`, { text: "and the tests", requestId: "msg:1" });
  assert.equal(message.status, 202, JSON.stringify(message.body));
  assert.deepEqual(message.body, { worker: { session, outcome: "queued", resumed: false } });
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/abort`)).status, 204);
  assert.deepEqual(s.commands, [
    [s.thread.pylonId, { kind: "send-worker", session, text: "and the tests", requestId: "msg:1", harness: "fake-acp" }],
    [s.thread.pylonId, { kind: "interrupt-worker", session, harness: "fake-acp" }],
  ]);
});

test("an ACP worker's conversation is its log, read from the running pylon, kept while it is paused, with a bad line shown as a record", async (t) => {
  const s = await withAcpWorker(t);
  const entries: WorkerEntry[] = [
    { kind: "prompt", at: 1_000, text: "fix it", from: "person" },
    { kind: "tool", at: 1_100, id: "call-1", name: "edit", input: { path: "a.ts" } },
    { kind: "result", at: 1_200, toolUseId: "call-1", output: "edited a.ts", isError: false },
    { kind: "reply", at: 1_300, text: "Fixed." },
    { kind: "usage", at: 1_400, input: 11, output: 3, cacheWrite: 0, cacheRead: 0 },
    { kind: "turn", at: 1_400, durationMs: 400 },
  ];
  await writeFile(s.log, entries.map((e) => `${JSON.stringify(e)}\n`).join(""));
  const first = (await s.call("GET", `/v1/threads/${s.thread.id}/conversation`)).body as WorkerConversation;
  assert.equal(first.harness, "fake-acp");
  assert.deepEqual(first.entries, entries);
  assert.equal(first.session, session);

  const reads = s.streams.length;
  await appendFile(s.log, `${JSON.stringify({ kind: "pull-request", at: 1_500, number: 9, url: "https://github.com/acme/repo/pull/9", repository: "acme/repo" })}\n`);
  s.registry.threads.reportSession(node, { sequence: 1, pylon: s.thread.pylonId, time: Date.now(), event: { kind: "session.turn-started", session } });
  await until("the session event is followed by a read", () => s.streams.length > reads);
  await until("the read is stored", () => s.registry.threads.claudeEntries(s.thread.id).length === entries.length + 1);
  assert.deepEqual(s.registry.threads.claudeEntries(s.thread.id).at(-1)!.kind, "record", "the bridge writes no pull request, so a line that says one is shown, not believed");
  assert.deepEqual(s.registry.threads.claudePullRequests(s.thread.id), []);
  assert.ok(s.streams.every(([, argv]) => argv[0] !== claudeHook && !argv.includes(claudeProjects)), "it reads no Claude transcript, and a running turn asks no Claude hook");

  s.registry.threads.ingested(testObservation(node, { pylons: [stoppedPylon(s.thread.pylonId)] }), []);
  const streams = s.streams.length;
  const paused = (await s.call("GET", `/v1/threads/${s.thread.id}/conversation`)).body as WorkerConversation;
  assert.equal(s.streams.length, streams, "a paused pylon is not read");
  assert.deepEqual(paused.entries.slice(0, entries.length), entries);
  assert.deepEqual(s.commands, [], "reading is never a command");
});
