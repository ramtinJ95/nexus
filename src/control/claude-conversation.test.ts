import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { appendFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { queryObjects } from "node:v8";
import { claudeConversations } from "./claude-conversation.ts";
import { openRegistry, type Registry } from "./registry.ts";
import type { Thread } from "../contract/threads.ts";
import { addThread, observeNode, seedRegistry, testProject, testRegistry, claudeWorkerAt } from "../test-support/registry-kit.ts";
import { transcriptStart, type WorkerEntry } from "./claude-transcript.ts";
import { maxEntries } from "../contract/streams.ts";
import { processStream } from "../backends/process-stream.ts";
import { claudeHook, claudeProjects } from "../../images/pylon/nexus-contract.ts";
import type { ImageId, LiveHash, NodeName } from "../foundation/ids.ts";
import type { ByteStream } from "../protocol/streams.ts";
import type { ProbeClient } from "../protocol/client.ts";
import { runningPylon, tempDir, until } from "../test-support/kit.ts";

const node = "rj-firebat" as NodeName;
const image: ImageId = "img-000000000000";
const session = "6f1c2a9e-3b7d-4e05-8c21-9d4b7a1e5f30";

const dir = await tempDir("nexus-claude-conversation-");

/** A registry whose node is online and runs the pylon of each Claude thread `claudeThread` adds. */
function openOnline(t: Pick<TestContext, "after">): Registry {
  return seedRegistry(testRegistry(t, join(dir, `${randomUUID()}.db`)), { nodes: [node] });
}

function claudeThread(registry: Registry): Thread {
  const { id, pylonId } = addThread(registry, { node, boot: { image }, claudePrompt: "hello" });
  claudeWorkerAt(registry, id, "started", { session });
  const pylons = [...registry.nodes.node(node)?.observation?.pylons ?? [], runningPylon(pylonId, { liveHash: "hash-1" as LiveHash, bootedAt: new Date().toISOString(), bootedFrom: { image, checkpoint: null } })];
  observeNode(registry, { node, probeBootId: "boot-1", artifacts: [image], pylons });
  return registry.threads.thread(id)!;
}

/** A probe whose transcript reads wait until the test fails them, as a pipe lost to the pylon does. */
function heldProbe() {
  const held: ((err: Error) => void)[] = [];
  let reads = 0;
  const probe: Pick<ProbeClient, "stream"> = {
    stream: () => new Promise<ByteStream>((_, reject) => { reads++; held.push(reject); }),
  };
  return { probe, held, reads: () => reads, lose: () => { for (const reject of held.splice(0)) reject(new Error("the pipe was lost")); } };
}

/** How many threads the service keeps a reader for, besides the active one whose ID marks its readers Map. */
function readersBesides(active: Thread): number {
  const maps = (queryObjects(Map, { format: "summary" }) as string[]).filter((m) => m.includes(`'${active.id}'`));
  assert.equal(maps.length, 1, "one Map holds the active thread's reader");
  return Number(/^Map\((\d+)\)/.exec(maps[0]!)![1]) - 1;
}

test("a transcript read that ends after the service and its registry closed settles without touching the registry", async () => {
  const registry = seedRegistry(openRegistry(join(dir, `${randomUUID()}.db`)), { nodes: [node] });
  const t = claudeThread(registry);
  const { probe, held, lose } = heldProbe();
  const logged: string[] = [];
  const conversations = claudeConversations({ log: (message) => { logged.push(message); }, registry, probes: new Map([[node, probe]]) });
  const read = conversations.refresh(t);
  await until("the read reaches the pylon", () => held.length === 1);
  registry.threads.setThreadStatus(t.id, "deleted");
  conversations.close();
  registry.close();
  lose();
  await assert.doesNotReject(read);
  assert.deepEqual(logged, [`${t.pylonId}: reading Claude's transcript failed, so it shows the last read: the pipe was lost`]);
});

test("a read skipped because no node lists the pylon running is logged once the hook reported a reply the store lacks", async (t) => {
  const registry = openOnline(t);
  const { id, pylonId } = addThread(registry, { node, boot: { image }, claudePrompt: "hello" });
  claudeWorkerAt(registry, id, "started", { session });
  const logged: string[] = [];
  const conversations = claudeConversations({ log: (message) => { logged.push(message); }, registry, probes: new Map([[node, heldProbe().probe]]) });
  t.after(() => conversations.close());
  await conversations.refresh(registry.threads.thread(id)!);
  assert.deepEqual(logged, [], "no reply was reported, so the stored transcript lacks none");
  registry.threads.recordReply(id, Date.now());
  await conversations.refresh(registry.threads.thread(id)!);
  await conversations.refresh(registry.threads.thread(id)!);
  assert.deepEqual(logged, [`${pylonId}: Claude's transcript was not read, as no node lists the pylon running, so it shows the last read, which lacks the turn that ended since`]);
});

test("a deleted thread's reader stays while a read runs, so a refresh meanwhile waits for it rather than reading at once", async (t) => {
  const registry = openOnline(t);
  const thread = claudeThread(registry);
  const { probe, held, reads, lose } = heldProbe();
  const logged: string[] = [];
  const conversations = claudeConversations({ log: (message) => { logged.push(message); }, registry, probes: new Map([[node, probe]]) });
  t.after(() => conversations.close());
  const first = conversations.refresh(thread);
  await until("the read reaches the pylon", () => held.length === 1);
  registry.threads.setThreadStatus(thread.id, "deleted");
  const second = conversations.refresh(thread);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(reads(), 1, "the refresh waits for the read that runs");
  lose();
  await Promise.all([first, second]);
  assert.equal(reads(), 1, "the refresh after it read nothing, as the thread was deleted by then");
  assert.deepEqual(logged, [`${thread.pylonId}: reading Claude's transcript failed, so it shows the last read: the pipe was lost`]);
});

test("a watch of a deleted thread keeps its reader, so closing the service still ends the watch", async () => {
  const registry = seedRegistry(openRegistry(join(dir, `${randomUUID()}.db`)), { nodes: [node] });
  const thread = claudeThread(registry);
  const conversations = claudeConversations({ log: assert.fail, registry, probes: new Map() });
  const watch = await conversations.watch(thread);
  watch.start(() => undefined);
  registry.threads.setThreadStatus(thread.id, "deleted");
  await conversations.refresh(thread);
  conversations.close();
  await watch.closed;
  registry.close();
});

test("a deleted thread's reader goes once its last read and its last watch end, and an active thread's stays", async (t) => {
  const registry = openOnline(t);
  const active = claudeThread(registry);
  const watched = claudeThread(registry);
  const read = claudeThread(registry);
  const { probe, held, lose } = heldProbe();
  const logged: string[] = [];
  const conversations = claudeConversations({ log: (message) => { logged.push(message); }, registry, probes: new Map([[node, probe]]) });
  t.after(() => conversations.close());
  await Promise.all([conversations.refresh(active), until("the active read reaches the pylon", () => held.length === 1).then(lose)]);

  const watch = await conversations.watch(watched);
  const reading = conversations.refresh(read);
  await until("the read reaches the pylon", () => held.length === 1);
  registry.threads.setThreadStatus(watched.id, "deleted");
  registry.threads.setThreadStatus(read.id, "deleted");
  await conversations.refresh(watched);
  assert.equal(readersBesides(active), 2, "the watched and the reading thread keep their readers");

  lose();
  await reading;
  assert.equal(readersBesides(active), 1, "the read ended, so its thread's reader went");
  await watch.stop();
  assert.equal(readersBesides(active), 0, "the watch ended, so its thread's reader went");
  assert.deepEqual(logged, [`${active.pylonId}: reading Claude's transcript failed, so it shows the last read: the pipe was lost`, `${read.pylonId}: reading Claude's transcript failed, so it shows the last read: the pipe was lost`]);
});

test("a watched thread's view, which reads on from the last one, holds what the registry stores as reads append, drop, replace or change session", async (t) => {
  const path = join(dir, `${randomUUID()}.db`);
  const registry = seedRegistry(testRegistry(t, path), { nodes: [node] });
  const thread = claudeThread(registry);
  const projects = await mkdtemp(join(dir, "projects-"));
  await mkdir(join(projects, "-home-user-workspace-repo"));
  const file = (id: string) => join(projects, "-home-user-workspace-repo", `${id}.jsonl`);
  const probe: Pick<ProbeClient, "stream"> = {
    stream: async (_, argv) => processStream(argv[0]!, argv.slice(1).map((arg) => arg === claudeProjects ? projects : arg), () => {}),
  };
  const conversations = claudeConversations({ log: assert.fail, registry, probes: new Map([[node, probe]]) });
  t.after(() => conversations.close());
  const reply = JSON.parse((await readFile(new URL("../fixtures/claude-transcript.jsonl", import.meta.url), "utf8")).split("\n")[40]!);
  const lines = (...texts: string[]) => texts.map((text, i) => `${JSON.stringify({ ...reply, uuid: `${text}-${i}`, message: { ...reply.message, id: `msg-${text}-${i}`, content: [{ type: "text", text }] } })}\n`).join("");
  const stored = () => ({ entries: registry.threads.claudeEntries(thread.id), dropped: registry.threads.claudeTranscript(thread.id)!.dropped });
  const shown = async () => {
    await conversations.refresh(thread);
    const { entries, dropped } = conversations.view(thread);
    return { entries, dropped };
  };
  const texts = (view: { entries: readonly WorkerEntry[] }) => view.entries.map((e) => e.kind === "reply" ? e.text : e.kind);

  await writeFile(file(session), lines("A", "Z"));
  const watch = await conversations.watch(thread);
  watch.start(() => undefined);
  assert.deepEqual(texts(await shown()), ["A", "Z"]);
  await appendFile(file(session), lines("C", "D"));
  assert.deepEqual(await shown(), stored(), "the entries a read appended");
  assert.deepEqual(texts(stored()), ["A", "Z", "C", "D"]);
  assert.deepEqual(await shown(), stored(), "a view with nothing new to read");
  await writeFile(file(session), lines("B", "Z"));
  assert.deepEqual(texts(await shown()), ["B", "Z"], "a replaced transcript that ends as the old one did");
  await appendFile(file(session), lines(...Array.from({ length: maxEntries }, (_, i) => `R${i}`)));
  const many = await shown();
  assert.deepEqual(many, stored());
  assert.deepEqual([many.dropped, texts(many)[0]], [2, "R0"], "a read past the most kept drops the oldest");
  await writeFile(file("another-session"), lines("E"));
  // A worker's session changes under no launch Nexus sends now, so the test writes it.
  const raw = new DatabaseSync(path);
  raw.prepare("UPDATE workers SET session = 'another-session' WHERE thread = ?").run(thread.id);
  raw.close();
  assert.deepEqual(texts(await shown()), ["E"], "another session's transcript");
  await watch.stop();
  await appendFile(file("another-session"), lines("F"));
  assert.deepEqual(await shown(), stored(), "an unwatched thread's view");
});

test("a read keeps a pull request Claude Code records only when it is of the thread's project's GitHub repository", async (t) => {
  const registry = seedRegistry(testRegistry(t, join(dir, `${randomUUID()}.db`)), { nodes: [node], project: testProject({ defaultNode: node, repoUrl: "https://github.com/acme/shop.git" }) });
  const thread = claudeThread(registry);
  const projects = await mkdtemp(join(dir, "projects-"));
  await mkdir(join(projects, "-home-user-workspace-repo"));
  const pr = (repo: string, number: number) => JSON.stringify({ type: "pr-link", sessionId: session, prNumber: number, prUrl: `https://github.com/${repo}/pull/${number}`, prRepository: repo, timestamp: "2026-11-09T02:00:00.000Z" });
  await writeFile(join(projects, "-home-user-workspace-repo", `${session}.jsonl`), [pr("acme/shop", 7), pr("someone/else", 8)].map((l) => `${l}\n`).join(""));
  const probe: Pick<ProbeClient, "stream"> = {
    stream: async (_, argv) => processStream(argv[0]!, argv.slice(1).map((arg) => arg === claudeProjects ? projects : arg), () => {}),
  };
  const conversations = claudeConversations({ log: assert.fail, registry, probes: new Map([[node, probe]]) });
  t.after(() => conversations.close());
  await conversations.refresh(thread);
  assert.deepEqual(conversations.view(thread).entries, [{ kind: "pull-request", at: Date.parse("2026-11-09T02:00:00.000Z"), number: 7, url: "https://github.com/acme/shop/pull/7", repository: "acme/shop" }]);
});

test("a pull request stored before the reader checked its repository shows only when it is of the project's, and every entry keeps its number", (t) => {
  const registry = seedRegistry(testRegistry(t, join(dir, `${randomUUID()}.db`)), { nodes: [node], project: testProject({ defaultNode: node, repoUrl: "git@github.com:acme/shop.git" }) });
  const thread = claudeThread(registry);
  const own: WorkerEntry = { kind: "pull-request", at: 2, number: 7, url: "https://github.com/acme/shop/pull/7", repository: "acme/shop" };
  const entries: WorkerEntry[] = [
    { kind: "pull-request", at: 1, number: 7, url: "https://evil.example/login", repository: "acme/shop" }, own,
    { kind: "pull-request", at: 3, number: 8, url: "https://github.com/someone/else/pull/8", repository: "someone/else" },
    { kind: "reply", at: 4, text: "Done." },
  ];
  registry.threads.appendClaudeRead(thread.id, { session, from: transcriptStart, entries, cursor: { ...transcriptStart, offset: 1 }, reset: false, readAt: 1 });
  const conversations = claudeConversations({ log: assert.fail, registry, probes: new Map() });
  t.after(() => conversations.close());
  const dropped = { kind: "record", type: "pr-link", summary: "a pull request link that is not of the project's repository" };
  assert.deepEqual(conversations.view(thread).entries, [{ ...dropped, at: 1 }, own, { ...dropped, at: 3 }, entries[3]]);
  assert.deepEqual(registry.threads.claudeEntries(thread.id, 2), [{ ...dropped, at: 3 }, entries[3]], "a read from a number starts at the same entry");
});

test("a read asks the pylon's hook which dialogs wait while a turn runs or waits or an ask is open, and its report opens the worker's question though the transcript holds no call yet", async (t) => {
  const registry = openOnline(t);
  const thread = claudeThread(registry);
  const projects = await mkdtemp(join(dir, "projects-"));
  await mkdir(join(projects, "-home-user-workspace-repo"));
  const reply = (await readFile(new URL("../fixtures/claude-transcript.jsonl", import.meta.url), "utf8")).split("\n")[40]!;
  await writeFile(join(projects, "-home-user-workspace-repo", `${session}.jsonl`), `${reply}\n`);
  let report: unknown[] = [];
  let exit = 0;
  let pulls = 0;
  const probe: Pick<ProbeClient, "stream"> = {
    async stream(_, argv) {
      if (argv[0] !== claudeHook) return processStream(argv[0]!, argv.slice(1).map((arg) => arg === claudeProjects ? projects : arg), () => {});
      pulls++;
      return processStream("sh", ["-c", 'printf "%s\n" "$0"; exit "$1"', JSON.stringify(report), String(exit)], () => {});
    },
  };
  const logged: string[] = [];
  const conversations = claudeConversations({ log: (message) => { logged.push(message); }, registry, probes: new Map([[node, probe]]) });
  t.after(() => conversations.close());
  let sequence = 0;
  const event = (kind: "session.turn-started" | "session.waiting" | "session.turn-ended") => registry.threads.reportSession(node, { sequence: ++sequence, pylon: thread.pylonId, time: Date.now(), event: { kind, session, at: Date.now() + sequence } });
  const asks = () => registry.questions.questions(thread.id).map((q) => q.id);
  const drink = { question: "Which drink?", header: "Drink", multiSelect: false, options: [{ label: "Tea", description: "Hot" }, { label: "Coffee", description: "Strong" }] };

  await conversations.refresh(thread);
  assert.equal(pulls, 0, "no turn runs or waits and no ask is open");
  event("session.turn-started");
  event("session.waiting");
  report = [{ session, toolUseId: "toolu_1", at: 5, input: { questions: [drink] } }];
  await conversations.refresh(thread);
  assert.deepEqual(registry.threads.claudeEntries(thread.id).map((e) => e.kind), ["reply"], "Claude has not written the call yet");
  assert.deepEqual(asks(), ["ask-toolu_1"]);
  assert.equal(registry.threads.attention(thread.id), "decision");

  report = [];
  exit = 1;
  await conversations.refresh(thread);
  assert.deepEqual(asks(), ["ask-toolu_1"], "a pull that failed keeps the last report");
  await conversations.refresh(thread);
  assert.deepEqual(logged, [`${thread.pylonId}: asking which of Claude's questions wait failed, so the last report stands: reading its waiting asks exited 1`], "a pull that fails the same way again is logged once");
  exit = 0;
  event("session.turn-ended");
  await conversations.refresh(thread);
  assert.deepEqual(asks(), [], "the open ask makes the read after the turn's end ask, and the hook reports none");
  const before = pulls;
  await conversations.refresh(thread);
  assert.equal(pulls, before, "an idle thread with no open ask is not asked");
});

/**
 * A Claude thread whose transcript holds a reply, a probe that reads it and answers the hook's `asks` with `report`,
 * and a reporter of the thread's session events.
 */
async function askingThread(t: { after(fn: () => void): void }) {
  const registry = openOnline(t);
  const thread = claudeThread(registry);
  const projects = await mkdtemp(join(dir, "projects-"));
  await mkdir(join(projects, "-home-user-workspace-repo"));
  const reply = (await readFile(new URL("../fixtures/claude-transcript.jsonl", import.meta.url), "utf8")).split("\n")[40]!;
  await writeFile(join(projects, "-home-user-workspace-repo", `${session}.jsonl`), `${reply}\n`);
  const state = { report: [] as unknown[], pulls: 0, reads: 0 };
  const probe: Pick<ProbeClient, "stream"> = {
    async stream(_, argv) {
      if (argv[0] !== claudeHook) {
        state.reads++;
        return processStream(argv[0]!, argv.slice(1).map((arg) => arg === claudeProjects ? projects : arg), () => {});
      }
      state.pulls++;
      return processStream("sh", ["-c", 'printf "%s\n" "$0"', JSON.stringify(state.report)], () => {});
    },
  };
  let sequence = 0;
  const event = (kind: "session.turn-started" | "session.heartbeat" | "session.waiting") => registry.threads.reportSession(node, { sequence: ++sequence, pylon: thread.pylonId, time: Date.now(), event: { kind, session, at: Date.now() + sequence } });
  return { registry, thread, probe, state, event };
}

const drink = { question: "Which drink?", header: "Drink", multiSelect: false, options: [{ label: "Tea", description: "Hot" }, { label: "Coffee", description: "Strong" }] };

test("a watched turn's reads ask the pylon's hook which dialogs wait once, and again only after a session event", async (t) => {
  const { registry, thread, probe, state, event } = await askingThread(t);
  event("session.turn-started");
  const conversations = claudeConversations({ log: assert.fail, registry, probes: new Map([[node, probe]]), workingReadMs: 10 });
  t.after(() => conversations.close());
  const watch = await conversations.watch(thread);
  watch.start(() => undefined);
  await until("the turn is read several times", () => state.reads >= 5);
  assert.equal(state.pulls, 1, "the reader's first read asks, and the working reads after it do not");
  event("session.heartbeat");
  await until("the read after the event asks", () => state.pulls === 2);
  const reads = state.reads;
  await until("the turn is read several times more", () => state.reads >= reads + 5);
  assert.equal(state.pulls, 2);
  await watch.stop();
});

test("a report of no waiting asks after one of none is not stored again", async (t) => {
  const { registry, thread, probe, state, event } = await askingThread(t);
  let stores = 0;
  const counted: Registry = { ...registry, questions: { ...registry.questions, setWaitingAsks: (...args) => (stores++, registry.questions.setWaitingAsks(...args)) } };
  event("session.turn-started");
  const conversations = claudeConversations({ log: assert.fail, registry: counted, probes: new Map([[node, probe]]) });
  t.after(() => conversations.close());
  await conversations.refresh(thread);
  event("session.heartbeat");
  await until("the read after the event asks", () => state.pulls === 2);
  await conversations.refresh(thread);
  assert.equal(stores, 1);
});

test("an ask withdrawn because no hook took its answer is asked again at the next read, with no session event, while the pylon still reports it", async (t) => {
  const { registry, thread, probe, state, event } = await askingThread(t);
  event("session.turn-started");
  event("session.waiting");
  state.report = [{ session, toolUseId: "toolu_1", at: 5, input: { questions: [drink] } }];
  const conversations = claudeConversations({ log: assert.fail, registry, probes: new Map([[node, probe]]) });
  t.after(() => conversations.close());
  const asks = () => registry.questions.questions(thread.id).map((q) => q.id);
  await conversations.refresh(thread);
  assert.deepEqual(asks(), ["ask-toolu_1"]);
  // As a delivery that gave up after 5 seconds does, while the hook may still wait, before the read it asked for.
  const read = conversations.refresh(thread);
  registry.questions.withdrawAsk("ask-toolu_1");
  assert.deepEqual(asks(), []);
  await read;
  assert.deepEqual(asks(), ["ask-toolu_1"]);
  state.report = [];
  await conversations.refresh(thread);
  assert.deepEqual(asks(), [], "the hook no longer waits");
  const pulls = state.pulls;
  await conversations.refresh(thread);
  assert.equal(state.pulls, pulls, "a read after an empty report asks no more");
});

test("a session event asks the pylon's hook again however many events come before it and however many retention drops", async (t) => {
  const { registry, thread, probe, state, event } = await askingThread(t);
  event("session.turn-started");
  const conversations = claudeConversations({ log: assert.fail, registry, probes: new Map([[node, probe]]) });
  t.after(() => conversations.close());
  await conversations.refresh(thread);
  await conversations.refresh(thread);
  assert.equal(state.pulls, 1, "the reader's first read asks, and the next does not");
  for (let i = 0; i < 10_002; i++) registry.threads.appendEvent("release.changed", null, {});
  registry.threads.retainEvents();
  state.report = [{ session, toolUseId: "toolu_1", at: 5, input: { questions: [drink] } }];
  event("session.heartbeat");
  await until("the read after the event asks", () => state.pulls === 2);
  await conversations.refresh(thread);
  assert.deepEqual(registry.questions.questions(thread.id).map((q) => q.id), ["ask-toolu_1"]);
});
