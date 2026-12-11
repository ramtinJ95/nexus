import { test } from "node:test";
import { operator } from "./people.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { turnGate } from "./drain.ts";
import { fakeHarness } from "../test-support/fake-harness.ts";
import { checkCaller, reviewerCaller, verifyCaller } from "./agent-protocol.ts";
import type { PullRequest } from "../contract/threads.ts";
import { openRegistry, type Registry } from "./registry.ts";
import { testPr, testPylon, testReview, testThread } from "../test-support/registry-kit.ts";
import { queuedView, threadQueue, waitOf } from "./queue.ts";
import type { QueuedRecord } from "./queue-store.ts";
import { personPhase } from "./review-model.ts";
import type { Phase } from "../contract/reviews.ts";
import { threadStarter } from "./threads.ts";
import { soloPolicy } from "./install-policy.ts";
import type { StartRequest } from "./start-request.ts";
import type { NodeName, ProjectId, PylonId, TailnetNodeId, ThreadId } from "../foundation/ids.ts";
import { tempDir, testCapacity, testImage, testObservation } from "../test-support/kit.ts";
import { maxPromptChars } from "../protocol/commands.ts";
import { harnessDefinitionsSchema } from "../protocol/agent-kinds.ts";
import type { HarnessDefinitions } from "../protocol/harnesses.ts";
import { operatorModels as models } from "../test-support/api-kit.ts";

const node = "rj-firebat" as NodeName;
const project = {
  id: "acme" as ProjectId, repoUrl: null, defaultBranch: "main", defaultNode: node, resources: { cpus: 2, memoryGiB: 4, diskGiB: 10 },
  allowedHosts: [], secrets: [], logins: [], preSetup: null,
};
const image = testImage({ id: "img-000000000000", sha256: "0".repeat(64) });
const dotfiles = { repo: "https://example.com/dotfiles.git", ref: "main" };
const laptop = "nLAPTOP";

function fixture(t: import("node:test").TestContext, path = ":memory:", harnesses?: HarnessDefinitions) {
  const registry = openRegistry(path, undefined, undefined, undefined, harnesses);
  t.after(() => { try { registry.close(); } catch { /* closed by a restart */ } });
  registry.nodes.upsertNode({ name: node, tailnetHost: "rj-firebat.tail.ts.net", tailnetNodeId: "nFIREBAT" as TailnetNodeId });
  if (registry.projects.project(project.id) === undefined) {
    registry.projects.createProject(project);
    registry.images.saveImage(image, null);
    registry.images.setCurrentImage(image.id);
  }
  const fake = fakeHarness();
  let draining = false;
  let promptPrefix: string | null = null;
  const setups = {
    stored: async () => ({ files: [], leftOut: [], bundle: null, ...promptPrefix === null ? {} : { promptPrefix: { "claude-code": promptPrefix } } }),
    frozen: async () => ({ files: [], bundle: null, promptPrefix: promptPrefix === null ? null : { "claude-code": promptPrefix } }),
  };
  const gate = turnGate(() => draining);
  const start = threadStarter({ guide: undefined, registry, harness: fake.harness, mirror: { setupInputs: () => Promise.reject(new Error("a scratch project has no remote")) }, dotfiles, wake: () => {}, policy: soloPolicy, setups });
  let held: Promise<void> | null = null;
  let sending: Promise<void> | null = null;
  const starts: ThreadId[] = [];
  const sent: [ThreadId, string, string][] = [];
  const queue = () => threadQueue({
    registry, gate, log: () => {}, policy: soloPolicy, setups, models,
    async startThread(s) {
      starts.push(s.queued!);
      await held;
      return start(s);
    },
    async send(id, text, requestId) {
      sent.push([id, text, requestId]);
      await sending;
      return fake.harness.send(id, text, requestId, "followUp");
    },
  });
  /** A predecessor thread with a row of its own, as any started thread has. */
  function thread(id: string, startedBy = laptop): ThreadId {
    const t = testThread({ id: id as ThreadId, title: `Thread ${id}`, project: project.id, startedBy, createdAt: 1, lastHumanActivityAt: 1 });
    const pylon = testPylon(t, { node, liveHash: "hash", boot: { repo: { kind: "empty", branch: "main" } } });
    registry.threads.createThread(t, pylon);
    return t.id;
  }
  const pr = (number: number, state: PullRequest["state"]): PullRequest => testPr({ repo: "acme/acme", number, title: `PR ${number}`, state });
  function links(id: ThreadId, ...prs: PullRequest[]) {
    registry.prWatches.savePrWatch(id, { links: prs.map((p) => ({ pr: p, seen: [], failed: false })), commentWakes: 0, pending: null, error: null });
  }
  function review(id: ThreadId, phase: Phase, merged: string | null = null) {
    registry.reviews.saveReview(testReview({
      id: `r-${id}`, expect: "", sent: 0, builder: id, reviewer: `${id}-reviewer` as ThreadId, pr: { repo: "acme/acme", number: 9, url: "", title: "", branch: "feature" },
      models: { builder: "a", reviewer: "b" }, rounds: [], merged, phase,
    }));
  }
  const request = (over: Partial<StartRequest> = {}): StartRequest => ({ project: project.id, title: "After", ...over });
  return {
    registry, fake, queue, thread, pr, links, review, request, starts, sent,
    set draining(d: boolean) { draining = d; },
    set promptPrefix(p: string | null) { promptPrefix = p; },
    /** Holds every start until the returned function is called. */
    holdStarts() {
      const gate = Promise.withResolvers<void>();
      held = gate.promise;
      return () => { held = null; gate.resolve(); };
    },
    /** Holds every send until the returned function is called. */
    holdSends() {
      const gate = Promise.withResolvers<void>();
      sending = gate.promise;
      return () => { sending = null; gate.resolve(); };
    },
  };
}

const wait = (registry: Registry, id: string) => { const { state, why } = waitOf(registry, id as ThreadId); return `${state}: ${why}`; };

test("a predecessor is waiting, landed or blocked by what its thread, review and pull requests say now", async (t) => {
  const f = fixture(t);
  const q = f.queue();
  assert.equal(wait(f.registry, "th-none"), "blocked: does not exist");
  const queued = await q.add(f.request(), null, [f.thread("th-a")], { caller: laptop, owner: operator });
  assert.equal(wait(f.registry, queued.id), "waiting: is queued");
  q.setStatus(queued.id, "archived");
  assert.equal(wait(f.registry, queued.id), "blocked: was cancelled while queued");
  q.setStatus(queued.id, "deleted");
  assert.equal(wait(f.registry, queued.id), "blocked: was deleted while queued");

  const a = "th-a" as ThreadId;
  assert.equal(wait(f.registry, a), "waiting: has no pull request yet");
  f.links(a, f.pr(3, "open"));
  assert.equal(wait(f.registry, a), "waiting: PR #3 is open");
  f.links(a, f.pr(3, "closed"));
  assert.equal(wait(f.registry, a), "blocked: PR #3 closed without merging");
  f.links(a, f.pr(3, "closed"), f.pr(4, "open"));
  assert.equal(wait(f.registry, a), "waiting: PR #4 is open", "a new PR after a closed one is waited for");
  f.links(a, f.pr(3, "merged"), f.pr(4, "open"));
  assert.equal(wait(f.registry, a), "waiting: PR #4 is open", "a merged PR lands the thread only once none is open");
  f.links(a, f.pr(3, "merged"), f.pr(4, "closed"));
  assert.equal(wait(f.registry, a), "landed: PR #3 merged");

  const b = f.thread("th-b");
  f.links(b, f.pr(5, "open"));
  f.review(b, personPhase("rounds", "the rounds ran out"));
  assert.equal(wait(f.registry, b), "blocked: its review ended for the person: the rounds ran out");
  f.review(b, { kind: "landed", commit: "m" }, "m");
  assert.equal(wait(f.registry, b), "landed: PR #9 merged");
  f.review(b, { kind: "merged" });
  assert.equal(wait(f.registry, b), "landed: PR #9 merged", "a review that saw its PR merged outside it");

  const c = f.thread("th-c");
  f.links(c, f.pr(6, "open"));
  f.registry.threads.setThreadStatus(c, "archived");
  assert.equal(wait(f.registry, c), "blocked: is archived and its pull request did not merge");
  f.links(c, f.pr(6, "merged"));
  assert.equal(wait(f.registry, c), "landed: PR #6 merged", "a merge wins over an archive");
  const d = f.thread("th-d");
  f.registry.threads.setThreadStatus(d, "deleted");
  assert.equal(wait(f.registry, d), "blocked: is deleted and its pull request did not merge");
});

test("a queue record is checked as a start is, and freezes the size the project has then", async (t) => {
  const f = fixture(t);
  const q = f.queue();
  const a = f.thread("th-a");
  const refused = (fn: () => Promise<unknown>, kind: string, message: RegExp) => assert.rejects(fn, (err: { kind?: string; message: string }) => err.kind === kind && message.test(err.message));
  await refused(() => q.add(f.request(), null, ["th-none"], { caller: laptop, owner: operator }), "missing", /no thread th-none/);
  await refused(() => q.add(f.request({ project: "nope" }), null, [a], { caller: laptop, owner: operator }), "missing", /no project nope/);
  await refused(() => q.add(f.request({ node: "nowhere" }), null, [a], { caller: laptop, owner: operator }), "invalid", /no node nowhere/);
  await refused(() => q.add(f.request({ commit: "abc" }), null, [a], { caller: laptop, owner: operator }), "invalid", /scratch project/);
  await refused(() => q.add(f.request({ claude: "fix it" }), "Fix it.", [a], { caller: laptop, owner: operator }), "invalid", /message is for a Nexus agent thread/);
  await refused(() => q.add(f.request({ claude: "fix it", model: "claude-fable-5-1" }), null, [a], { caller: laptop, owner: operator }), "invalid", /^model claude-fable-5-1 is denied by fable in the deniedModels of \S+claude-managed-settings\.json, so Claude Code in a pylon would run another model in its place/);
  await refused(() => q.add(f.request(), null, [f.thread("th-review", reviewerCaller)], { caller: laptop, owner: operator }), "invalid", /reviewer, check or verify thread/);
  await refused(() => q.add(f.request(), null, [f.thread("th-check", checkCaller)], { caller: laptop, owner: operator }), "invalid", /reviewer, check or verify thread/);
  await refused(() => q.add(f.request(), null, [f.thread("th-verify", verifyCaller)], { caller: laptop, owner: operator }), "invalid", /reviewer, check or verify thread/);
  assert.deepEqual(f.registry.queue.queuedThreads(), [], "a refused start records nothing");

  const record = await q.add(f.request({ resources: { cpus: 4 } }), "Fix it.", [a, a], { caller: laptop, owner: operator });
  assert.deepEqual(record.after, [a]);
  assert.deepEqual(record.request, { project: project.id, title: "After", resources: { cpus: 4, memoryGiB: 4, diskGiB: 10 } });
  const nested = await q.add(f.request({ resources: { nestedVirtualization: true } }), null, [a], { caller: laptop, owner: operator });
  assert.deepEqual(nested.request.resources, { ...project.resources, nestedVirtualization: true }, "the queue fills a size as a start does");
  assert.match(record.id, /^th-[0-9a-f]{12}$/);
  assert.deepEqual(f.registry.queue.queuedThread(record.id), record);
  assert.equal(queuedView(f.registry, record).node, node, "a start that names no node shows the project's default");
  assert.equal(f.registry.threads.thread(record.id), undefined, "a queued thread has no row");
  assert.deepEqual(f.registry.threads.threads().map((x) => x.id).sort(), ["th-a", "th-check", "th-review", "th-verify"]);
  assert.equal(queuedView(f.registry, record).harness, null, "a Nexus agent queued thread has harness null");
  const claude = await q.add(f.request({ claude: "Fix it", node: "auto" }), null, [record.id], { caller: laptop, owner: operator });
  assert.deepEqual(queuedView(f.registry, f.registry.queue.queuedThread(claude.id)!), {
    id: claude.id, title: "After", project: project.id, startedBy: laptop, owner: operator, createdAt: claude.createdAt, status: "queued", after: [record.id],
    waits: [{ thread: record.id, state: "waiting", why: "is queued" }], blocked: false, node: "auto", worker: "worker", harness: "claude-code", model: "claude-opus-5-5",
    prompt: "Fix it", branch: null, commit: null, resources: project.resources, startNow: null, lastError: null,
  });
  const codex = await q.add(f.request({ agent: "codex", claude: "Ship it", node: "auto" }), null, [record.id], { caller: laptop, owner: operator });
  assert.equal(queuedView(f.registry, f.registry.queue.queuedThread(codex.id)!).harness, "codex");
  await q.poll();
  assert.deepEqual(f.starts, [], "nothing starts before its predecessors land");
});

test("a queued thread starts once its predecessor's PR merged, as the PR watch or the review loop saw it, and starts like any start", async (t) => {
  const f = fixture(t);
  const q = f.queue();
  const a = f.thread("th-a");
  const b = f.thread("th-b");
  const first = await q.add(f.request({ title: "After A" }), null, [a], { caller: laptop, owner: operator });
  const second = await q.add(f.request({ title: "After B", claude: "Fix it" }), null, [b], { caller: laptop, owner: operator });
  f.links(a, f.pr(3, "open"));
  await q.poll();
  assert.deepEqual(f.starts, []);
  f.links(a, f.pr(3, "merged"));
  await q.poll();
  assert.deepEqual(f.starts, [first.id]);
  const started = f.registry.threads.thread(first.id)!;
  assert.equal(started.title, "After A");
  assert.equal(started.startedBy, laptop, "the person who queued it started it");
  assert.equal(started.pylonId, `pylon-${first.id}`);
  assert.deepEqual(started.placement, { how: "default", node }, "a start that named no node is placed as one on the project's default");
  assert.deepEqual(f.registry.threads.pylon(started.pylonId)!.boot.resources, project.resources);
  assert.equal(f.registry.queue.queuedThread(first.id)!.status, "started");
  assert.deepEqual(f.fake.calls[0], ["start", { threadId: first.id, pylonId: started.pylonId }]);

  f.review(b, { kind: "landed", commit: "m" }, "m");
  await q.poll();
  assert.deepEqual(f.starts, [first.id, second.id]);
  assert.equal(f.registry.threads.worker(second.id)?.prompt, "Fix it", "a Claude worker starts with its recorded prompt");
  await q.poll();
  assert.deepEqual(f.starts, [first.id, second.id], "a started thread never starts again");
});

test("a closed PR blocks the queued thread and a reopened one unblocks it, and so does an archive before the merge but not after it", async (t) => {
  const f = fixture(t);
  const q = f.queue();
  const a = f.thread("th-a");
  const b = f.thread("th-b");
  const record = await q.add(f.request(), null, [a, b], { caller: laptop, owner: operator });
  const view = () => queuedView(f.registry, f.registry.queue.queuedThread(record.id)!);
  f.links(a, f.pr(3, "closed"));
  f.links(b, f.pr(4, "merged"));
  await q.poll();
  assert.equal(view().blocked, true);
  assert.deepEqual(view().waits.map((w) => w.state), ["blocked", "landed"]);
  assert.equal(view().status, "queued", "a blocked thread stays queued");
  f.links(a, f.pr(3, "open"));
  assert.equal(view().blocked, false, "a reopened PR unblocks it");
  f.registry.threads.setThreadStatus(a, "archived");
  await q.poll();
  assert.equal(view().blocked, true);
  assert.deepEqual(f.starts, []);
  f.links(a, f.pr(3, "merged"));
  await q.poll();
  assert.deepEqual(f.starts, [record.id], "a predecessor archived once its PR merged still landed");
});

test("a chain starts in order: C after B, which is queued after A", async (t) => {
  const f = fixture(t);
  const q = f.queue();
  const a = f.thread("th-a");
  const b = await q.add(f.request({ title: "B" }), null, [a], { caller: laptop, owner: operator });
  const c = await q.add(f.request({ title: "C" }), null, [b.id], { caller: laptop, owner: operator });
  assert.deepEqual(queuedView(f.registry, f.registry.queue.queuedThread(c.id)!).waits, [{ thread: b.id, state: "waiting", why: "is queued" }]);
  f.links(a, f.pr(3, "merged"));
  await q.poll();
  assert.deepEqual(f.starts, [b.id]);
  assert.equal(wait(f.registry, b.id), "waiting: has no pull request yet");
  f.links(b.id, f.pr(4, "merged"));
  await q.poll();
  assert.deepEqual(f.starts, [b.id, c.id]);
});

test("two passes and a start-queued at once start the thread once", async (t) => {
  const f = fixture(t);
  const one = f.queue();
  const other = f.queue();
  const a = f.thread("th-a");
  const record = await one.add(f.request(), null, [a], { caller: laptop, owner: operator });
  f.links(a, f.pr(3, "merged"));
  const release = f.holdStarts();
  const passes = [one.poll(), one.poll()];
  const now = one.startNow(record.id, "nPHONE");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.starts, [record.id], "one queue shares its start in flight");
  const late = other.startNow(record.id, "nPHONE");
  release();
  await Promise.all(passes);
  assert.equal((await now).id, record.id);
  await assert.rejects(late, /no longer queued/, "another queue's start loses to the transaction that marked it started");
  assert.equal(f.registry.threads.threads().filter((x) => x.id === record.id).length, 1);
  assert.deepEqual(f.registry.queue.queuedThread(record.id)!.startNow, { by: "nPHONE", at: f.registry.queue.queuedThread(record.id)!.startNow!.at });
  await assert.rejects(one.startNow(record.id, "nPHONE"), (err: { kind?: string; message: string }) => err.kind === "conflict" && /has started/.test(err.message), "a started thread is no longer queued");
});

test("archiving a queued thread while its start is in flight leaves no thread row", async (t) => {
  const f = fixture(t);
  const q = f.queue();
  const record = await q.add(f.request(), null, [f.thread("th-a")], { caller: laptop, owner: operator });
  const release = f.holdStarts();
  const started = q.startNow(record.id, laptop);
  await new Promise((resolve) => setImmediate(resolve));
  q.setStatus(record.id, "archived");
  release();
  await assert.rejects(started, /no longer queued/);
  assert.equal(f.registry.threads.thread(record.id), undefined);
  assert.equal(f.registry.threads.pylon(`pylon-${record.id}` as PylonId), undefined);
  assert.equal(f.registry.queue.queuedThread(record.id)!.status, "archived");
  assert.throws(() => q.setStatus(record.id, "archived"), /is cancelled/);
  q.setStatus(record.id, "queued");
  assert.equal(f.registry.queue.queuedThread(record.id)!.status, "queued", "unarchive queues it again");
  await q.startNow(record.id, laptop);
  assert.equal(f.registry.threads.thread(record.id)?.id, record.id, "the conversation made by the start that lost is reused");
});

test("a cancelled thread cannot be queued again while the start from before its cancel is in flight, so that start never commits", async (t) => {
  const f = fixture(t);
  const q = f.queue();
  const record = await q.add(f.request(), null, [f.thread("th-a")], { caller: laptop, owner: operator });
  const release = f.holdStarts();
  const started = q.startNow(record.id, laptop);
  await new Promise((resolve) => setImmediate(resolve));
  q.setStatus(record.id, "archived");
  assert.throws(() => q.setStatus(record.id, "queued"), (err: { kind?: string; message: string }) => err.kind === "conflict" && /still in flight/.test(err.message));
  release();
  await assert.rejects(started, /no longer queued/);
  assert.equal(f.registry.threads.thread(record.id), undefined);
  q.setStatus(record.id, "queued");
  assert.equal(f.registry.queue.queuedThread(record.id)!.status, "queued", "once the start settled, it queues again");
});

test("a start refused while a deploy drains stays queued with why, and the next pass starts it", async (t) => {
  const f = fixture(t);
  const q = f.queue();
  const a = f.thread("th-a");
  const record = await q.add(f.request(), null, [a], { caller: laptop, owner: operator });
  f.links(a, f.pr(3, "merged"));
  f.draining = true;
  await q.poll();
  assert.equal(f.registry.threads.thread(record.id), undefined);
  assert.match(f.registry.queue.queuedThread(record.id)!.lastError!, /draining for deployment/);
  assert.equal(f.registry.queue.queuedThread(record.id)!.status, "queued");
  f.draining = false;
  await q.poll();
  assert.equal(f.registry.threads.thread(record.id)?.id, record.id);
  assert.equal(f.registry.queue.queuedThread(record.id)!.lastError, null, "the start clears why the last attempt failed");
});

test("an auto start with no node that has room stays queued, then starts once room appears", async (t) => {
  const f = fixture(t);
  const q = f.queue();
  const a = f.thread("th-a");
  const record = await q.add(f.request({ node: "auto" }), null, [a], { caller: laptop, owner: operator });
  f.links(a, f.pr(3, "merged"));
  await q.poll();
  assert.match(f.registry.queue.queuedThread(record.id)!.lastError!, /no node can run this pylon: rj-firebat is offline/);
  await assert.rejects(q.startNow(record.id, laptop), /no node can run this pylon/);
  assert.equal(f.registry.queue.queuedThread(record.id)!.status, "queued");
  const capacity = testCapacity({ diskFreeGiB: 200 });
  f.registry.threads.apply({ record: "node", node, state: "online", capacity });
  f.registry.threads.ingested(testObservation(node, { observedAt: "2027-01-01T00:01:00Z", capacity, artifacts: [image.id] }), []);
  await q.poll();
  assert.equal(f.registry.threads.thread(record.id)?.placement?.how, "auto");
});

test("a queued builder does not start while a review's gate pylon waits for room, and starts once it took it", async (t) => {
  const f = fixture(t);
  const q = f.queue();
  const a = f.thread("th-a");
  f.links(a, f.pr(3, "merged"));
  const record = await q.add(f.request(), null, [a], { caller: laptop, owner: operator });
  const gated = f.thread("th-gated");
  f.review(gated, { kind: "verifying", startedAt: 1, thread: null, refused: "no node can run this pylon: rj-firebat is overcommitted", room: true });
  await q.poll();
  assert.deepEqual(f.starts, [], "the verify pylon gets the room first");
  assert.deepEqual(queuedView(f.registry, f.registry.queue.queuedThread(record.id)!).waits.at(-1), { thread: gated, state: "waiting", why: "PR #9's verify pylon waits for a node to have room, which goes to it first" }, "the thread says what it waits for");
  const now = await q.add(f.request({ title: "Now" }), null, [a], { caller: laptop, owner: operator });
  await q.startNow(now.id, laptop);
  assert.deepEqual(f.starts, [now.id], "the person's start now does not wait");
  f.review(gated, { kind: "verifying", startedAt: 2, thread: "th-verify-1" as ThreadId });
  await q.poll();
  assert.deepEqual(f.starts, [now.id, record.id]);

  const first = await q.add(f.request({ title: "First" }), null, [a], { caller: laptop, owner: operator });
  const second = await q.add(f.request({ title: "Second" }), null, [a], { caller: laptop, owner: operator });
  const release = f.holdStarts();
  const pass = q.poll();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.starts.slice(2), [first.id]);
  f.review(gated, { kind: "verifying", startedAt: 3, thread: null, refused: "no node can run this pylon: rj-firebat is overcommitted", room: true });
  release();
  await pass;
  assert.deepEqual(f.starts.slice(2), [first.id], "a wait saved while a start was in flight holds the next start");
  assert.equal(f.registry.queue.queuedThread(second.id)!.status, "queued");

  f.review(gated, { kind: "reviewing", check: { startedAt: 4, thread: null, refused: "no node has room for this pylon: rj-firebat is overcommitted", room: true } });
  await q.poll();
  assert.deepEqual(f.starts.slice(2), [first.id], "a check beside the reviewer that waits for room holds the queue too");
  f.review(gated, { kind: "reviewing", check: { startedAt: 4, thread: null, refused: "no node has room for this pylon: rj-firebat is offline" } });
  await q.poll();
  assert.deepEqual(f.starts.slice(2), [first.id, second.id], "a refusal room cannot end holds nothing");
});

test("a Nexus agent thread's first message is sent once under its queued request ID, and again under it after a crash", async (t) => {
  const f = fixture(t);
  const a = f.thread("th-a");
  const record = await f.queue().add(f.request(), "Fix the checkout.\nThen push.", [a], { caller: laptop, owner: operator });
  f.links(a, f.pr(3, "merged"));
  await f.queue().poll();
  assert.deepEqual(f.sent, [[record.id, "Fix the checkout.\nThen push.", `queued:${record.id}`]]);
  assert.equal(f.registry.queue.queuedThread(record.id)!.firstMessage, "sent");
  await f.queue().poll();
  assert.equal(f.sent.length, 1);

  f.registry.queue.saveQueued({ ...f.registry.queue.queuedThread(record.id)!, firstMessage: "pending" });
  await f.queue().poll();
  assert.deepEqual(f.sent[1], [record.id, "Fix the checkout.\nThen push.", `queued:${record.id}`], "a send the crash may have cut off goes again under the same ID");
  assert.equal(f.registry.queue.queuedThread(record.id)!.firstMessage, "sent");
});

test("a start-queued and a pass while its first message is in flight send it once", async (t) => {
  const f = fixture(t);
  const q = f.queue();
  const record = await q.add(f.request(), "Fix the checkout.", [f.thread("th-a")], { caller: laptop, owner: operator });
  const release = f.holdSends();
  const started = q.startNow(record.id, laptop);
  while (f.sent.length === 0) await new Promise((resolve) => setImmediate(resolve));
  const pass = q.poll();
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
  release();
  await Promise.all([started, pass]);
  assert.equal(f.sent.length, 1);
  assert.equal(f.registry.queue.queuedThread(record.id)!.firstMessage, "sent");
});

test("a queued thread survives a restart, and a pass after it starts the thread", async (t) => {
  const dir = await tempDir("nexus-queue-", t);
  const path = join(dir, "registry.db");
  const before = fixture(t, path);
  const a = before.thread("th-a");
  const record = await before.queue().add(before.request(), null, [a], { caller: laptop, owner: operator });
  before.registry.close();
  const after = fixture(t, path);
  assert.deepEqual(after.registry.queue.queuedThread(record.id), record);
  after.links(a, after.pr(3, "merged"));
  await after.queue().poll();
  assert.equal(after.registry.threads.thread(record.id)?.id, record.id);
  assert.equal(after.registry.queue.queuedThread(record.id)!.status, "started");
});

test("a queue record's status moves only as archive, unarchive and delete allow", async (t) => {
  const f = fixture(t);
  const q = f.queue();
  const record: QueuedRecord = await q.add(f.request(), null, [f.thread("th-a")], { caller: laptop, owner: operator });
  assert.throws(() => q.setStatus(record.id, "queued"), /is queued, not cancelled/);
  assert.throws(() => q.setStatus("th-none" as ThreadId, "archived"), /no queued thread th-none/);
  assert.equal(q.setStatus(record.id, "deleted").status, "deleted");
  assert.throws(() => q.setStatus(record.id, "deleted"), /is deleted/);
  assert.throws(() => q.setStatus(record.id, "queued"), /is deleted, not cancelled/);
});

test("queue admission checks the owner's configured prefix, and a prefix set before start holds the queued item instead of retrying every poll", async (t) => {
  const f = fixture(t);
  const q = f.queue();
  const a = f.thread("th-a");
  const atLimit = "b".repeat(maxPromptChars);

  f.promptPrefix = "/work-mode";
  await assert.rejects(
    () => q.add(f.request({ title: "Over with prefix", claude: atLimit }), null, [a], { caller: laptop, owner: operator }),
    (err: { kind?: string; code?: string | null; message: string }) => err.kind === "invalid" && err.code === "too-long" && /Claude prompt including \/work-mode exceeds 16384 characters/.test(err.message),
  );
  assert.deepEqual(f.registry.queue.queuedThreads(), [], "refused admission records nothing");

  // Admitted while no prefix is set, then a prefix is configured before start.
  f.promptPrefix = null;
  const queued = await q.add(f.request({ title: "Grows later", claude: atLimit }), null, [a], { caller: laptop, owner: operator });
  f.promptPrefix = "/work-mode";
  f.links(a, f.pr(3, "merged"));
  await q.poll();
  assert.deepEqual(f.starts, [queued.id], "tried once");
  const stored = f.registry.queue.queuedThread(queued.id)!;
  assert.ok(stored.refused !== undefined, "length refusal sets refused so the queue holds it");
  const view = queuedView(f.registry, stored);
  assert.equal(view.blocked, true);
  assert.match(view.lastError ?? "", /Claude prompt including \/work-mode exceeds 16384 characters/);

  await q.poll();
  assert.deepEqual(f.starts, [queued.id], "held item is not retried on the next poll");
});

test("a queued non-Claude worker with no model keeps no model, while a Claude worker defaults to defaultClaudeModel", async (t) => {
  const f = fixture(t);
  const q = f.queue();
  const a = f.thread("th-a");
  const agy = await q.add(f.request({ title: "Antigravity task", agent: "antigravity", claude: "fix it" }), null, [a], { caller: laptop, owner: operator });
  const agyExplicit = await q.add(f.request({ title: "Antigravity explicit", agent: "antigravity", claude: "fix it", model: "gemini-3" }), null, [a], { caller: laptop, owner: operator });
  const claude = await q.add(f.request({ title: "Claude task", claude: "fix it" }), null, [a], { caller: laptop, owner: operator });

  const agyView = queuedView(f.registry, agy);
  assert.deepEqual([agyView.worker, agyView.harness, agyView.model], ["worker", "antigravity", null]);
  const agyExplicitView = queuedView(f.registry, agyExplicit);
  assert.deepEqual([agyExplicitView.worker, agyExplicitView.harness, agyExplicitView.model], ["worker", "antigravity", "gemini-3"]);
  const claudeView = queuedView(f.registry, claude);
  assert.deepEqual([claudeView.worker, claudeView.harness, claudeView.model], ["worker", "claude-code", "claude-opus-5-5"]);
});

test("a queued start refusal for a worker defined only in control.json names it by its label", async (t) => {
  const custom = harnessDefinitionsSchema.parse({
    "custom-acp": { label: "Custom ACP", session: { command: "node" }, install: { kind: "none" }, worker: { driver: "acp", argv: ["node", "custom.mjs"] } },
  });
  const f = fixture(t, ":memory:", custom);
  const q = f.queue();
  const a = f.thread("th-a");
  await assert.rejects(
    () => q.add(f.request({ title: "Too long", agent: "custom-acp", claude: "x".repeat(maxPromptChars + 1) }), null, [a], { caller: laptop, owner: operator }),
    (err: { kind?: string; code?: string | null; message: string }) => err.kind === "invalid" && err.code === "too-long" && err.message === `Custom ACP prompt exceeds ${maxPromptChars} characters`,
  );
});
