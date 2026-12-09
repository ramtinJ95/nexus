import { test } from "node:test";
import { operator } from "./people.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { turnGate } from "./drain.ts";
import { fakeHarness } from "../test-support/fake-harness.ts";
import type { PullRequest } from "../contract/threads.ts";
import { itemPhase, itemThread, itemView } from "./pipeline.ts";
import { openRegistry, type Registry } from "./registry.ts";
import { testPr, testReview } from "../test-support/registry-kit.ts";
import { personPhase } from "./review-model.ts";
import type { Phase } from "../contract/reviews.ts";
import type { StartRequest } from "./start-request.ts";
import { threadServices } from "./thread-services.ts";
import { soloPolicy } from "./install-policy.ts";
import type { ItemId, NodeName, Person, ProjectId, TailnetNodeId, ThreadId } from "../foundation/ids.ts";
import type { PipelineSetting } from "../contract/projects.ts";
import type { SetupStore } from "./setups.ts";
import { tempDir, testImage } from "../test-support/kit.ts";
import { maxPromptChars } from "../protocol/commands.ts";
import { operatorModels as models } from "../test-support/api-kit.ts";

const node = "rj-firebat" as NodeName;
const image = testImage({ id: "img-000000000000", sha256: "0".repeat(64) });
const laptop = "nLAPTOP";
const dir = await tempDir("nexus-pipeline-");

function fixture(t: import("node:test").TestContext, setting: PipelineSetting | null = { autoStart: true }, path = ":memory:", customSetups?: Pick<SetupStore, "stored" | "frozen">) {
  const registry = openRegistry(path);
  registry.nodes.upsertNode({ name: node, tailnetHost: "rj-firebat.tail.ts.net", tailnetNodeId: "nFIREBAT" as TailnetNodeId });
  if (registry.projects.project("acme" as ProjectId) === undefined) {
    registry.projects.createProject({ id: "acme" as ProjectId, repoUrl: null, defaultBranch: "main", defaultNode: node, resources: { cpus: 2, memoryGiB: 4, diskGiB: 10 }, allowedHosts: [], secrets: [], logins: [], preSetup: null, pipeline: setting });
    registry.images.saveImage(image, null);
    registry.images.setCurrentImage(image.id);
  }
  const fake = fakeHarness();
  let promptPrefix: string | null = null;
  const setups = customSetups ?? {
    stored: async () => ({ files: [], leftOut: [], bundle: null, ...promptPrefix === null ? {} : { promptPrefix: { "claude-code": promptPrefix } } }),
    frozen: async () => ({ files: [], bundle: null, promptPrefix: promptPrefix === null ? null : { "claude-code": promptPrefix } }),
  };
  const services = threadServices({ guide: undefined, registry, harness: fake.harness, mirror: { setupInputs: () => Promise.reject(new Error("a scratch project has no remote")) }, dotfiles: { repo: "https://example.com/dotfiles.git", ref: "main" }, wake: () => {}, gate: turnGate(() => false), policy: soloPolicy, setups, models, queue: true, planning: null });
  const queue = services.api.queue!;
  const items = services.api.pipeline!;
  t.after(() => services.close());
  t.after(() => { try { registry.close(); } catch { /* closed by a restart */ } });
  const request = (title: string, over: Partial<StartRequest> = {}): StartRequest => ({ project: "acme", title, ...over });
  const pr = (number: number, state: PullRequest["state"]): PullRequest => testPr({ repo: "acme/acme", number, title: `PR ${number}`, state });
  return {
    registry, queue, items, fake, request, pr,
    set promptPrefix(p: string | null) { promptPrefix = p; },
    add: async (title: string, after: readonly ItemId[] = [], over: Partial<StartRequest> = {}) => (await items.add(request(title, over), over.claude === undefined ? `Build ${title}.` : null, after, { caller: laptop, owner: operator })).id,
    /** A pass of the pipeline, then of the queue, as their timers run them. */
    async passes() { await items.poll(); await queue.poll(); },
    links(id: ThreadId, ...prs: PullRequest[]) { registry.prWatches.savePrWatch(id, { links: prs.map((p) => ({ pr: p, seen: [], failed: false })), commentWakes: 0, pending: null, error: null }); },
    review(id: ThreadId, phase: Phase, land: string | null = null) {
      registry.reviews.saveReview(testReview({
        id: `r-${id}`, expect: "", sent: 0, builder: id, reviewer: `${id}-reviewer` as ThreadId, pr: { repo: "acme/acme", number: 9, url: "", title: "", branch: "feature" },
        models: { builder: "a", reviewer: "b" }, land: land === null ? null : { requestedBy: land, fromProject: true }, auto: true,
        rounds: [{ head: "h", verdict: null, check: null, answers: null }], merged: phase.kind === "landed" ? phase.commit : null, phase,
      }));
    },
    setPipeline(next: PipelineSetting | null) { registry.projects.editProject("acme" as ProjectId, (p) => ({ ...p, pipeline: next })); },
  };
}

const phase = (registry: Registry, id: ItemId) => { const { kind, why } = itemPhase(registry, registry.pipeline.item(id)!, Date.now()); return `${kind}: ${why}`; };
const thread = (registry: Registry, id: ItemId) => itemThread(registry, id)!;

test("an item moves through every phase its records put it in, from planned to landed", async (t) => {
  const f = fixture(t, null);
  const r = f.registry;
  await assert.rejects(() => f.add("A"), /the pipeline does not run for project acme/, "a project without the pipeline takes no items");
  f.setPipeline({ autoStart: false });
  const a = await f.add("A");
  const b = await f.add("B", [a]);
  f.setPipeline(null);
  assert.equal(phase(r, a), "planned: the pipeline does not run for project acme");
  f.setPipeline({ autoStart: false });
  await f.passes();
  assert.equal(phase(r, a), "held: project acme waits for the person to approve each item: nexus item approve " + a);
  assert.equal(phase(r, b), "planned: waits for A to be queued");
  assert.equal(itemThread(r, a), null, "an item waiting for approval is not queued");

  f.items.approve(a, { caller: laptop, owner: operator });
  await f.items.poll();
  assert.notEqual(itemThread(r, a), null, "an approved item is queued on the next pass");
  assert.equal(phase(r, b), "held: project acme waits for the person to approve each item: nexus item approve " + b);
  f.items.approve(b, { caller: laptop, owner: operator });
  await f.passes();
  const ta = thread(r, a);
  assert.equal(r.threads.thread(ta)?.title, "A", "an item with nothing ahead of it starts on the queue's next pass");
  assert.equal(r.threads.thread(ta)?.startedBy, laptop, "its thread is started by whoever added the item");
  assert.equal(phase(r, a), "building: no pull request yet");
  assert.equal(phase(r, b), `queued: waits for A: has no pull request yet`);

  f.links(ta, f.pr(3, "open"));
  assert.equal(phase(r, a), "reviewing: PR #3 is open, before its review");
  f.review(ta, { kind: "reviewing" });
  assert.equal(phase(r, a), "reviewing: PR #9, round 1: reviewing");
  f.review(ta, { kind: "verifying", startedAt: 0, thread: "th-verify" as ThreadId });
  assert.equal(phase(r, a), "reviewing: PR #9, round 1: live check running .nexus/verify at h in verify pylon th-verify");
  f.review(ta, { kind: "verifying", startedAt: 0, thread: null, refused: "no node can run this pylon: rj-firebat is offline" });
  assert.equal(phase(r, a), "reviewing: PR #9, round 1: live check waiting to start its verify pylon: no node can run this pylon: rj-firebat is offline");
  f.review(ta, { kind: "fixing" });
  assert.equal(phase(r, a), "reviewing: PR #9, round 1: fixing");
  f.review(ta, { kind: "checking", startedAt: 0, thread: null });
  assert.equal(phase(r, a), "reviewing: PR #9, round 1: checking");
  f.review(ta, { kind: "quoting", asked: null }, laptop);
  assert.equal(phase(r, a), "landing: PR #9, round 1: quoting", "quoting what could not be checked live is a step of the landing, as the dashboard's track says");
  f.review(ta, { kind: "checking", startedAt: 0, thread: null }, laptop);
  assert.equal(phase(r, a), "landing: PR #9, round 1: checking", "a review asked to land runs its checks as the first steps of its landing");
  f.review(ta, { kind: "approved" }, laptop);
  assert.equal(phase(r, a), "held: its thread needs the person's decision", "an approved review waits on the person, as its card says, even once asked to land");
  f.review(ta, { kind: "merging", authorized: "h" }, laptop);
  assert.equal(phase(r, a), "landing: PR #9 is merging");
  f.review(ta, { kind: "merging", authorized: null, waiting: "rv-other deploys" }, laptop);
  assert.equal(phase(r, a), "landing: PR #9 is merging, waiting while rv-other deploys");
  f.review(ta, { kind: "deploying", commit: "c".repeat(40), previous: null, requested: true, deadline: 0 }, laptop);
  assert.equal(phase(r, a), "landing: PR #9 is deploying");
  f.review(ta, { kind: "landed", commit: "c".repeat(40) }, laptop);
  r.threads.setThreadStatus(ta, "archived");
  assert.equal(phase(r, a), `landed: PR #9 merged as ${"c".repeat(12)}`, "a landed item stays landed once the review loop archives its thread");
  await f.passes();
  const tb = thread(r, b);
  assert.equal(r.threads.thread(tb)?.title, "B", "the second item starts once the first one's pull request merged");
  assert.equal(phase(r, b), "building: no pull request yet");
});

test("an item is held for the person by its review, its thread's attention, a blocked queue or a cancelled item ahead", async (t) => {
  const f = fixture(t);
  const r = f.registry;
  const a = await f.add("A"), b = await f.add("B"), c = await f.add("C"), d = await f.add("D");
  await f.passes();
  const [ta, tb, tc, td] = [a, b, c, d].map((id) => thread(r, id));
  f.review(ta!, personPhase("rounds", "the rounds ran out"));
  assert.equal(phase(r, a), "held: its review ended for the person: the rounds ran out");
  f.review(tb!, { kind: "approved" });
  assert.equal(phase(r, b), `held: PR #9 is approved, and lands once the person runs nexus land ${tb}`);
  r.questions.askQuestion({ kind: "holds", id: "q1", thread: tc!, text: "Rebuild the image?", options: ["yes", "no"], reserved: "image-rebuild", answerer: "deployer", askedAt: 1, holds: { review: "rv-1", head: "h", base: null, holds: [] } });
  assert.equal(phase(r, c), "held: its thread needs the person's decision");
  f.links(td!, f.pr(4, "closed"));
  assert.equal(phase(r, d), "held: PR #4 closed without merging");
  const e = await f.add("E");
  await f.passes();
  const te = thread(r, e);
  r.threads.recordParked(te, true);
  assert.equal(phase(r, e), "held: its thread is parked", "a thread stuck where only the person moves it holds its item, as its card says");
  r.threads.recordParked(te, false);
  f.review(te, { kind: "landed", commit: "c".repeat(40) });
  r.questions.askQuestion({ kind: "judgment", id: "q2", thread: te, text: "Clean up the branch?", options: ["yes", "no"], reserved: null, answerer: "person", askedAt: 1, failure: 0 });
  assert.equal(phase(r, e), "held: its thread needs the person's decision", "a question holds an item whatever its review says");

  const after = await f.add("After D", [d]);
  await f.items.poll();
  assert.equal(phase(r, after), "held: blocked by D: PR #4 closed without merging", "a queued item whose predecessor is blocked waits on the person");
  const planned = await f.add("Planned");
  const behind = await f.add("Behind", [planned]);
  f.items.cancel(planned, laptop);
  await f.passes();
  assert.equal(phase(r, planned), `cancelled: cancelled by ${laptop}`);
  assert.equal(phase(r, behind), "held: Planned was cancelled, so this never starts. Cancel it, or add it again after other items");
  assert.equal(itemThread(r, behind), null);
});

test("an archived thread, a cancelled queued thread and a PR merged outside any review each end their item", async (t) => {
  const f = fixture(t);
  const r = f.registry;
  const a = await f.add("A"), b = await f.add("B"), c = await f.add("C");
  await f.passes();
  const queuedBehind = await f.add("Behind A", [a]);
  await f.items.poll();
  const [ta, tb] = [thread(r, a), thread(r, b)];
  r.threads.setThreadStatus(ta, "archived");
  assert.equal(phase(r, a), "archived: its thread is archived");
  f.queue.setStatus(thread(r, queuedBehind), "archived");
  assert.equal(phase(r, queuedBehind), "cancelled: its queued thread was cancelled");
  f.links(tb, f.pr(5, "merged"));
  assert.equal(phase(r, b), "landed: PR #5 merged");
  const tc = thread(r, c);
  f.links(tc, f.pr(6, "closed"));
  f.review(tc, { kind: "closed" });
  assert.equal(phase(r, c), "held: PR #6 closed without merging");
  f.links(tc, f.pr(6, "merged"));
  assert.equal(phase(r, c), "landed: PR #6 merged", "a pull request reopened and merged after its review closed lands the item");
  f.links(tc, f.pr(6, "open"));
  f.review(tc, { kind: "cancelled", who: "builder", status: "deleted" });
  r.threads.setThreadStatus(tc, "deleted");
  assert.equal(phase(r, c), "archived: its thread is deleted");
  r.threads.purgeThread(tc);
  assert.equal(phase(r, c), "archived: its thread was deleted and purged from the registry", "a thread purged since it started still ends its item");
  const purgedAhead = "C's thread was deleted and purged from the registry, so whether its pull request merged is not known. Add it again after other items, or with none";
  await assert.rejects(() => f.add("After C", [c]), (err: { kind?: string; message: string }) => err.kind === "conflict" && err.message === `item ${c}: ${purgedAhead}`, "an item cannot come after a purged thread");
  const late = await f.add("Late");
  const behindLate = await f.add("Behind Late", [late]);
  r.pipeline.saveItem({ ...r.pipeline.item(behindLate)!, after: [c] });
  await f.passes();
  assert.equal(phase(r, behindLate), `held: ${purgedAhead}`, "an item added before its predecessor was purged is held, not queued after a thread that is gone");
  assert.equal(itemThread(r, behindLate), null);
  assert.throws(() => f.items.cancel(b, laptop), (err: { kind?: string; message: string }) => err.kind === "conflict" && err.message.includes(`is thread ${tb} now`));
});

test("an item is queued once across passes and restarts, under its request ID", async (t) => {
  const path = join(dir, "registry.db");
  const first = fixture(t, { autoStart: true }, path);
  const a = await first.add("A");
  const b = await first.add("B", [a], { claude: "Build B" });
  await Promise.all([first.items.poll(), first.items.poll(), first.items.poll()]);
  const ta = thread(first.registry, a), tb = thread(first.registry, b);
  assert.deepEqual(first.registry.queue.queuedThread(tb)!.after, [ta], "the second waits on the first item's thread");
  assert.equal(first.registry.queue.queuedThread(tb)!.request.claude, "Build B");
  await first.items.close();
  await first.queue.close();
  first.registry.close();

  const second = fixture(t, { autoStart: true }, path);
  await second.passes();
  await second.passes();
  assert.equal(second.registry.queue.queuedThreads().length, 2, "a restart queues nothing again");
  assert.equal(thread(second.registry, a), ta);
  assert.equal(second.registry.threads.thread(ta)?.title, "A");
  assert.deepEqual(itemView(second.registry, second.registry.pipeline.item(b)!, Date.now()), {
    id: b, project: "acme", title: "B", addedBy: laptop, addedAt: second.registry.pipeline.item(b)!.addedAt, after: [a], worker: "worker", agent: "claude-code", model: "claude-opus-5-5",
    brief: "Build B", thread: tb, phase: { kind: "queued", why: "waits for A: has no pull request yet" }, approved: null,
  });
});

test("an item is checked as a start is, and its pass records why a queue refused it", async (t) => {
  const f = fixture(t);
  const refused = (fn: () => Promise<unknown>, kind: string, message: RegExp) => assert.rejects(fn, (err: { kind?: string; message: string }) => err.kind === kind && message.test(err.message));
  await refused(() => f.items.add(f.request("X", { project: "nope" }), "Go.", [], { caller: laptop, owner: operator }), "missing", /no project nope/);
  await refused(() => f.items.add(f.request("X"), "Go.", ["it-000000000000"], { caller: laptop, owner: operator }), "missing", /no item it-000000000000/);
  await refused(() => f.items.add(f.request("X", { claude: "Go" }), "Go.", [], { caller: laptop, owner: operator }), "invalid", /message is for a Nexus agent thread/);
  await refused(() => f.items.add(f.request("X"), null, [], { caller: laptop, owner: operator }), "invalid", /an item needs a brief/);
  await refused(() => f.items.add(f.request("X", { model: "m" }), "Go.", [], { caller: laptop, owner: operator }), "invalid", /model requires claude/);
  await refused(() => f.items.add(f.request("X", { claude: "Go", model: "fable" }), null, [], { caller: laptop, owner: operator }), "invalid", /^model fable is denied by fable in the deniedModels of \S+claude-managed-settings\.json/);
  const aId = await f.add("A");
  assert.throws(() => f.items.approve(aId, { caller: laptop, owner: operator }), (err: { kind?: string; message: string }) => err.kind === "conflict" && /starts its items on their own/.test(err.message));
  assert.equal(f.registry.pipeline.items().length, 1, "a refused item records nothing");

  const gone = await f.add("On a node that goes", [], { node });
  f.registry.pipeline.saveItem({ ...f.registry.pipeline.item(gone)!, request: { ...f.registry.pipeline.item(gone)!.request, node: "nowhere" } });
  await f.items.poll();
  assert.equal(phase(f.registry, gone), "planned: was not queued: no node nowhere");
  assert.equal(f.registry.pipeline.item(gone)!.lastError, "no node nowhere");
});

test("an item whose review asks about its holds holds only itself: it is held, and the items beside it start and build", async (t) => {
  const f = fixture(t);
  const r = f.registry;
  const a = await f.add("A"), b = await f.add("B");
  await f.passes();
  const ta = thread(r, a);
  f.review(ta, { kind: "reviewing" });
  r.questions.askQuestion({
    kind: "holds", id: "holds-r-a-1", thread: ta, text: "Land pull request #9?", options: ["Land", "Leave it"], reserved: "auth", answerer: "deployer", askedAt: 1,
    holds: { review: `r-${ta}`, head: "h", base: "main", holds: [{ code: "reserved-path:auth", text: "Always needs the person: changes to login or auth, as it changes src/control/api.ts." }] },
  });
  assert.equal(r.threads.attention(ta), "decision");
  assert.equal(phase(r, a), "held: its thread needs the person's decision", "the holds question is the person's, as its card in Needs you says");
  assert.equal(phase(r, b), "building: no pull request yet");
  const c = await f.add("C");
  await f.passes();
  assert.equal(phase(r, c), "building: no pull request yet", "a new item starts while the question waits");
});

test("pipeline admission checks the owner's configured prefix, and a prefix set before start holds the item with a reason", async (t) => {
  const f = fixture(t);
  const r = f.registry;
  const atLimit = "b".repeat(maxPromptChars);

  f.promptPrefix = "/work-mode";
  await assert.rejects(
    () => f.add("Too long with prefix", [], { claude: atLimit }),
    (err: { kind?: string; code?: string | null; message: string }) => err.kind === "invalid" && err.code === "too-long" && /Claude prompt including \/work-mode exceeds 16384 characters/.test(err.message),
  );
  assert.equal(r.pipeline.items().length, 0, "refused item records nothing");

  // Admitted and queued while no prefix is set, then a prefix is set before start.
  f.promptPrefix = null;
  const first = await f.add("First");
  const second = await f.add("Second", [first], { claude: atLimit });
  await f.passes();
  const firstThread = thread(r, first);
  assert.notEqual(itemThread(r, second), null, "second is queued behind first");

  f.promptPrefix = "/work-mode";
  f.links(firstThread, f.pr(10, "merged"));
  await f.queue.poll();
  assert.equal(phase(r, second), "held: did not start: Claude prompt including /work-mode exceeds 16384 characters");
  assert.ok(r.queue.queuedThread(thread(r, second))!.refused !== undefined, "queued record is marked refused");
});

test("a pipeline pass skips an item whose starter changed while its prefix read was in flight, and queues it with the new owner's prefix on the next pass", async (t) => {
  const ownerA = "alice@example.com" as Person;
  const ownerB = "bob@example.com" as Person;
  const prefixes = new Map<Person, string | null>([[ownerA, null], [ownerB, "/b"]]);
  const storedCalls: Person[] = [];
  let gate: { entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void>; fail?: Error } | null = null;
  const setups: Pick<SetupStore, "stored" | "frozen"> = {
    stored: async (person) => {
      storedCalls.push(person);
      if (gate !== null && person === ownerA) {
        const current = gate;
        gate = null;
        current.entered.resolve();
        await current.release.promise;
        if (current.fail !== undefined) throw current.fail;
      }
      const prefix = prefixes.get(person) ?? null;
      return { files: [], leftOut: [], bundle: null, ...prefix === null ? {} : { promptPrefix: { "claude-code": prefix } } };
    },
    frozen: async (person) => ({ files: [], bundle: null, promptPrefix: prefixes.has(person) ? { "claude-code": prefixes.get(person)! } : null }),
  };
  const f = fixture(t, { autoStart: true }, ":memory:", setups);
  const r = f.registry;
  // Fits with ownerB's "/b " (3 chars) but exceeds maxPromptChars with ownerA's "/long-prefix-a " (15 chars).
  const brief = "x".repeat(maxPromptChars - 3);

  const id = (await f.items.add(f.request("Owner changes during read", { claude: brief }), null, [], { caller: "alice-laptop", owner: ownerA })).id;
  prefixes.set(ownerA, "/long-prefix-a");
  storedCalls.length = 0;

  const readGate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
  t.after(() => readGate.release.resolve());
  gate = readGate;
  const firstPass = f.items.poll();
  await readGate.entered.promise;

  // Owner B approves the item while owner A's prefix read is in flight.
  f.setPipeline({ autoStart: false });
  f.items.approve(id, { caller: "bob-laptop", owner: ownerB });

  readGate.release.resolve();
  await firstPass;

  assert.equal(itemThread(r, id), null, "nothing is queued in that pass with the previous owner's prefix");
  assert.equal(r.pipeline.item(id)!.refused, undefined, "the previous owner's prefix does not mark the item refused");
  assert.equal(r.pipeline.item(id)!.lastError, null, "the skip records no lastError");
  assert.deepEqual(storedCalls, [ownerA]);

  // The next pass reads owner B's prefix and queues (and starts) the item under owner B.
  await f.items.poll();
  assert.deepEqual(storedCalls, [ownerA, ownerB]);
  const tid = itemThread(r, id);
  assert.notEqual(tid, null, "the next pass queues the item with the new owner's prefix");
  assert.equal(r.queue.queuedThread(tid!)?.owner, ownerB);
  await f.queue.poll();
  assert.equal(r.threads.claudeWorker(tid!)?.prompt, `/b ${brief}`);

  // If the previous owner's setup read rejects after the starter changed, that error is not saved either.
  f.setPipeline({ autoStart: true });
  prefixes.set(ownerA, null);
  const id2 = (await f.items.add(f.request("Read fails after owner change", { claude: "short brief" }), null, [], { caller: "alice-laptop", owner: ownerA })).id;
  const failGate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>(), fail: new Error("owner A setup broken") };
  t.after(() => failGate.release.resolve());
  gate = failGate;
  const failingPass = f.items.poll();
  await failGate.entered.promise;

  f.setPipeline({ autoStart: false });
  f.items.approve(id2, { caller: "bob-laptop", owner: ownerB });

  failGate.release.resolve();
  await failingPass;

  assert.equal(itemThread(r, id2), null);
  assert.equal(r.pipeline.item(id2)!.lastError, null, "another owner's setup read error is not saved on the item");
  assert.equal(r.pipeline.item(id2)!.refused, undefined);

  await f.items.poll();
  const tid2 = itemThread(r, id2);
  assert.notEqual(tid2, null);
  assert.equal(r.queue.queuedThread(tid2!)?.owner, ownerB);
  await f.queue.poll();
  assert.equal(r.threads.claudeWorker(tid2!)?.prompt, "/b short brief");
});
