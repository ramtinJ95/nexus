import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { openRegistry } from "./registry.ts";
import { testPr, testPylon, testQueued, testRegistry, testReview, testThread, workerAt } from "../test-support/registry-kit.ts";
import { transcriptStart } from "./claude-transcript.ts";
import { desiredPhase, ingest } from "./reconcile.ts";
import { fakeGuest } from "../test-support/fake-guest.ts";
import { gitFacts } from "../probe/guest/git-facts.ts";
import type { LiveHash, NodeName, ProjectId, PylonId, TailnetNodeId, ThreadId } from "../foundation/ids.ts";
import type { PylonObservation } from "../protocol/observations.ts";
import type { CommandResult, PylonCommand } from "../protocol/commands.ts";
import { githubClient, githubRepo, type PrSnapshot } from "./github.ts";
import { prWatcher, summaryOf } from "./pr-watch.ts";
import { commentCap } from "./pr-watch-model.ts";
import { senders } from "./agent-protocol.ts";
import { threadQueue, waitOf } from "./queue.ts";
import { soloPolicy } from "./install-policy.ts";
import { agentInbox } from "./inbox.ts";
import type { HarnessHost } from "./harness/host.ts";
import { runningPylon, tempDir, testCapacity, testObservation } from "../test-support/kit.ts";

function fixture(path = ":memory:") {
  const registry = openRegistry(path);
  const node = "node" as NodeName;
  const project = { id: "project" as ProjectId, repoUrl: "https://github.com/acme/repo.git", defaultBranch: "main", defaultNode: node, resources: { cpus: 2, memoryGiB: 4, diskGiB: 10 }, allowedHosts: [], secrets: [], logins: [], preSetup: null };
  registry.nodes.upsertNode({ name: node, tailnetHost: "node.ts.net", tailnetNodeId: "nNODE" as TailnetNodeId });
  registry.projects.createProject(project);
  function add(id = "th-1", claude = false, output: string | null = "origin/feature") {
    const thread = testThread({ id: id as ThreadId, title: "test", project: project.id, conversationId: claude ? null : "1", startedBy: "test", createdAt: 1, lastHumanActivityAt: 1 });
    const pylon = testPylon(thread, { node, liveHash: "hash", boot: { repo: { kind: "clone", url: project.repoUrl, checkout: { branch: "main", commit: "main" } }, dotfiles: { repo: project.repoUrl, ref: "main" } } });
    registry.threads.createThread(thread, pylon, claude ? { worker: { prompt: "/poteto-mode fix it" } } : {});
    if (claude) workerAt(registry, thread.id, "started", { session: "c0ffee00-0000-4000-8000-000000000000" });
    if (output !== null) registry.threads.apply({ record: "output", pylonId: thread.pylonId, kind: "branch", ref: output });
    return thread.id;
  }
  const id = add();
  let snapshot: PrSnapshot = { pr: testPr({ checks: "passing" }), detail: { head: "1".repeat(40), branch: "feature", base: "main", body: "", mergeCommit: null }, failures: [], comments: [] };
  const calls: string[] = [];
  const messages: Parameters<HarnessHost["send"]>[] = [];
  let reject = false;
  const harness: Pick<HarnessHost, "send"> = { async send(...args) { messages.push(args); if (reject) throw new Error("delivery interrupted"); return { id: 1 } as never; } };
  const github = { async find(repo: string, branch: string, state = "open") { calls.push(`find:${repo}:${branch}${state === "all" ? ":all" : ""}`); return state === "all" || snapshot.pr.state === "open" ? [1] : []; }, async poll() { calls.push("poll"); return structuredClone(snapshot); } };
  let wakes = 0;
  const inbox = (r = registry, h = harness) => agentInbox({ log: assert.fail, registry: r, harness: h, probes: new Map(), wake() { wakes++; } });
  const options = { registry, github, inbox: inbox() };
  /** Reports the node online with the thread's pylon running, or with no pylons. */
  function observe(thread: ThreadId, running: boolean) {
    registry.threads.apply({ record: "node", node, state: "online", capacity: testCapacity() });
    const pylon = runningPylon(`pylon-${thread}` as PylonId, { liveHash: "hash" as LiveHash });
    registry.threads.ingested(testObservation(node, { pylons: running ? [pylon] : [] }), []);
  }
  return { registry, id, add, observe, node, calls, messages, github, harness, inbox, options, watcher: prWatcher(options), get snapshot() { return snapshot; }, set snapshot(s: PrSnapshot) { snapshot = s; }, reject(value: boolean) { reject = value; }, get wakes() { return wakes; } };
}

test("links origin branches, shares reads, and only deliberate messages wake without human activity", async (t) => {
  const f = fixture(); t.after(() => f.registry.close());
  const second = f.add("th-2");
  f.registry.threads.recordReply(f.id, 1000);
  f.registry.threads.markSeen(f.id, false, 1000);
  await f.watcher.poll();
  assert.deepEqual(f.calls, ["find:acme/repo:feature", "poll"]);
  assert.equal(f.wakes, 0);
  assert.equal(f.registry.prWatches.prWatch(second)?.links[0]?.pr.number, 1);
  assert.equal(f.registry.threads.outputs(f.id).find((o) => o.kind === "pull-request")?.ref, f.snapshot.pr.url);
  f.snapshot.failures.push({ id: "failed:1", text: "Check failed: build — https://example.com/check" });
  f.snapshot.pr.checks = "failed";
  await f.watcher.poll();
  assert.equal(f.messages.length, 2);
  assert.match(f.messages[0]![1], /Check failed: build/);
  assert.equal(f.messages[0]![4], "pr-watch");
  assert.ok(f.messages[0]![1].startsWith(senders["pr-watch"].prefix));
  const thread = f.registry.threads.thread(f.id)!;
  assert.equal(thread.lastHumanActivityAt, 1);
  assert.equal(thread.seenAt, 1000);
  assert.equal(thread.lastReplyAt, 1000);
  assert.equal(desiredPhase(thread, thread.lastAgentActivityAt), "running");
  assert.equal(desiredPhase(thread, thread.lastAgentActivityAt + 21 * 60_000), "paused");
});

test("a pull request a builder's Claude opened without pushing its branch from the checkout is linked from its transcript, and no one else's is", async (t) => {
  const f = fixture(); t.after(() => f.registry.close());
  const session = "c0ffee00-0000-4000-8000-000000000000";
  const opens = (id: ThreadId, url: string, number = 1) => f.registry.threads.appendWorkerRead(id, {
    session, from: transcriptStart, entries: [{ kind: "pull-request", at: 1, number, url, repository: "acme/repo" }], cursor: { ...transcriptStart, offset: 1 }, reset: false, readAt: 1,
  });
  const links = (id: ThreadId) => (f.registry.prWatches.prWatch(id)?.links ?? []).map((l) => l.pr.number);
  // The branch was pushed through GitHub's API, so no checkout has it among the branches it pushed.
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, branch: "api-made" } };
  const builder = f.add("th-builder", true, null);
  const elsewhere = f.add("th-elsewhere", true, null);
  const harness = f.add("th-harness", false, null);
  opens(builder, "https://github.com/acme/repo/pull/1");
  opens(elsewhere, "https://github.com/other/repo/pull/1");
  const started: string[] = [];
  const watcher = prWatcher({ ...f.options, async linked(thread, pr) { started.push(`${thread.id} #${pr.number}`); } });
  await watcher.poll();
  assert.deepEqual([links(builder), links(elsewhere), links(harness)], [[1], [], []]);
  assert.equal(f.registry.threads.outputs(builder).find((o) => o.kind === "pull-request")?.ref, f.snapshot.pr.url);
  assert.ok(started.includes("th-builder #1"), "its review starts as for a pull request found by its branch");
  assert.ok(f.calls.includes("find:acme/repo:api-made"), "the search by the pull request's branch tells that it is the project's own, not a fork's");

  const reviewer = f.add("th-reviewer", true, null);
  f.registry.reviews.saveReview(testReview({ id: "rv-1", builder, reviewer }));
  opens(reviewer, "https://github.com/acme/repo/pull/1");
  const owned = f.add("th-owned", true, null);
  opens(owned, "https://github.com/acme/repo/pull/1");
  f.registry.threads.apply({ record: "output", pylonId: f.registry.threads.thread(harness)!.pylonId, kind: "branch", ref: "origin/api-made" });
  await watcher.poll();
  assert.deepEqual([links(reviewer), links(owned)], [[], []], "a reviewer links none, and a pull request whose branch another thread pushed is that thread's");

  const fork = f.add("th-fork", true, null);
  opens(fork, "https://github.com/acme/repo/pull/1");
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, branch: "from-a-fork" } };
  await prWatcher({ ...f.options, github: { ...f.github, async find() { return []; } } }).poll();
  assert.deepEqual(links(fork), [], "the project's repository has no such branch");

  const late = f.add("th-late", true, null);
  opens(late, "https://github.com/acme/repo/pull/1");
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, state: "merged" } };
  await watcher.poll();
  assert.deepEqual(links(late), [], "one that merged before the watch saw it is not linked");
});

test("a pull request linked from a transcript follows a close and a reopen, is not another repository's branch's, and holds a queued thread until it merges", async (t) => {
  const f = fixture(); t.after(() => f.registry.close());
  const session = "c0ffee00-0000-4000-8000-000000000000";
  const opens = (id: ThreadId) => f.registry.threads.appendWorkerRead(id, {
    session, from: transcriptStart, entries: [{ kind: "pull-request", at: 1, number: 1, url: "https://github.com/acme/repo/pull/1", repository: "acme/repo" }], cursor: { ...transcriptStart, offset: 1 }, reset: false, readAt: 1,
  });
  const stateOf = (id: ThreadId) => (f.registry.prWatches.prWatch(id)?.links ?? []).map((l) => l.pr.state);
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, branch: "api-made" } };
  // A thread of a project on another repository pushed a branch of the same name, which says nothing about this one.
  const other = { id: "other" as ProjectId, repoUrl: "https://github.com/acme/other.git", defaultBranch: "main", defaultNode: f.node, resources: { cpus: 2, memoryGiB: 4, diskGiB: 10 }, allowedHosts: [], secrets: [], logins: [], preSetup: null };
  f.registry.projects.createProject(other);
  const foreign = testThread({ id: "th-foreign" as ThreadId, title: "test", project: other.id, conversationId: "1", startedBy: "test", createdAt: 1, lastHumanActivityAt: 1 });
  f.registry.threads.createThread(foreign, testPylon(foreign, { node: f.node, liveHash: "hash", boot: { repo: { kind: "clone", url: other.repoUrl, checkout: { branch: "main", commit: "main" } }, dotfiles: { repo: other.repoUrl, ref: "main" } } }), {});
  f.registry.threads.apply({ record: "output", pylonId: foreign.pylonId, kind: "branch", ref: "origin/api-made" });
  const builder = f.add("th-builder", true, null);
  opens(builder);
  await f.watcher.poll();
  assert.deepEqual(stateOf(builder), ["open"]);

  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, state: "closed" } };
  await f.watcher.poll();
  assert.deepEqual(stateOf(builder), ["closed"]);
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, state: "open" } };
  await f.watcher.poll();
  assert.deepEqual(stateOf(builder), ["open"], "a reopened pull request is open again, as one found by its branch is");
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, state: "closed" } };
  await f.watcher.poll();
  f.registry.threads.appendWorkerRead(builder, { session: "c0ffee00-0000-4000-8000-000000000001", from: transcriptStart, entries: [{ kind: "reply", at: 2, text: "Done." }], cursor: { ...transcriptStart, offset: 1 }, reset: false, readAt: 2 });
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, state: "open" } };
  await f.watcher.poll();
  assert.deepEqual(stateOf(builder), ["open"], "and so is one reopened after another session's transcript replaced the one that named it");

  // A predecessor the comment cap stopped, whose transcript names a pull request the watch never linked.
  const queued = (id: string, after: ThreadId[]) => f.registry.queue.saveQueued(testQueued({ id: id as ThreadId, title: "after", project: "project" as ProjectId, after }));
  const capped = f.add("th-capped", true, null);
  opens(capped);
  f.registry.prWatches.savePrWatch(capped, { links: [], commentWakes: commentCap, pending: null, error: null });
  await f.watcher.poll();
  assert.deepEqual(stateOf(capped), [], "a stopped watch that no queued thread waits on reads nothing");
  queued("th-q1", [capped]);
  await f.watcher.poll();
  assert.deepEqual(stateOf(capped), ["open"], "the open pull request a queued thread waits on is known, so the thread does not start before it merges");

  // A read in the same millisecond as the one before it still moves the reader on, so its pull request is seen.
  const later = f.add("th-later", true, null);
  f.registry.threads.appendWorkerRead(later, { session, from: transcriptStart, entries: [{ kind: "reply", at: 1, text: "On it." }], cursor: { ...transcriptStart, offset: 1 }, reset: false, readAt: 1 });
  await f.watcher.poll();
  assert.deepEqual(stateOf(later), []);
  f.registry.threads.appendWorkerRead(later, { session, from: { ...transcriptStart, offset: 1 }, entries: [{ kind: "pull-request", at: 1, number: 1, url: "https://github.com/acme/repo/pull/1", repository: "acme/repo" }], cursor: { ...transcriptStart, offset: 2 }, reset: false, readAt: 1 });
  await f.watcher.poll();
  assert.deepEqual(stateOf(later), ["open"]);
  // So does a read, in that millisecond too, of a file of the same size that replaced the one read before.
  const replaced = f.add("th-replaced", true, null);
  f.registry.threads.appendWorkerRead(replaced, { session, from: transcriptStart, entries: [{ kind: "reply", at: 1, text: "On it." }], cursor: { ...transcriptStart, offset: 1 }, reset: false, readAt: 1 });
  await f.watcher.poll();
  f.registry.threads.appendWorkerRead(replaced, { session, from: { ...transcriptStart, offset: 1 }, entries: [{ kind: "pull-request", at: 1, number: 1, url: "https://github.com/acme/repo/pull/1", repository: "acme/repo" }], cursor: { ...transcriptStart, offset: 1, before: "another file's bytes" }, reset: true, readAt: 1 });
  await f.watcher.poll();
  assert.deepEqual(stateOf(replaced), ["open"]);

  const landed = f.add("th-landed", true, null);
  opens(landed);
  f.registry.prWatches.savePrWatch(landed, { links: [], commentWakes: commentCap, pending: null, error: null });
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, state: "merged" } };
  queued("th-q2", [landed]);
  await f.watcher.poll();
  assert.deepEqual(stateOf(landed), ["merged"], "and one that merged before the watch saw it is recorded, so the thread queued after it starts");
});

test("batches failures, reviews, inline and issue comments, and conflict; then reports recovery once", async (t) => {
  const f = fixture(); t.after(() => f.registry.close());
  f.snapshot.comments.push({ id: "old", text: "old review" });
  await f.watcher.poll();
  assert.equal(f.messages.length, 0);
  f.snapshot.comments.push(...["review", "review-comment", "issue-comment"].map((kind) => ({ id: kind, text: `${kind} by the token owner` })));
  f.snapshot.failures.push({ id: "failure", text: "failed check" });
  f.snapshot.pr.checks = "failed"; f.snapshot.pr.conflict = true;
  await f.watcher.poll();
  assert.equal(f.messages.length, 1);
  for (const text of ["review by", "review-comment by", "issue-comment by", "failed check", "conflicts"]) assert.ok(f.messages[0]![1].includes(text));
  await f.watcher.poll(); assert.equal(f.messages.length, 1);
  f.snapshot.failures = []; f.snapshot.pr.checks = "passing";
  await f.watcher.poll(); assert.match(f.messages[1]![1], /All checks are passing/);
  await f.watcher.poll(); assert.equal(f.messages.length, 2);
});

test("records the PR's head at each read, so a push shows without another call to GitHub", async (t) => {
  const f = fixture(); t.after(() => f.registry.close());
  await f.watcher.poll();
  assert.equal(f.registry.prWatches.prWatch(f.id)?.links[0]?.pr.head, "1".repeat(40));
  f.snapshot.detail.head = "2".repeat(40);
  await f.watcher.poll();
  assert.equal(f.registry.prWatches.prWatch(f.id)?.links[0]?.pr.head, "2".repeat(40));
});

test("keeps the opening of the PR's description at each read, for the dashboard's card of a held review", async (t) => {
  const f = fixture(); t.after(() => f.registry.close());
  f.snapshot.detail.body = "## What changes\nThe home page lists what waits on you,\nwith the action on each card.\n\n## Not checked live\n- a real phone";
  await f.watcher.poll();
  assert.equal(f.registry.prWatches.prWatch(f.id)?.links[0]?.pr.summary, "The home page lists what waits on you, with the action on each card.");
  f.snapshot.detail.body = "Reworded.";
  await f.watcher.poll();
  assert.equal(f.registry.prWatches.prWatch(f.id)?.links[0]?.pr.summary, "Reworded.");
});

test("a description's summary is its first paragraph past headings, images and comments, cut at 400 characters", () => {
  assert.equal(summaryOf(""), "");
  assert.equal(summaryOf("<!-- template -->\n# Title\n\n![shot](x.png)\n\nFirst  paragraph\nwraps.\n\nSecond."), "First paragraph wraps.");
  assert.equal(summaryOf("## Summary\nRight under its heading."), "Right under its heading.");
  assert.equal(summaryOf("x".repeat(500)), `${"x".repeat(399)}…`);
});

for (const state of ["merged", "closed"] as const) test(`${state} is recorded and no longer polled`, async (t) => {
  const f = fixture(); t.after(() => f.registry.close()); await f.watcher.poll();
  f.snapshot.pr.state = state; await f.watcher.poll(); f.calls.length = 0;
  await f.watcher.poll(); assert.ok(!f.calls.includes("poll"));
  assert.equal(f.registry.prWatches.prWatch(f.id)?.links[0]?.pr.state, state);
  assert.equal(f.messages.length, 0);
});

for (const status of ["archived", "deleted"] as const) test(`${status} threads send nothing, and read only the state of a PR still open, which retention waits for`, async (t) => {
  const f = fixture(); t.after(() => f.registry.close()); await f.watcher.poll();
  f.registry.threads.setThreadStatus(f.id, status); f.calls.length = 0;
  f.snapshot.comments.push({ id: "new", text: "new comment" });
  await f.watcher.poll(); assert.deepEqual(f.calls, ["find:acme/repo:feature:all", "poll"]); assert.equal(f.messages.length, 0);
  if (status === "archived") {
    f.registry.threads.setThreadStatus(f.id, "active"); await f.watcher.poll(); assert.equal(f.messages.length, 1);
    f.registry.threads.setThreadStatus(f.id, "archived"); await f.watcher.poll();
    f.registry.threads.setThreadStatus(f.id, "active"); await f.watcher.poll(); assert.equal(f.messages.length, 1);
  } else {
    f.snapshot.pr.state = "merged"; await f.watcher.poll(); f.calls.length = 0;
    await f.watcher.poll(); assert.deepEqual(f.calls, [], "once its PR merged, nothing of it is read");
  }
});

test("ten consecutive comment wakes stop all watching, even after unarchive", async (t) => {
  const f = fixture(); t.after(() => f.registry.close()); await f.watcher.poll();
  for (let i = 0; i < 11; i++) { f.snapshot.comments.push({ id: `comment:${i}`, text: "reply" }); await f.watcher.poll(); }
  assert.equal(f.messages.length, 10); assert.equal(f.registry.prWatches.prWatch(f.id)?.commentWakes, 10);
  assert.match(f.messages[9]![1], /watching stopped/);
  f.registry.threads.setThreadStatus(f.id, "archived"); await f.watcher.poll(); f.registry.threads.setThreadStatus(f.id, "active");
  f.calls.length = 0; await f.watcher.poll(); assert.deepEqual(f.calls, []);
});

test("a non-comment wake resets the consecutive count", async (t) => {
  const f = fixture(); t.after(() => f.registry.close()); await f.watcher.poll();
  f.snapshot.comments.push({ id: "comment", text: "reply" }); await f.watcher.poll();
  assert.equal(f.registry.prWatches.prWatch(f.id)?.commentWakes, 1);
  f.snapshot.pr.conflict = true; await f.watcher.poll(); assert.equal(f.registry.prWatches.prWatch(f.id)?.commentWakes, 0);
});

test("durable pending delivery reuses its request id after restart, with no repeated news", async (t) => {
  const dir = await tempDir("nexus-pr-watch-", t);
  const path = join(dir, "registry.db"); const f = fixture(path);
  await f.watcher.poll(); f.snapshot.pr.conflict = true; f.reject(true); await f.watcher.poll();
  const requestId = f.messages[0]![2]; f.registry.close();
  const registry = testRegistry(t, path); f.reject(false);
  const restarted = prWatcher({ ...f.options, registry, inbox: f.inbox(registry) }); await restarted.poll();
  assert.equal(f.messages[1]![2], requestId); await restarted.poll(); assert.equal(f.messages.length, 2);
});

test("without a token the watcher is off", async (t) => {
  const f = fixture(); t.after(() => f.registry.close());
  await prWatcher({ ...f.options, github: null }).poll();
  assert.deepEqual(f.calls, []); assert.equal(f.wakes, 0); assert.equal(f.registry.prWatches.prWatch(f.id), null);
});

/** A watcher whose GitHub searches wait for `released`, and a reader of whether a promise has settled yet. */
function held(f: ReturnType<typeof fixture>) {
  const released = Promise.withResolvers<void>();
  const searched = Promise.withResolvers<void>();
  const watcher = prWatcher({ ...f.options, github: { ...f.github, async find(...args: Parameters<typeof f.github.find>) { searched.resolve(); await released.promise; return f.github.find(...args); } } });
  const watch = (promise: Promise<unknown>) => {
    let settled = false;
    void promise.then(() => { settled = true; });
    return async () => { await new Promise((resolve) => setImmediate(resolve)); return settled; };
  };
  return { watcher, release: released.resolve, searched: searched.promise, watch };
}

test("a poll while a pass runs joins it and settles after it, and a poll after it settles runs a new pass", async (t) => {
  const f = fixture(); t.after(() => f.registry.close());
  const h = held(f);
  const first = h.watcher.poll();
  await h.searched;
  const second = h.watch(h.watcher.poll());
  assert.equal(await second(), false, "the joined poll waits for the pass it joined");
  h.release();
  await first;
  assert.equal(await second(), true);
  assert.deepEqual(f.calls, ["find:acme/repo:feature", "poll"], "one pass ran for both polls");
  await h.watcher.poll();
  assert.deepEqual(f.calls, ["find:acme/repo:feature", "poll", "find:acme/repo:feature", "poll"]);
});

test("close waits for the pass in flight", async (t) => {
  const f = fixture(); t.after(() => f.registry.close());
  const h = held(f);
  void h.watcher.poll();
  await h.searched;
  const closed = h.watch(h.watcher.close());
  assert.equal(await closed(), false);
  h.release();
  assert.equal(await closed(), true);
  assert.deepEqual(f.calls, ["find:acme/repo:feature", "poll"], "the pass finished before close resolved");
});

test("a thread archived while the watch tells of its new pull request keeps its watch as it was, and hears of the PR again once unarchived", async (t) => {
  const f = fixture(); t.after(() => f.registry.close());
  const heard: string[] = [];
  const watcher = prWatcher({ ...f.options, linked: async (thread, pr) => {
    heard.push(`${thread.id}#${pr.number}`);
    if (heard.length === 1) f.registry.threads.setThreadStatus(thread.id, "archived");
  } });
  await watcher.poll();
  assert.equal(f.registry.prWatches.prWatch(f.id), null, "nothing is saved for the archived thread");
  f.registry.threads.setThreadStatus(f.id, "active"); await watcher.poll();
  assert.deepEqual(heard, ["th-1#1", "th-1#1"]);
  assert.equal(f.registry.prWatches.prWatch(f.id)?.links[0]?.pr.url, f.snapshot.pr.url);
});

test("a deleted thread purged while the watch reads its pull request leaves no watch behind", async (t) => {
  const f = fixture(); t.after(() => f.registry.close()); await f.watcher.poll();
  f.registry.threads.setThreadStatus(f.id, "deleted");
  const h = held(f);
  const polled = h.watcher.poll();
  await h.searched;
  f.registry.threads.purgeThread(f.id);
  h.release();
  await polled;
  assert.equal(f.registry.threads.thread(f.id), undefined);
  assert.equal(f.registry.prWatches.prWatch(f.id), null);
});

test("a deleted thread purged while the watch's read of its pull request fails leaves no watch behind", async (t) => {
  const f = fixture(); t.after(() => f.registry.close()); await f.watcher.poll();
  f.registry.threads.setThreadStatus(f.id, "deleted");
  const searched = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const watcher = prWatcher({ ...f.options, github: { ...f.github, async find() { searched.resolve(); await released.promise; throw new Error("GitHub is down"); } } });
  const polled = watcher.poll();
  await searched.promise;
  f.registry.threads.purgeThread(f.id);
  released.resolve();
  await polled;
  assert.equal(f.registry.prWatches.prWatch(f.id), null);
});

test("GitHub reads use per-resource ETags, paginate, and include the owner's reviews", async () => {
  const seen: { path: string; etag: string | null }[] = [];
  const fake: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname + new URL(String(input)).search;
    const etag = new Headers(init?.headers).get("if-none-match"); seen.push({ path, etag });
    if (etag) return new Response(null, { status: 304 });
    let value: unknown = [];
    if (path.includes("/pulls?")) value = [{ number: 1, head: { repo: { full_name: "acme/repo" } } }];
    if (path.endsWith("/pulls/1")) value = { number: 1, title: "Fix", html_url: "https://github.com/acme/repo/pull/1", state: "open", merged: false, mergeable_state: "dirty", head: { sha: "abc", ref: "feature" }, base: { ref: "main" } };
    if (path.includes("check-runs")) value = { check_runs: [{ id: 1, name: "build", status: "completed", conclusion: "failure", details_url: "https://example.com/build", completed_at: "now" }] };
    if (path.includes("reviews")) value = [{ id: 2, body: "please fix", html_url: "https://example.com/review", user: { login: "owner" }, author_association: "OWNER", state: "CHANGES_REQUESTED", submitted_at: "now" }];
    const headers: Record<string, string> = { etag: '"v1"' };
    if (path.includes("issues/1/comments") && !path.includes("page=2")) headers.link = '<https://api.github.com/repos/acme/repo/issues/1/comments?per_page=100&page=2>; rel="next"';
    return Response.json(value, { headers });
  };
  const client = githubClient("secret", fake);
  assert.deepEqual(await client.find("acme/repo", "feature"), [1]);
  const snapshot = await client.poll("acme/repo", 1);
  assert.equal(snapshot.pr.checks, "failed"); assert.equal(snapshot.pr.review, "changes_requested");
  assert.match(snapshot.comments[0]!.text, /owner/); assert.equal(snapshot.pr.conflict, true);
  const count = seen.length; await client.find("acme/repo", "feature"); await client.poll("acme/repo", 1);
  assert.equal(seen.length, count * 2); assert.ok(seen.slice(count).every((r) => r.etag === '"v1"'));
  assert.ok(seen.some((r) => r.path.includes("page=2")));
});

test("repository parsing only accepts GitHub SSH and HTTPS project repositories", () => {
  for (const url of ["git@github.com:acme/repo.git", "https://github.com/acme/repo", "ssh://git@github.com/acme/repo.git"]) assert.equal(githubRepo(url), "acme/repo");
  assert.equal(githubRepo(null), null); assert.equal(githubRepo("https://elsewhere/acme/repo"), null);
});

test("an archive during a GitHub read does not consume or deliver the new event", async (t) => {
  const f = fixture(); t.after(() => f.registry.close()); await f.watcher.poll();
  const github = { ...f.github, async poll() { f.registry.threads.setThreadStatus(f.id, "archived"); return { ...f.snapshot, comments: [{ id: "new", text: "review" }] }; } };
  await prWatcher({ ...f.options, github }).poll();
  assert.equal(f.messages.length, 0); assert.deepEqual(f.registry.prWatches.prWatch(f.id)?.links[0]?.seen, []);
  f.registry.threads.setThreadStatus(f.id, "active"); f.snapshot.comments.push({ id: "new", text: "review" });
  await f.watcher.poll(); assert.equal(f.messages.length, 1);
});

test("several PRs for one thread batch into one wake", async (t) => {
  const f = fixture(); t.after(() => f.registry.close());
  const github = { async find() { return [1, 2]; }, async poll(repo: string, number: number) { return { ...f.snapshot, pr: { ...f.snapshot.pr, repo, number, conflict: true } }; } };
  await prWatcher({ ...f.options, github }).poll();
  assert.equal(f.messages.length, 1); assert.match(f.messages[0]![1], /#1 Fix/); assert.match(f.messages[0]![1], /#2 Fix/);
});

test("unknown mergeability does not turn a continuing conflict into new news", async (t) => {
  const f = fixture(); t.after(() => f.registry.close()); f.snapshot.pr.conflict = true;
  await f.watcher.poll(); f.snapshot.pr.conflict = null; await f.watcher.poll(); f.snapshot.pr.conflict = true; await f.watcher.poll();
  assert.equal(f.messages.length, 1);
  f.snapshot.pr.conflict = false; await f.watcher.poll(); f.snapshot.pr.conflict = true; await f.watcher.poll();
  assert.equal(f.messages.length, 2);
});

test("GitHub failures retain the cursor and expose only a credential-free retry notice", async (t) => {
  const f = fixture(); t.after(() => f.registry.close()); await f.watcher.poll();
  await prWatcher({ ...f.options, github: { ...f.github, async poll() { throw new Error("secret-token"); } } }).poll();
  assert.ok(f.registry.prWatches.prWatch(f.id)?.error); assert.ok(!JSON.stringify(f.registry.prWatches.prWatch(f.id)).includes("secret-token"));
  await f.watcher.poll(); assert.equal(f.registry.prWatches.prWatch(f.id)?.error, null);
});

test("a failing read fires one pull-request.error with the retry notice, and the next good read fires pull-request.error-cleared", async (t) => {
  const f = fixture(); t.after(() => f.registry.close()); await f.watcher.poll();
  const events = () => f.registry.threads.events("0", { kinds: ["pull-request.error", "pull-request.error-cleared"] }).map((e) => [e.kind, e.thread, e.payload]);
  const failing = prWatcher({ ...f.options, github: { ...f.github, async poll() { throw new Error("secret-token"); } } });
  await failing.poll(); await failing.poll();
  assert.deepEqual(events(), [["pull-request.error", f.id, { error: "PR watch could not read GitHub or deliver its message; it will retry." }]], "once, however many passes fail");
  await f.watcher.poll();
  assert.deepEqual(events().slice(1), [["pull-request.error-cleared", f.id, {}]]);
});

test("a failed read of a queued thread's predecessor is the predecessor's error, kept until a read of it succeeds, archived or capped", async (t) => {
  const f = fixture(); t.after(() => f.registry.close()); await f.watcher.poll();
  f.registry.queue.saveQueued(testQueued({ id: "th-q" as ThreadId, title: "after", project: "project" as ProjectId, after: [f.id] }));
  const events = () => f.registry.threads.events("0", { kinds: ["pull-request.error", "pull-request.error-cleared"] }).map((e) => e.kind);
  const settling = prWatcher({ ...f.options, github: { ...f.github, async find(repo: string, branch: string, state?: string) { if (state === "all") throw new Error("secret-token"); return f.github.find(repo, branch, state); } } });
  await settling.poll();
  assert.equal(f.registry.prWatches.prWatch(f.id)?.error, "PR watch could not read the pull requests a queued thread waits for; it will retry.", "the watch's own good read does not hide it");
  assert.deepEqual(events(), ["pull-request.error"]);
  f.registry.threads.setThreadStatus(f.id, "archived");
  await settling.poll();
  assert.deepEqual(events(), ["pull-request.error"]);
  await f.watcher.poll();
  assert.equal(f.registry.prWatches.prWatch(f.id)?.error, null);
  assert.deepEqual(events(), ["pull-request.error", "pull-request.error-cleared"]);

  f.registry.threads.setThreadStatus(f.id, "active");
  f.registry.prWatches.savePrWatch(f.id, { ...f.registry.prWatches.prWatch(f.id)!, commentWakes: 10 });
  await settling.poll();
  assert.deepEqual(events().slice(2), ["pull-request.error"], "a capped watch's failed read");
  await f.watcher.poll();
  assert.equal(f.registry.prWatches.prWatch(f.id)?.error, null, "the cap stops the watch's own pass, so the read for the queued thread clears it");
  assert.deepEqual(events().slice(3), ["pull-request.error-cleared"]);
});

test("a retry that delivers the capped wake's message clears the error its failed delivery left", async (t) => {
  const f = fixture(); t.after(() => f.registry.close()); await f.watcher.poll();
  const events = () => f.registry.threads.events("0", { kinds: ["pull-request.error", "pull-request.error-cleared"] }).map((e) => e.kind);
  for (let i = 0; i < commentCap; i++) {
    f.reject(i === commentCap - 1);
    f.snapshot.comments.push({ id: `comment:${i}`, text: "reply" }); await f.watcher.poll();
  }
  assert.ok(f.registry.prWatches.prWatch(f.id)?.error);
  f.reject(false); await f.watcher.poll(); await f.watcher.poll();
  assert.match(f.messages.at(-1)![1], /watching stopped/);
  assert.equal(f.registry.prWatches.prWatch(f.id)?.pending, null);
  assert.equal(f.registry.prWatches.prWatch(f.id)?.error, null);
  assert.deepEqual(events(), ["pull-request.error", "pull-request.error-cleared"]);
});

test("legacy statuses use the latest context and missing detail URLs still link to GitHub", async () => {
  let passing = false;
  const fake: typeof fetch = async (input) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/pulls/1")) return Response.json({ number: 1, title: "Fix", html_url: "https://github.com/acme/repo/pull/1", state: "open", merged: false, mergeable_state: "clean", head: { sha: "abc", ref: "feature" }, base: { ref: "main" } });
    if (path.endsWith("/statuses")) return Response.json([{ id: 2, context: "legacy", state: passing ? "success" : "failure", target_url: null }, { id: 1, context: "legacy", state: "pending", target_url: null }]);
    if (path.endsWith("/check-runs")) return Response.json({ check_runs: [{ id: 3, name: "build", status: "completed", conclusion: passing ? "success" : "failure", details_url: null, html_url: "https://github.com/acme/repo/runs/3", completed_at: "now" }] });
    return Response.json([]);
  };
  const client = githubClient("secret", fake);
  const failed = await client.poll("acme/repo", 1);
  assert.equal(failed.pr.checks, "failed");
  assert.match(failed.failures[0]!.text, /https:\/\/github.com\/acme\/repo\/runs\/3/);
  assert.match(failed.failures[1]!.text, /https:\/\/github.com\/acme\/repo\/pull\/1/);
  passing = true;
  assert.equal((await client.poll("acme/repo", 1)).pr.checks, "passing");
});

test("the client keeps what GitHub's answers say of its token, and asks the rate limit only when none answered yet", async () => {
  const asked: string[] = [];
  let reply = (): Response => Response.json({}, { headers: { "github-authentication-token-expiration": "2026-12-01 12:00:00 UTC" } });
  const fake: typeof fetch = async (input) => {
    asked.push(new URL(String(input)).pathname);
    return reply();
  };
  const client = githubClient("secret", fake);
  assert.deepEqual(await client.token(), { kind: "accepted", expiresAt: "2026-12-01T12:00:00.000Z" });
  assert.deepEqual(asked, ["/rate_limit"], "with no answer yet, it asks the rate limit");
  reply = () => Response.json({ behind_by: 0 }, { headers: { "github-authentication-token-expiration": "2026-11-20 08:00:00 +0100" } });
  await client.behind("acme/repo", "main", "abc");
  assert.deepEqual(await client.token(), { kind: "accepted", expiresAt: "2026-11-20T07:00:00.000Z" }, "a call's own answer");
  reply = () => new Response("nope", { status: 404 });
  await client.has("acme/repo", "abc", "README.md");
  assert.deepEqual(await client.token(), { kind: "accepted", expiresAt: "2026-11-20T07:00:00.000Z" }, "an error without the header leaves the expiry");
  reply = () => Response.json({ message: "Bad credentials" }, { status: 401 });
  await assert.rejects(client.behind("acme/repo", "main", "def"));
  assert.deepEqual(await client.token(), { kind: "refused" });
  reply = () => Response.json({ behind_by: 0 });
  await client.behind("acme/repo", "main", "ghi");
  assert.deepEqual(await client.token(), { kind: "accepted", expiresAt: null }, "a success without the header has no expiry");
  assert.deepEqual(asked.filter((p) => p === "/rate_limit"), ["/rate_limit"], "every later answer came from the client's own calls");

  const down = githubClient("secret", async () => new Response("oops", { status: 502 }));
  await assert.rejects(down.token(), { message: "GitHub rate limit: HTTP 502", code: "HTTP-502" });

  let sent = 0;
  const limitedClient = githubClient("secret", async () => {
    sent++;
    return new Response("slow down", { status: 429, headers: { "retry-after": "3600" } });
  });
  await assert.rejects(limitedClient.token(), /HTTP 429/);
  await assert.rejects(limitedClient.find("acme/repo", "feature"), /waiting for its rate limit/);
  assert.equal(sent, 1, "a rate limit on the token's probe holds the client's later calls too");
});

test("the client asks GitHub about its token again once its last answer is an hour old, and keeps that answer when GitHub cannot say", async () => {
  let now = Date.parse("2026-11-10T00:00:00Z");
  const probes: number[] = [];
  let reply = (): Response => Response.json({}, { headers: { "github-authentication-token-expiration": "2026-12-01 12:00:00 UTC" } });
  const client = githubClient("secret", async (input) => {
    if (new URL(String(input)).pathname === "/rate_limit") probes.push(now);
    return reply();
  }, () => now);
  const first = await client.token();
  now += 60 * 60_000 - 1;
  assert.deepEqual(await client.token(), first);
  assert.equal(probes.length, 1, "an answer under an hour old is kept");
  now += 1;
  reply = () => new Response("oops", { status: 502 });
  assert.deepEqual(await client.token(), { kind: "accepted", expiresAt: "2026-12-01T12:00:00.000Z" }, "a 502 says nothing of the token, so the last answer stands");
  assert.equal(probes.length, 2, "an hour-old answer is asked again");
  reply = () => { throw new TypeError("fetch failed"); };
  assert.deepEqual(await client.token(), first, "and so does a network error");
  reply = () => Response.json({ message: "Bad credentials" }, { status: 401 });
  assert.deepEqual(await client.token(), { kind: "refused" }, "a token revoked while nothing else called GitHub is found on the next probe");
  assert.equal(probes.length, 4);
});

/** A GitHub whose statuses answer 500 while `state.failing` holds, with one check run and the owner's comments `state.comments`. */
function statusesDown(url: string) {
  const state = { failing: true, conclusion: "success", comments: [] as string[] };
  const fake: typeof fetch = async (input) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/pulls")) return Response.json([{ number: 1, head: { repo: { full_name: "acme/repo" } } }]);
    if (path.endsWith("/pulls/1")) return Response.json({ number: 1, title: "Fix", html_url: url, state: "open", merged: false, mergeable_state: "clean", head: { sha: "abc", ref: "feature" }, base: { ref: "main" } });
    if (path.endsWith("/statuses")) return state.failing ? new Response("oops", { status: 500 }) : Response.json([]);
    if (path.endsWith("/check-runs")) return Response.json({ check_runs: [{ id: 3, name: "build", status: "completed", conclusion: state.conclusion, details_url: "https://example.com/build", completed_at: state.conclusion }] });
    if (path.endsWith("/issues/1/comments")) return Response.json(state.comments.map((body, i) => ({ id: i, body, html_url: "https://example.com/comment", user: { login: "owner" }, author_association: "OWNER" })));
    return Response.json([]);
  };
  return { fake, state };
}

test("statuses GitHub could not read leave a PR's checks pending, or failed with the failures that were read", async () => {
  const { fake, state } = statusesDown("https://github.com/acme/repo/pull/1");
  const client = githubClient("secret", fake);
  const passed = await client.poll("acme/repo", 1);
  assert.equal(passed.checksUnread, true);
  assert.equal(passed.pr.checks, "pending");
  assert.deepEqual(passed.failures, []);
  state.conclusion = "failure";
  const failed = await client.poll("acme/repo", 1);
  assert.equal(failed.checksUnread, true);
  assert.equal(failed.pr.checks, "failed");
  assert.match(failed.failures[0]!.text, /Check failed: build/);
  state.failing = false;
  assert.equal((await client.poll("acme/repo", 1)).checksUnread, undefined);
});

test("the watch still reads a PR whose statuses GitHub could not read, and keeps the checks it last read", async (t) => {
  const f = fixture(); t.after(() => f.registry.close());
  const { fake, state } = statusesDown(f.snapshot.pr.url);
  const watch = prWatcher({ ...f.options, github: githubClient("secret", fake) });
  const link = () => f.registry.prWatches.prWatch(f.id)!.links[0]!;
  await watch.poll();
  assert.equal(f.registry.prWatches.prWatch(f.id)?.error, null);
  assert.deepEqual([link().pr.title, link().pr.head, link().pr.conflict], ["Fix", "abc", false]);
  state.conclusion = "failure";
  state.comments.push("looks close");
  await watch.poll();
  assert.equal(f.messages.length, 1);
  assert.match(f.messages[0]![1], /Check failed: build/);
  assert.match(f.messages[0]![1], /issue-comment by owner: https:\/\/example.com\/comment\nlooks close/);
  const checks = link().pr.checks;
  state.conclusion = "success";
  await watch.poll();
  assert.equal(f.messages.length, 1, "no news of passing checks while the statuses are unread");
  assert.equal(link().pr.checks, checks);
  assert.equal(f.registry.prWatches.prWatch(f.id)?.error, null);
  state.failing = false;
  await watch.poll();
  assert.equal(link().pr.checks, "passing");
  assert.equal(f.messages.length, 2);
  assert.match(f.messages[1]![1], /All checks are passing/);
});

test("only trusted reviews and comments wake, and untrusted feedback cannot exhaust the cap", async (t) => {
  const f = fixture(); t.after(() => f.registry.close());
  let generation = 0;
  let trusted = false;
  let failed = false;
  const associations = ["OWNER", "MEMBER", "COLLABORATOR", "CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "FIRST_TIMER", "NONE", "MANNEQUIN", undefined];
  const fake: typeof fetch = async (input) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/pulls")) return Response.json([{ number: 1, head: { repo: { full_name: "acme/repo" } } }]);
    if (path.endsWith("/pulls/1")) return Response.json({ number: 1, title: "Fix", html_url: f.snapshot.pr.url, state: "open", merged: false, mergeable_state: "clean", head: { sha: "abc", ref: "feature" }, base: { ref: "main" }, user: { login: "pr-author" }, author_association: "NONE" });
    if (path.endsWith("/check-runs")) return Response.json({ check_runs: failed ? [{ id: 1, name: "build", status: "completed", conclusion: "failure", details_url: "https://example.com/build", completed_at: "now" }] : [] });
    if (path.endsWith("/reviews") || path.endsWith("/comments")) return Response.json(associations.flatMap((association, i) => {
      if (i < 3 && !trusted) return [];
      return [{ id: generation * 100 + i, body: `feedback-${association ?? "missing"}`, html_url: "https://example.com/comment", user: { login: i === 6 ? "pr-author" : `user-${i}` }, author_association: association, state: "COMMENTED", submitted_at: "now" }];
    }));
    return Response.json([]);
  };
  const watch = prWatcher({ ...f.options, github: githubClient("secret", fake) });
  await watch.poll();
  for (generation = 1; generation <= 11; generation++) await watch.poll();
  assert.equal(f.messages.length, 0);
  assert.equal(f.registry.prWatches.prWatch(f.id)?.commentWakes, 0);
  assert.deepEqual(f.registry.prWatches.prWatch(f.id)?.links[0]?.seen, []);
  trusted = true;
  await watch.poll();
  assert.equal(f.messages.length, 1);
  for (const kind of ["review", "review-comment", "issue-comment"]) assert.match(f.messages[0]![1], new RegExp(`${kind} by`));
  for (const association of associations.slice(0, 3)) assert.ok(f.messages[0]![1].includes(`feedback-${association}`));
  for (const association of associations.slice(3)) assert.ok(!f.messages[0]![1].includes(`feedback-${association ?? "missing"}`));
  assert.ok(!f.messages[0]![1].includes("pr-author"));
  assert.equal(f.registry.prWatches.prWatch(f.id)?.commentWakes, 1);
  failed = true;
  await watch.poll();
  assert.equal(f.messages.length, 2);
  assert.match(f.messages[1]![1], /Check failed: build/);
});

test("a repository's ordinary 403 does not cool down other repositories", async () => {
  const calls: string[] = [];
  const fake: typeof fetch = async (input) => {
    const path = new URL(String(input)).pathname; calls.push(path);
    return path.includes("/denied/") ? new Response(null, { status: 403, headers: { "x-ratelimit-remaining": "4999", "x-ratelimit-reset": "9999999999" } }) : Response.json([]);
  };
  const client = githubClient("secret", fake);
  await assert.rejects(client.find("denied/repo", "main"), /HTTP 403/);
  assert.deepEqual(await client.find("allowed/repo", "main"), []);
  assert.deepEqual(calls, ["/repos/denied/repo/pulls", "/repos/allowed/repo/pulls"]);
});

test("GitHub says whether a commit has a file, and a failure other than 404 says nothing", async () => {
  const asked: string[] = [];
  const fake: typeof fetch = async (input) => {
    const url = new URL(String(input)); asked.push(`${url.pathname}?${url.searchParams}`);
    return url.searchParams.get("ref") === "c1" ? Response.json({ type: "file" }) : url.searchParams.get("ref") === "c2" ? Response.json({ message: "Not Found" }, { status: 404 }) : new Response(null, { status: 502 });
  };
  const client = githubClient("secret", fake);
  assert.equal(await client.has("acme/repo", "c1", ".nexus/verify"), true);
  assert.equal(await client.has("acme/repo", "c2", ".nexus/verify"), false);
  await assert.rejects(client.has("acme/repo", "c3", ".nexus/verify"), /HTTP 502/);
  assert.deepEqual(asked, ["/repos/acme/repo/contents/.nexus/verify?ref=c1", "/repos/acme/repo/contents/.nexus/verify?ref=c2", "/repos/acme/repo/contents/.nexus/verify?ref=c3"]);
});

test("GitHub gives a commit's change against its base with each file's modes, and none it cannot show in full", async () => {
  const asked: string[] = [];
  const fake: typeof fetch = async (input) => {
    const path = new URL(String(input)).pathname; asked.push(path);
    if (path.endsWith("...c1")) return Response.json({ files: [{ filename: "b.ts", previous_filename: "a.ts", patch: "@@ -1 +1 @@\n-a\n+b" }, { filename: "logo.png" }], merge_base_commit: { sha: "m1" } });
    if (path.endsWith("/trees/m1")) return Response.json({ tree: [{ path: "a.ts", mode: "100644" }], truncated: false });
    if (path.endsWith("/trees/c1")) return Response.json({ tree: [{ path: "b.ts", mode: "100755" }, { path: "logo.png", mode: "100644" }], truncated: false });
    if (path.endsWith("/trees/m4")) return Response.json({ tree: [], truncated: false });
    if (path.endsWith("/trees/c4")) return Response.json({ tree: [], truncated: true });
    if (path.endsWith("...c4")) return Response.json({ files: [{ filename: "b.ts", patch: "+x" }], merge_base_commit: { sha: "m4" } });
    if (path.endsWith("...c2")) return Response.json({ files: Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}.ts`, patch: "+x" })) });
    if (path.endsWith("...gone")) return Response.json({ message: "Not Found" }, { status: 404 });
    return new Response(null, { status: 502 });
  };
  const client = githubClient("secret", fake);
  assert.deepEqual(await client.change("acme/repo", "release/1", "c1"), [{ path: "b.ts", previous: "a.ts", patch: "@@ -1 +1 @@\n-a\n+b", modes: ["100644", "100755"] }, { path: "logo.png", previous: null, patch: "", modes: [null, "100644"] }]);
  assert.equal(await client.change("acme/repo", "main", "c2"), null, "GitHub lists at most 300 files, so 300 may be a part");
  assert.equal(await client.change("acme/repo", "main", "gone"), null, "a commit GitHub no longer has");
  assert.equal(await client.change("acme/repo", "main", "c4"), null, "a tree too large to list leaves the modes unknown");
  await assert.rejects(client.change("acme/repo", "main", "c3"), /HTTP 502/);
  assert.deepEqual(asked, ["/repos/acme/repo/compare/release%2F1...c1", "/repos/acme/repo/git/trees/m1", "/repos/acme/repo/git/trees/c1", "/repos/acme/repo/compare/main...c2", "/repos/acme/repo/compare/main...gone", "/repos/acme/repo/compare/main...c4", "/repos/acme/repo/git/trees/m4", "/repos/acme/repo/git/trees/c4", "/repos/acme/repo/compare/main...c3"]);
});

for (const [name, headers, delay] of [
  ["short Retry-After", { "retry-after": "5" }, 5_000],
  ["long Retry-After", { "retry-after": "360" }, 360_000],
  ["dated Retry-After", { "retry-after": "Fri, 01 Jan 2027 00:03:00 GMT" }, 180_000],
  ["exhausted primary limit", { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1798761660" }, 60_000],
  ["both limits", { "retry-after": "90", "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1798761660" }, 90_000],
] as const) test(`GitHub honours ${name} before another repository's request`, async (t) => {
  let now = Date.parse("2027-01-01T00:00:00Z");
  t.mock.method(Date, "now", () => now);
  let calls = 0;
  const fake: typeof fetch = async () => ++calls === 1 ? new Response(null, { status: 403, headers }) : Response.json([]);
  const client = githubClient("secret", fake);
  await assert.rejects(client.find("acme/repo", "main"), /HTTP 403/);
  now += delay - 1;
  await assert.rejects(client.find("other/repo", "main"), /waiting for its rate limit/);
  assert.equal(calls, 1);
  now++;
  assert.deepEqual(await client.find("other/repo", "main"), []);
  assert.equal(calls, 2);
});

test("rediscovery reactivates a reopened PR without replaying its consumed feedback", async (t) => {
  const f = fixture(); t.after(() => f.registry.close());
  await f.watcher.poll();
  f.snapshot.comments.push({ id: "comment:old", text: "old feedback" });
  f.snapshot.failures.push({ id: "check:old", text: "old failed check" });
  f.snapshot.pr.checks = "failed";
  await f.watcher.poll();
  assert.equal(f.messages.length, 1);
  const seen = f.registry.prWatches.prWatch(f.id)!.links[0]!.seen;
  f.snapshot.pr.state = "closed";
  await f.watcher.poll();
  assert.equal(f.registry.prWatches.prWatch(f.id)?.links[0]?.pr.state, "closed");
  const restarted = prWatcher(f.options);
  f.calls.length = 0;
  await restarted.poll();
  assert.ok(!f.calls.includes("poll"));
  f.snapshot.pr.state = "open";
  await restarted.poll();
  assert.ok(f.calls.includes("poll"));
  assert.equal(f.registry.prWatches.prWatch(f.id)?.links[0]?.pr.state, "open");
  assert.deepEqual(f.registry.prWatches.prWatch(f.id)?.links[0]?.seen, seen);
  assert.equal(f.messages.length, 1);
  f.snapshot.comments.push({ id: "comment:new", text: "new feedback" });
  await restarted.poll();
  assert.equal(f.messages.length, 2);
  assert.match(f.messages[1]![1], /new feedback/);
  assert.doesNotMatch(f.messages[1]![1], /old feedback|old failed check/);
  f.snapshot.pr.checks = "passing"; f.snapshot.failures = [];
  await restarted.poll();
  assert.equal(f.messages.length, 3);
  assert.match(f.messages[2]![1], /All checks are passing/);
  await restarted.poll();
  assert.equal(f.messages.length, 3);
});

test("deployment drain retains PR-watch feedback for delivery after the barrier releases", async (t) => {
  const { turnGate } = await import("./drain.ts");
  const f = fixture();
  t.after(() => f.registry.close());
  let draining = true;
  const gate = turnGate(() => draining);
  const watcher = prWatcher({ ...f.options, inbox: f.inbox(f.registry, { send: (...args) => gate.run(() => f.harness.send(...args)) }) });
  f.snapshot.failures.push({ id: "failed:drain", text: "failed while draining" });
  await watcher.poll();
  assert.equal(f.messages.length, 0);
  const pending = f.registry.prWatches.prWatch(f.id)!.pending;
  assert.ok(pending);
  draining = false;
  await watcher.poll();
  assert.equal(f.messages.length, 1);
  assert.equal(f.messages[0]![2], pending.id);
  assert.equal(f.registry.prWatches.prWatch(f.id)!.pending, null);
});

test("feedback reaches a Claude worker thread typed into its session once its pylon runs, as agent activity only", async (t) => {
  const f = fixture(); t.after(() => f.registry.close());
  const claude = f.add("th-claude", true);
  const typed: PylonCommand[] = [];
  let outcome: "sent" | "blocked" = "blocked";
  const probe = { async command(_: PylonId, command: PylonCommand): Promise<CommandResult> { typed.push(command); return { kind: "send-worker", outcome, terminal: "t1", resumed: false }; } };
  const woken: ThreadId[] = [];
  const watcher = prWatcher({ ...f.options, inbox: agentInbox({ log: assert.fail, registry: f.registry, harness: f.harness, probes: new Map([[f.node, probe]]), wake(t) { woken.push(t.id); } }) });
  await watcher.poll();
  f.snapshot.comments.push({ id: "review:1", text: "review by owner (CHANGES_REQUESTED): https://example.com\r\n\tUse the cache\r\n" });
  await watcher.poll();
  assert.equal(typed.length, 0, "a paused pylon is woken, not typed into");
  assert.deepEqual(woken.filter((id) => id === claude).length, 1);
  const pending = f.registry.prWatches.prWatch(claude)!.pending!;
  assert.ok(pending);
  f.observe(claude, true);
  await watcher.poll();
  assert.equal(typed.length, 1);
  assert.equal(f.registry.prWatches.prWatch(claude)!.pending?.id, pending.id, "Claude at a dialog typed nothing, so the message waits");
  outcome = "sent";
  await watcher.poll();
  assert.equal(typed.length, 2);
  const command = typed[1] as Extract<PylonCommand, { kind: "send-worker" }>;
  assert.ok(command.text.startsWith(senders["pr-watch"].prefix));
  assert.match(command.text, /CHANGES_REQUESTED\): https:\/\/example.com\n  Use the cache$/, "line ends and tabs made typeable");
  assert.equal(f.registry.prWatches.prWatch(claude)!.pending, null);
  assert.deepEqual(f.registry.threads.workerMessage(claude, pending.id), { state: "sent", result: { session: "c0ffee00-0000-4000-8000-000000000000", outcome: "sent", resumed: false } });
  assert.equal(f.registry.threads.thread(claude)!.lastHumanActivityAt, 1, "automated feedback is never human activity");
  assert.equal(f.messages.filter(([thread]) => thread === claude).length, 0, "nothing reaches the harness");
  await watcher.poll();
  assert.equal(typed.length, 2);
});

test("feedback for a Claude worker handing back waits, typing nothing, and goes under its request ID once the fence lifts", async (t) => {
  const f = fixture(); t.after(() => f.registry.close());
  const claude = f.add("th-claude", true);
  f.observe(claude, true);
  const typed: PylonCommand[] = [];
  const probe = { async command(_: PylonId, command: PylonCommand): Promise<CommandResult> { typed.push(command); return { kind: "send-worker", outcome: "sent", terminal: "t1", resumed: false }; } };
  const watcher = prWatcher({ ...f.options, inbox: agentInbox({ log: assert.fail, registry: f.registry, harness: f.harness, probes: new Map([[f.node, probe]]), wake() {} }) });
  await watcher.poll();
  assert.ok(f.registry.threads.fenceWorker(claude, Date.now() + 60_000));
  f.snapshot.comments.push({ id: "review:1", text: "review by owner (CHANGES_REQUESTED): Use the cache" });
  await watcher.poll();
  await watcher.poll();
  const pending = f.registry.prWatches.prWatch(claude)!.pending!;
  assert.ok(pending, "the feedback waits");
  assert.equal(typed.length, 0, "nothing is typed while the worker hands back");
  assert.ok(f.registry.threads.liftFence(claude));
  await watcher.poll();
  assert.deepEqual(typed.map((c) => "requestId" in c ? c.requestId : null), [pending.id]);
  assert.equal(f.registry.prWatches.prWatch(claude)!.pending, null);
});

test("the client reads a PR's head, base and body, its changed files, and merges only the head it is given", async () => {
  const merges: unknown[] = [];
  let answer = (): Response => Response.json({ sha: "m".repeat(40), merged: true });
  const fake: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/merge")) { merges.push(JSON.parse(String(init?.body))); return answer(); }
    if (path.endsWith("/pulls/1")) return Response.json({ number: 1, title: "Fix", html_url: "https://github.com/acme/repo/pull/1", state: "open", merged: false, mergeable_state: "clean", body: "Not checked live: the deploy", merge_commit_sha: "t".repeat(40), head: { sha: "abc", ref: "feature" }, base: { ref: "main" } });
    if (path.endsWith("/files")) return Response.json([{ filename: "src/a.ts", patch: "@@ -1 +1 @@\n-a\n+b" }, { filename: "logo.png", previous_filename: "img/logo.png" }]);
    return Response.json(path.endsWith("/check-runs") ? { check_runs: [] } : []);
  };
  const client = githubClient("secret", fake);
  assert.deepEqual((await client.poll("acme/repo", 1)).detail, { head: "abc", branch: "feature", base: "main", body: "Not checked live: the deploy", mergeCommit: null }, "an unmerged PR's test merge commit is not its merge commit");
  assert.deepEqual(await client.files("acme/repo", 1), [{ path: "src/a.ts", previous: null, patch: "@@ -1 +1 @@\n-a\n+b" }, { path: "logo.png", previous: "img/logo.png", patch: "" }]);
  assert.deepEqual(await client.merge("acme/repo", 1, "abc"), { kind: "merged", commit: "m".repeat(40) });
  assert.deepEqual(merges, [{ sha: "abc", merge_method: "squash" }]);
  answer = () => Response.json({ message: "Resource not accessible by personal access token" }, { status: 403 });
  assert.deepEqual(await client.merge("acme/repo", 1, "abc"), { kind: "denied", message: "GitHub answered 403: Resource not accessible by personal access token" });
  answer = () => Response.json({ message: "Head branch was modified. Review and try the merge again." }, { status: 409 });
  assert.equal((await client.merge("acme/repo", 1, "abc")).kind, "refused");
  answer = () => Response.json({ message: "API rate limit exceeded" }, { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 60) } });
  await assert.rejects(client.merge("acme/repo", 1, "abc"), /HTTP 403/, "a rate limit is retried, not reported as a denial");
});

test("the client creates the label once, adds it to the PR, and reports a token that may not write as denied", async () => {
  const calls: [string, unknown][] = [];
  let create = (): Response => Response.json({}, { status: 201 });
  let add = (): Response => Response.json([{ name: "needs human review" }]);
  const fake: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    calls.push([`${init?.method} ${path}`, JSON.parse(String(init?.body))]);
    return path.endsWith("/issues/1/labels") ? add() : create();
  };
  const client = githubClient("secret", fake);
  assert.deepEqual(await client.label("acme/repo", 1, "needs human review"), { kind: "labelled" });
  assert.deepEqual(calls, [
    ["POST /repos/acme/repo/labels", { name: "needs human review", color: "d93f0b", description: "The Nexus review ran out of rounds" }],
    ["POST /repos/acme/repo/issues/1/labels", { labels: ["needs human review"] }],
  ]);
  create = () => Response.json({ message: "Validation Failed", errors: [{ code: "already_exists" }] }, { status: 422 });
  assert.deepEqual(await client.label("acme/repo", 1, "needs human review"), { kind: "labelled" }, "a label the repository has already is added");
  create = () => Response.json({ message: "Resource not accessible by personal access token" }, { status: 403 });
  add = () => Response.json({ message: "Resource not accessible by personal access token" }, { status: 403 });
  assert.deepEqual(await client.label("acme/repo", 1, "needs human review"), { kind: "denied", message: "GitHub answered 403: Resource not accessible by personal access token" });
  add = () => Response.json({ message: "Server Error" }, { status: 502 });
  await assert.rejects(client.label("acme/repo", 1, "needs human review"), /HTTP 502/, "a server error is retried, not reported as a denial");
});

test("the review loop hears of each PR the watch links open, once, and again after a call that failed", async (t) => {
  const f = fixture(); t.after(() => f.registry.close());
  const heard: string[] = [];
  let fail = true;
  // GitHub's search can list a PR that its own read already reports closed.
  const watcher = prWatcher({ ...f.options, github: { ...f.github, find: async () => [1] }, async linked(thread, pr) { heard.push(`${thread.id} #${pr.number} ${pr.state}`); if (fail) throw new Error("GitHub read failed"); } });
  await watcher.poll();
  assert.deepEqual(heard, ["th-1 #1 open"]);
  assert.equal(f.registry.prWatches.prWatch(f.id)?.links.length ?? 0, 0, "the link waits until the review loop heard of it");
  fail = false;
  await watcher.poll();
  await watcher.poll();
  assert.deepEqual(heard, ["th-1 #1 open", "th-1 #1 open"], "a saved link is not news again");
  assert.equal(f.registry.prWatches.prWatch(f.id)?.links[0]?.pr.number, 1);
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, state: "closed" } };
  f.add("th-2");
  await watcher.poll();
  assert.equal(f.registry.prWatches.prWatch("th-2" as ThreadId)?.links[0]?.pr.state, "closed");
  assert.equal(heard.length, 2, "a PR first read closed is not news");
});

test("the watch fires pull-request.linked once for each PR when it saves the link, and not for a link it could not save", async (t) => {
  const f = fixture(); t.after(() => f.registry.close());
  const linked = () => f.registry.threads.events("0", { kinds: ["pull-request.linked"] }).map((e) => `${e.thread} #${e.payload.number} ${e.payload.state}`);
  let fail = true;
  const watcher = prWatcher({ ...f.options, async linked() { if (fail) throw new Error("GitHub read failed"); } });
  await watcher.poll();
  assert.deepEqual(linked(), [], "a link the watch did not save is not linked");
  fail = false;
  await watcher.poll();
  f.snapshot.comments.push({ id: "comment:1", text: "Looks good" });
  await watcher.poll();
  assert.deepEqual(linked(), ["th-1 #1 open"]);
  assert.equal(f.registry.threads.events("0", { kinds: ["pull-request.feedback"] }).length, 1, "feedback on a linked PR is its own event");
});

test("a thread a queued thread waits for has its PR's merge seen when archived, capped or closed, and only then", async (t) => {
  const f = fixture(); t.after(() => f.registry.close());
  const queued = (after: ThreadId[], status: "queued" | "archived" = "queued") => f.registry.queue.saveQueued(testQueued({ id: `th-q${after.length}${status}` as ThreadId, title: "after", project: "project" as ProjectId, after, status }));
  const merged = (id: ThreadId) => f.registry.prWatches.prWatch(id)?.links[0]?.pr.state;
  await f.watcher.poll();
  f.registry.threads.setThreadStatus(f.id, "archived");
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, state: "merged" } };
  await f.watcher.poll();
  assert.equal(merged(f.id), "merged", "an archived thread whose PR the watch last read open has its merge seen, which retention waits for");

  const closed = f.add("th-closed");
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, state: "closed" } };
  f.registry.prWatches.savePrWatch(closed, { links: [{ pr: { ...f.snapshot.pr }, seen: [], failed: false }], commentWakes: 0, pending: null, error: null });
  f.registry.threads.setThreadStatus(closed, "archived");
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, state: "merged" } };
  await f.watcher.poll();
  assert.equal(merged(closed), "closed", "an archived thread with no open PR that nothing waits for is not polled");
  queued([closed], "archived");
  await f.watcher.poll();
  assert.equal(merged(closed), "closed", "a cancelled queued thread waits for nothing");
  queued([closed]);
  await f.watcher.poll();
  assert.equal(merged(closed), "merged", "an archived predecessor's merge is seen");

  const capped = f.add("th-capped");
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, state: "open" } };
  await f.watcher.poll();
  f.registry.prWatches.savePrWatch(capped, { ...f.registry.prWatches.prWatch(capped)!, commentWakes: 10 });
  queued([f.id, capped]);
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, state: "merged" } };
  await f.watcher.poll();
  assert.equal(merged(capped), "merged", "a capped watch still sees the merge");

  const reopened = f.add("th-reopened");
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, state: "closed" } };
  f.registry.prWatches.savePrWatch(reopened, { links: [{ pr: { ...f.snapshot.pr }, seen: [], failed: false }], commentWakes: 0, pending: null, error: null });
  queued([f.id, capped, reopened]);
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, state: "merged" } };
  await f.watcher.poll();
  assert.equal(merged(reopened), "merged", "a PR reopened and merged between two reads is seen merged");
});

test("a predecessor's PR that opened and merged between two reads, or behind a message the watch cannot deliver, is seen merged", async (t) => {
  const f = fixture(); t.after(() => f.registry.close());
  f.registry.queue.saveQueued(testQueued({ id: "th-queued" as ThreadId, title: "after", project: "project" as ProjectId, after: [f.id] }));
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, state: "merged" } };
  await f.watcher.poll();
  assert.equal(f.registry.prWatches.prWatch(f.id)?.links[0]?.pr.state, "merged", "a PR first found after its merge is linked merged");
  assert.deepEqual(f.registry.threads.events("0", { kinds: ["pull-request.linked"] }).map((e) => e.payload.state), ["merged"], "and its event says so");
  assert.ok(f.calls.includes("find:acme/repo:feature:all"));

  const held = f.add("th-held");
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, number: 2, state: "open" } };
  await f.watcher.poll();
  f.registry.prWatches.savePrWatch(held, { ...f.registry.prWatches.prWatch(held)!, pending: { id: "pr-watch:held", text: "news" } });
  f.registry.queue.saveQueued({ ...f.registry.queue.queuedThread("th-queued" as ThreadId)!, after: [f.id, held] });
  f.reject(true);
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, state: "merged" } };
  await f.watcher.poll();
  await f.watcher.poll();
  assert.equal(f.registry.prWatches.prWatch(held)?.pending?.id, "pr-watch:held", "the message still waits");
  assert.equal(f.registry.prWatches.prWatch(held)?.links.find((l) => l.pr.number === 2)?.pr.state, "merged", "its PR's merge is seen all the same");
});

test("a predecessor with one PR merged and another open, neither linked yet, still waits", async (t) => {
  const f = fixture(); t.after(() => f.registry.close());
  f.registry.queue.saveQueued(testQueued({ id: "th-queued" as ThreadId, title: "after", project: "project" as ProjectId, after: [f.id] }));
  f.registry.prWatches.savePrWatch(f.id, { links: [], commentWakes: 10, pending: null, error: null });
  const pr = (number: number, state: "open" | "merged") => ({ ...structuredClone(f.snapshot), pr: { ...f.snapshot.pr, number, state, url: `https://github.com/acme/repo/pull/${number}` } });
  const watcher = prWatcher({ ...f.options, github: { find: async (_repo: string, _branch: string, state = "open") => state === "all" ? [1, 2] : [2], poll: async (_repo: string, n: number) => pr(n, n === 1 ? "merged" : "open") } });
  await watcher.poll();
  const links = f.registry.prWatches.prWatch(f.id)!.links;
  assert.deepEqual(links.map((l) => [l.pr.number, l.pr.state, l.pr.url === ""]), [[1, "merged", false], [2, "open", true]], "the open PR is linked unread, so the watch baselines it");
  assert.deepEqual(waitOf(f.registry, f.id), { thread: f.id, state: "waiting", why: "PR #2 is open" });
});

test("a predecessor's PRs are read before any is saved, and a known one that closes or reopens keeps its state current", async (t) => {
  const f = fixture(); t.after(() => f.registry.close());
  f.registry.queue.saveQueued(testQueued({ id: "th-queued" as ThreadId, title: "after", project: "project" as ProjectId, after: [f.id] }));
  f.registry.prWatches.savePrWatch(f.id, { links: [], commentWakes: 10, pending: null, error: null });
  const pr = (number: number, state: "open" | "merged" | "closed") => ({ ...structuredClone(f.snapshot), pr: { ...f.snapshot.pr, number, state, url: `https://github.com/acme/repo/pull/${number}` } });
  const states = new Map<number, "open" | "merged" | "closed">([[1, "merged"], [2, "open"]]);
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  let asked = () => {};
  const second = new Promise<void>((resolve) => { asked = resolve; });
  let hold = true;
  const watcher = prWatcher({ ...f.options, github: {
    find: async (_repo: string, _branch: string, state = "open") => state === "all" ? [1, 2] : [],
    poll: async (_repo: string, n: number) => { if (n === 2 && hold) { asked(); await held; } return pr(n, states.get(n)!); },
  } });
  const pass = watcher.poll();
  await second;
  assert.equal(waitOf(f.registry, f.id).state, "waiting", "while the open PR's read is under way, the merge beside it lands nothing");
  release();
  await pass;
  hold = false;
  assert.deepEqual(waitOf(f.registry, f.id), { thread: f.id, state: "waiting", why: "PR #2 is open" });

  states.set(2, "closed");
  await watcher.poll();
  assert.deepEqual(f.registry.prWatches.prWatch(f.id)!.links.map((l) => [l.pr.number, l.pr.state]), [[1, "merged"], [2, "closed"]]);
  assert.equal(waitOf(f.registry, f.id).state, "landed", "once the open one closes, the merged one lands the thread");

  states.set(2, "open");
  await watcher.poll();
  assert.deepEqual(waitOf(f.registry, f.id), { thread: f.id, state: "waiting", why: "PR #2 is open" }, "a reopened PR holds it again");
  assert.equal(f.registry.prWatches.prWatch(f.id)!.links[1]!.pr.url, "", "a PR the watch never read stays unread, so its comments are baselined");
});

test("a branch a thread checks out links no PR, so a thread queued after it waits; the branch it pushes, force-pushed too, links its own", async (t) => {
  const f = fixture(); t.after(() => f.registry.close());
  const dir = await tempDir("nexus-pr-watch-git-", t);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = async (cwd: string, ...args: string[]) => (await promisify(execFile)("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], { cwd, env, encoding: "utf8" })).stdout.trim();
  await git(dir, "init", "-q", "--bare", "remote.git");
  await git(dir, "clone", "-q", "remote.git", "seed");
  const seed = join(dir, "seed");
  await git(seed, "commit", "-q", "--allow-empty", "-m", "main");
  await git(seed, "push", "-q", "origin", "HEAD:main");
  await git(seed, "checkout", "-qb", "feat/pipeline-items");
  await git(seed, "commit", "-q", "--allow-empty", "-m", "an earlier thread's work, merged as #180");
  await git(seed, "push", "-q", "origin", "feat/pipeline-items");
  // As pylon-vm-backend clones a thread's checkout.
  await git(dir, "clone", "-q", "--no-checkout", "remote.git", "checkout");
  const checkout = join(dir, "checkout");
  await git(checkout, "checkout", "-q", "-B", "main", "origin/main");

  const builder = f.add("th-builder", true, null);
  const pylonId = f.registry.threads.thread(builder)!.pylonId;
  const guest = fakeGuest(() => { throw new Error("unused"); });
  guest.exec = async (argv) => ({ exitCode: 0, output: (await promisify(execFile)(argv[0]!, argv.slice(1), { cwd: checkout, env, encoding: "utf8" })).stdout, truncated: false });
  let previous: PylonObservation | "absent" = "absent";
  async function observe() {
    const pylon = runningPylon(pylonId, { liveHash: "hash" as LiveHash, git: await gitFacts(guest) });
    f.registry.threads.ingested(null, ingest({ type: "pylon", pylon }, f.node, new Map([[pylonId, previous]]), Date.now()));
    previous = pylon;
  }
  const prs = new Map<string, PrSnapshot>();
  const pr = (number: number, branch: string, state: "open" | "merged") => prs.set(branch, { pr: testPr({ number, title: branch, state, checks: "passing" }), detail: { head: "1".repeat(40), branch, base: "main", body: "", mergeCommit: null }, failures: [], comments: [] });
  const github = {
    async find(_repo: string, branch: string, state = "open") { const s = prs.get(branch); return s !== undefined && (state === "all" || s.pr.state === "open") ? [s.pr.number] : []; },
    async poll(_repo: string, number: number) { return structuredClone([...prs.values()].find((s) => s.pr.number === number)!); },
  };
  const watcher = prWatcher({ registry: f.registry, github, inbox: f.inbox() });
  const starts: ThreadId[] = [];
  const queue = threadQueue({ registry: f.registry, policy: soloPolicy, gate: { run: (action) => action() }, send: async () => {}, async startThread({ queued }) { starts.push(queued!); throw new Error("not started in this test"); } });
  f.registry.queue.saveQueued(testQueued({ id: "th-after" as ThreadId, title: "after", project: "project" as ProjectId, after: [builder] }));
  pr(180, "feat/pipeline-items", "merged");

  await observe();
  await git(checkout, "checkout", "-q", "feat/pipeline-items");
  await git(checkout, "fetch", "-q", "origin");
  await observe();
  await watcher.poll();
  await queue.poll();
  assert.deepEqual(starts, [], "the queued thread stays queued");
  assert.deepEqual(waitOf(f.registry, builder), { thread: builder, state: "waiting", why: "has no pull request yet" });
  assert.deepEqual(f.registry.prWatches.prWatch(builder)?.links ?? [], []);
  assert.deepEqual(f.registry.threads.outputs(builder).filter((o) => o.kind === "branch"), [], "a branch read from origin is not the thread's output");

  await git(checkout, "checkout", "-q", "-b", "fix/own-branches", "main");
  await git(checkout, "commit", "-q", "--allow-empty", "-m", "the builder's work");
  await git(checkout, "-c", "push.default=current", "push", "-q", "origin");
  await observe();
  pr(181, "fix/own-branches", "open");
  await watcher.poll();
  assert.deepEqual(waitOf(f.registry, builder), { thread: builder, state: "waiting", why: "PR #181 is open" });
  await git(checkout, "commit", "-q", "--amend", "--allow-empty", "-m", "the builder's work, rebased");
  await git(checkout, "push", "-q", "--force", "origin", "fix/own-branches");
  await git(checkout, "fetch", "-q", "origin");
  await observe();
  pr(181, "fix/own-branches", "merged");
  await watcher.poll();
  await queue.poll();
  assert.deepEqual(f.registry.threads.outputs(builder).filter((o) => o.kind === "branch").map((o) => o.ref), ["origin/fix/own-branches"]);
  assert.deepEqual(f.registry.prWatches.prWatch(builder)?.links.map((l) => [l.pr.number, l.pr.state]), [[181, "merged"]]);
  assert.deepEqual(starts, ["th-after"], "the queued thread starts once the builder's own PR merges");
});

test("a PR whose branch another clone pushed links to the thread whose checkout made its head, not to a same-named branch", async (t) => {
  const f = fixture(); t.after(() => f.registry.close());
  const dir = await tempDir("nexus-pr-watch-git-", t);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = async (cwd: string, ...args: string[]) => (await promisify(execFile)("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], { cwd, env, encoding: "utf8" })).stdout.trim();
  await git(dir, "init", "-q", "--bare", "--initial-branch=main", "remote.git");
  await git(dir, "clone", "-q", "remote.git", "seed");
  await git(join(dir, "seed"), "commit", "-q", "--allow-empty", "-m", "main");
  await git(join(dir, "seed"), "push", "-q", "origin", "HEAD:main");
  const prs = new Map<string, PrSnapshot>();
  const github = {
    async find(_repo: string, branch: string, state = "open") { const s = prs.get(branch); return s !== undefined && (state === "all" || s.pr.state === "open") ? [s.pr.number] : []; },
    async poll(_repo: string, number: number) { return structuredClone([...prs.values()].find((s) => s.pr.number === number)!); },
  };
  const watcher = prWatcher({ registry: f.registry, github, inbox: f.inbox() });
  async function thread(id: string) {
    await git(dir, "clone", "-q", "remote.git", id);
    const checkout = join(dir, id);
    const thread = f.add(id, true, null);
    const pylonId = f.registry.threads.thread(thread)!.pylonId;
    const guest = fakeGuest(() => { throw new Error("unused"); });
    guest.exec = async (argv) => ({ exitCode: 0, output: (await promisify(execFile)(argv[0]!, argv.slice(1), { cwd: checkout, env, encoding: "utf8" })).stdout, truncated: false });
    let previous: PylonObservation | "absent" = "absent";
    async function observe() {
      const pylon = runningPylon(pylonId, { liveHash: "hash" as LiveHash, git: await gitFacts(guest) });
      f.registry.threads.ingested(null, ingest({ type: "pylon", pylon }, f.node, new Map([[pylonId, previous]]), Date.now()));
      previous = pylon;
    }
    await observe();
    return { thread, checkout, observe };
  }
  const builder = await thread("th-builder");
  const namesake = await thread("th-namesake");
  await git(builder.checkout, "checkout", "-qb", "fix/cleanup-daily");
  await git(builder.checkout, "commit", "-q", "--allow-empty", "-m", "the builder's work");
  await git(namesake.checkout, "checkout", "-qb", "fix/cleanup-daily");
  await git(namesake.checkout, "commit", "-q", "--allow-empty", "-m", "another thread's work under the same name");
  // As a subagent's own clone of the checkout pushes the branch, so the checkout's reflog records no push.
  await git(dir, "clone", "-q", builder.checkout, "subagent");
  await git(join(dir, "subagent"), "push", "-q", join(dir, "remote.git"), "fix/cleanup-daily");
  prs.set("fix/cleanup-daily", { pr: testPr({ number: 409, title: "daily cleanup", checks: "passing" }), detail: { head: await git(builder.checkout, "rev-parse", "HEAD"), branch: "fix/cleanup-daily", base: "main", body: "", mergeCommit: null }, failures: [], comments: [] });

  await builder.observe();
  await watcher.poll();
  assert.deepEqual(f.registry.prWatches.prWatch(builder.thread)?.links ?? [], [], "before its checkout fetches, nothing shows the branch reached GitHub");
  for (const c of [builder, namesake]) { await git(c.checkout, "fetch", "-q", "origin"); await c.observe(); }
  await watcher.poll();
  assert.deepEqual(f.registry.prWatches.prWatch(builder.thread)?.links.map((l) => l.pr.number), [409]);
  assert.deepEqual(f.registry.threads.outputs(builder.thread).filter((o) => o.kind === "branch").map((o) => o.ref), ["origin/fix/cleanup-daily"]);
  assert.deepEqual(f.registry.prWatches.prWatch(namesake.thread)?.links ?? [], [], "a same-named branch that does not hold the PR's head links nothing");
  assert.deepEqual(f.registry.threads.outputs(namesake.thread).filter((o) => o.kind === "branch"), []);
});

test("a pass reads no archived or deleted thread that no queued thread waits for", async (t) => {
  const f = fixture(); t.after(() => f.registry.close());
  const archived = f.add("th-archived");
  const deleted = f.add("th-deleted");
  f.registry.threads.setThreadStatus(archived, "archived");
  f.registry.threads.setThreadStatus(deleted, "deleted");
  const asked: ThreadId[] = [];
  const registry = { ...f.registry, reviews: { ...f.registry.reviews, isReviewer: (id: ThreadId) => { asked.push(id); return f.registry.reviews.isReviewer(id); } } };
  await prWatcher({ ...f.options, registry }).poll();
  assert.deepEqual(asked, [f.id]);
  assert.equal(f.registry.prWatches.prWatch(f.id)?.links[0]?.pr.number, 1);
});

test("a thread's linked open pull requests are read together, and their news comes in link order", async (t) => {
  const f = fixture(); t.after(() => f.registry.close());
  const asked: number[] = [];
  const pending: (() => void)[] = [];
  const pr = (number: number): PrSnapshot => ({ ...structuredClone(f.snapshot), pr: { ...f.snapshot.pr, number, url: `https://github.com/acme/repo/pull/${number}` }, failures: [{ id: `f${number}`, text: `Check failed on #${number}` }] });
  const watcher = prWatcher({ ...f.options, github: { find: async () => [1, 2], poll(_repo: string, n: number) {
    asked.push(n);
    return new Promise<PrSnapshot>((resolve) => pending.push(() => resolve(pr(n))));
  } } });
  const pass = watcher.poll();
  for (let i = 0; i < 20 && asked.length < 2; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(asked, [1, 2], "both polls are in flight before either answers");
  pending.reverse().forEach((answer) => answer());
  await pass;
  const state = f.registry.prWatches.prWatch(f.id)!;
  assert.deepEqual(state.links.map((l) => l.pr.number), [1, 2]);
  assert.match(String(f.messages.at(-1)![1]), /Check failed on #1[\s\S]*Check failed on #2/);
});

test("the watch stops after its comment cap of comment-only wakes in a row, and says so", async (t) => {
  const f = fixture(); t.after(() => f.registry.close());
  f.registry.prWatches.savePrWatch(f.id, { links: [{ pr: f.snapshot.pr, seen: [], failed: false }], commentWakes: commentCap - 1, pending: null, error: null });
  f.snapshot = { ...f.snapshot, comments: [{ id: "issue-comment:1", text: "issue-comment by owner: please rename it" }] };
  await f.watcher.poll();
  assert.equal(f.registry.prWatches.prWatch(f.id)!.commentWakes, commentCap);
  assert.match(String(f.messages.at(-1)![1]), new RegExp(`PR watching stopped after ${commentCap} consecutive comment-only wakes\\.$`));
  const calls = f.calls.length;
  f.snapshot = { ...f.snapshot, comments: [...f.snapshot.comments, { id: "issue-comment:2", text: "issue-comment by owner: and test it" }] };
  await f.watcher.poll();
  assert.deepEqual(f.calls.slice(calls), [], "a stopped watch reads GitHub no more");
});

/** A GitHub that answers every path with an ETag of its own, 304 once asked with it, and records each request's If-None-Match. */
function etagGitHub(answer: (path: string) => unknown = () => [], before: (path: string) => Promise<void> = async () => {}) {
  const asked: { path: string; etag: string | null }[] = [];
  const fake: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname + url.search;
    const etag = new Headers(init?.headers).get("if-none-match");
    asked.push({ path, etag });
    await before(path);
    const value = answer(url.pathname);
    const tag = `"${Buffer.from(`${path} ${JSON.stringify(value)}`).toString("base64")}"`;
    return etag === tag ? new Response(null, { status: 304 }) : Response.json(value, { headers: { etag: tag } });
  };
  return { asked, client: githubClient("secret", fake) };
}

test("a cached GitHub resource that is read again stays cached past 4096 newer ones, and is asked for with its ETag", async () => {
  const { asked, client } = etagGitHub();
  await client.find("acme/repo", "kept");
  for (let i = 0; i < 4095; i++) await client.find("acme/repo", `other-${i}`);
  await client.find("acme/repo", "kept");
  await client.find("acme/repo", "newest");
  await client.find("acme/repo", "kept");
  assert.notEqual(asked.at(-1)!.etag, null, "the resource read again was not evicted");
  await client.find("acme/repo", "other-0");
  assert.equal(asked.at(-1)!.etag, null, "the least recently read one was");
});

test("a PR's commit resources leave the cache once its head moves or it closes", async () => {
  let head = "a".repeat(40);
  let state = "open";
  const { asked, client } = etagGitHub((path) => path.endsWith("/pulls/1")
    ? { number: 1, title: "Fix", html_url: "https://github.com/acme/repo/pull/1", state, merged: false, mergeable_state: "clean", head: { sha: head, ref: "feature" }, base: { ref: "main" } }
    : path.endsWith("/check-runs") ? { check_runs: [] } : []);
  const commits = () => asked.filter((a) => a.path.includes(`/commits/${"a".repeat(40)}/`));
  await client.poll("acme/repo", 1);
  await client.poll("acme/repo", 1);
  assert.ok(commits().slice(2).every((a) => a.etag !== null), "an unmoved head's checks are asked for with their ETags");
  head = "b".repeat(40);
  await client.poll("acme/repo", 1);
  head = "a".repeat(40);
  const before = commits().length;
  await client.poll("acme/repo", 1);
  assert.deepEqual(commits().slice(before).map((a) => a.etag), [null, null], "the old head's check runs and statuses were dropped");
  state = "closed";
  await client.poll("acme/repo", 1);
  state = "open";
  const reopened = commits().length;
  await client.poll("acme/repo", 1);
  assert.deepEqual(commits().slice(reopened).map((a) => a.etag), [null, null], "a closed PR's were too");
});

test("a contents read waits out GitHub's rate limit like any other read", async (t) => {
  let now = Date.parse("2027-01-01T00:00:00Z");
  t.mock.method(Date, "now", () => now);
  let calls = 0;
  const fake: typeof fetch = async () => ++calls === 1 ? new Response(null, { status: 403, headers: { "retry-after": "60" } }) : new Response(null, { status: 404 });
  const client = githubClient("secret", fake);
  await assert.rejects(client.find("acme/repo", "main"), /HTTP 403/);
  await assert.rejects(client.has("acme/repo", "abc", ".nexus/verify"), /waiting for its rate limit/);
  assert.equal(calls, 1);
  now += 60_000;
  assert.equal(await client.has("acme/repo", "abc", ".nexus/verify"), false);
  assert.equal(calls, 2);
});

test("a GitHub answer of not modified that comes after its resource was evicted still keeps the cache at 4096", async () => {
  let held: Promise<void> | null = null;
  const { asked, client } = etagGitHub(undefined, async (path) => { if (path.includes("kept") && held !== null) await held; });
  await client.find("acme/repo", "kept");
  for (let i = 0; i < 4095; i++) await client.find("acme/repo", `other-${i}`);
  const release = Promise.withResolvers<void>();
  held = release.promise;
  const late = client.find("acme/repo", "kept");
  await client.find("acme/repo", "newest");
  release.resolve();
  await late;
  await client.find("acme/repo", "other-0");
  assert.equal(asked.at(-1)!.etag, null, "the late answer evicted the least recently used resource");
});

test("a turn end reads the thread's pushed branches again and links its pull request at once, reading no other thread", async (t) => {
  const f = fixture(); t.after(() => f.registry.close());
  const builder = f.add("th-2", false, null);
  const linked: [ThreadId, number][] = [];
  const freshened: ThreadId[] = [];
  const watcher = prWatcher({
    ...f.options,
    linked: async (thread, pr) => { linked.push([thread.id, pr.number]); },
    // The probe's read after the turn sees the branch the turn pushed.
    fresh: async (thread) => {
      freshened.push(thread.id);
      f.registry.threads.apply({ record: "output", pylonId: thread.pylonId, kind: "branch", ref: "origin/pushed" });
    },
  });
  await watcher.turnEnded(builder);
  assert.deepEqual(freshened, [builder]);
  assert.deepEqual(f.calls, ["find:acme/repo:pushed", "poll"], "only the thread whose turn ended is read");
  assert.deepEqual(linked, [[builder, 1]]);
  assert.equal(f.registry.prWatches.prWatch(f.id), null);
  assert.deepEqual(watcher.passes(), { started: 0, finished: 0 }, "a turn end's pass is not a pass over every thread");
});

test("a turn end whose fresh read fails still reads the branches the registry holds", async (t) => {
  const f = fixture(); t.after(() => f.registry.close());
  const watcher = prWatcher({ ...f.options, fresh: async () => { throw new Error("pylon is stopped, not running"); } });
  await watcher.turnEnded(f.id);
  assert.deepEqual(f.calls, ["find:acme/repo:feature", "poll"]);
  assert.equal(f.registry.prWatches.prWatch(f.id)?.links[0]?.pr.number, 1);
});

test("close waits for a turn end's fresh read, and no pass reads GitHub after it", async (t) => {
  const f = fixture(); t.after(() => f.registry.close());
  const read = Promise.withResolvers<void>();
  const asked = Promise.withResolvers<void>();
  const watcher = prWatcher({ ...f.options, fresh: async () => { asked.resolve(); await read.promise; } });
  const ended = watcher.turnEnded(f.id);
  await asked.promise;
  const closed = watcher.close();
  read.resolve();
  await closed;
  await ended;
  assert.deepEqual(f.calls, []);
});

test("an archived builder's open pull request that no review will start for stops needing the person once it merges outside Nexus", async (t) => {
  const f = fixture(); t.after(() => f.registry.close());
  f.registry.projects.editProject("project" as ProjectId, (p) => ({ ...p, autoReview: { mode: "land", enabledBy: "nLAPTOP" } }));
  await f.watcher.poll();
  f.registry.threads.setThreadStatus(f.id, "archived");
  assert.equal(f.registry.threads.attention(f.id), "decision");
  assert.deepEqual(f.registry.threads.needs(f.id).map((n) => n.kind), ["unreviewed"]);
  f.snapshot.pr.state = "merged";
  await f.watcher.poll();
  assert.deepEqual(f.registry.threads.needs(f.id), [], "the watch reads an archived thread's open pull request, and sees it merged");
  assert.equal(f.registry.threads.attention(f.id), null);
});

test("a pass reads a few threads at once, and two threads that pushed one branch share its read", async (t) => {
  const f = fixture();
  for (let i = 2; i <= 24; i++) f.add(`th-${i}`, false, `origin/feature-${i}`);
  f.add("th-25", false, "origin/feature-2");
  let reading = 0;
  let most = 0;
  const finds: string[] = [];
  const github = {
    async find(_repo: string, branch: string, state = "open") {
      finds.push(`${branch}:${state}`);
      most = Math.max(most, ++reading);
      await new Promise((resolve) => setTimeout(resolve, 5));
      reading--;
      return [];
    },
    async poll(): Promise<PrSnapshot> { throw new Error("no pull request is open"); },
  };
  const watcher = prWatcher({ ...f.options, github });
  t.after(() => watcher.close());
  await watcher.poll();
  assert.ok(most > 1 && most <= 6, `${most} threads were read at once`);
  assert.equal(finds.length, 24, "one find for each branch, the shared one too");
  assert.deepEqual(new Set(finds).size, finds.length);
  assert.ok(finds.includes("feature-2:open"));
});

test("two threads that link one PR in the same pass are told of it one at a time", async (t) => {
  const f = fixture();
  f.add("th-2");
  let hearing = 0;
  let most = 0;
  const heard: string[] = [];
  const watcher = prWatcher({ ...f.options, linked: async (thread, pr) => {
    most = Math.max(most, ++hearing);
    await new Promise((resolve) => setTimeout(resolve, 5));
    heard.push(`${thread.id}#${pr.number}`);
    hearing--;
  } });
  t.after(() => watcher.close());
  await watcher.poll();
  assert.deepEqual(heard.sort(), ["th-1#1", "th-2#1"]);
  assert.equal(most, 1, "the review loop checks for a review of the PR before it starts one, so the second waits for the first");
});
