import { peopleOf, solo } from "./people.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
import { join } from "node:path";
import type { NodeName, PylonId, ThreadId } from "../foundation/ids.ts";
import { freeHeldRoom } from "./placement.ts";
import { alice } from "../test-support/api-kit.ts";
import { tailnet } from "../test-support/people.ts";
import type { ImageId } from "../foundation/ids.ts";
import type { PrSnapshot } from "./github.ts";
import type { HoldCode } from "../contract/reserved.ts";
import { reservedNames } from "../contract/reserved.ts";
import { landing } from "./dashboard/cards.ts";
import { checkBeside, liveNote } from "./wording.ts";
import { ended, humanLabel, personPhase, roundsSpent } from "./review-model.ts";
import type { Review } from "../contract/reviews.ts";
import type { Project } from "../contract/projects.ts";
import { commentCap, prWatchMs } from "./pr-watch-model.ts";
import { personNeeds } from "./work-model.ts";
import { waitOf } from "./queue.ts";
import { threadStage } from "./pipeline.ts";
import { runDoctor } from "./doctor-run.ts";
import { parseTailscaleStatus } from "../tailscale.ts";
import { reviewView } from "./review-view.ts";
import { runningPylon, testCapacity, testObservation, until, watch } from "../test-support/kit.ts";
import { testPr, testReview } from "../test-support/registry-kit.ts";
import { checkCaller, reviewerCaller, senders, verifyCaller } from "./agent-protocol.ts";
import { desiredPhase, idlePolicy } from "./reconcile.ts";
import { Refusal } from "./refusal.ts";
import { pins, reviewSaidText, node, self, head1, head2, merged, tempDb, previous, fixture, shown, workerRead, archive, saveOlder, verdict, answers, serious, declined, undeclared, released, reviewing, autoReviewing, changesAsked, approved, secondBuilder, conflicting, rebased, pushed, silent, claudeToken, sharedReview, inLine, capped } from "./review-kit.ts";

test("a Claude builder's PR gets a harness reviewer, and findings, fixes and new commits go round until it approves", async (t) => {
  const f = fixture(t);
  const loop = f.loop();
  const started = await loop.start(f.builder, { land: null });
  assert.deepEqual(started.models, { builder: "claude-opus-5-5", reviewer: "gpt-6-astra" }, "another model family than the builder's");
  assert.equal(started.maxRounds, 5, "a review runs 5 rounds unless asked for fewer");
  await loop.poll();
  assert.equal(f.started[0]!.request.claude, undefined, "the reviewer is a harness thread");
  assert.equal(f.started[0]!.request.branch, "feature");
  const reviewer = f.review().reviewer;
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0]!.to, reviewer);
  assert.ok(f.sent[0]!.message.text.startsWith(senders.review.prefix));
  assert.match(f.sent[0]!.message.text, new RegExp(`git checkout --detach ${head1}`));
  for (const name of Object.values(reservedNames)) assert.ok(f.sent[0]!.message.text.includes(name), `the reviewer is told that ${name} need the person`);
  assert.match(f.sent[0]!.message.text, /Not checked live: the cache under real traffic/, "the description reaches the reviewer");
  assert.equal(f.sent[0]!.message.sender, "review");
  assert.equal(f.registry.reviews.isReviewer(reviewer), true);

  f.reply(reviewer, verdict(f.review(), { verdict: "changes", findings: [serious] }));
  await loop.poll();
  assert.equal(f.review().phase.kind, "fixing");
  assert.equal(f.sent[1]!.to, f.builder);
  assert.match(f.sent[1]!.message.text, /F1 \(P1\) src\/cache.ts:1: The cache never expires\n {4}Add a TTL\./);
  assert.match(f.sent[1]!.message.text, /```nexus-review-answers/);

  f.reply(f.builder, answers(f.review(), [{ id: "F1", action: "fixed", reason: "Added a 5-minute TTL." }]));
  await loop.poll();
  assert.equal(f.sent.length, 2, "the loop waits for the push the builder says it made");
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, head: head2 } };
  await loop.poll();
  assert.equal(f.review().rounds.length, 2);
  assert.equal(f.review().rounds[1]!.head, head2);
  assert.equal(f.sent[2]!.to, reviewer);
  assert.match(f.sent[2]!.message.text, new RegExp(`git diff ${head1}..${head2}`));
  assert.match(f.sent[2]!.message.text, /F1: fixed\. Added a 5-minute TTL\./);

  f.reply(reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "approved" }, "approval runs the check, then stops when no landing was asked for");
  assert.deepEqual(f.review().rounds[1]!.check, { passed: true, output: "ok" });
  assert.deepEqual(f.registry.threads.events("0", { kinds: ["review.changed"] }).map((e) => [(e.payload.phase as { kind: string }).kind, e.payload.round]),
    [["reviewing", 1], ["fixing", 1], ["reviewing", 2], ["checking", 2], ["approved", 2]]);
  assert.equal(f.registry.threads.thread(f.builder)!.lastHumanActivityAt, 1, "nothing in the loop is human activity");
});

test("whether a node needs a held builder's room back is asked without reading every pylon the node ever had", async (t) => {
  // Placement reads the registry's clock, the real one, so the review began 8 minutes before it, just after the builder's turn.
  const f = fixture(t);
  f.tick(Date.now() - idlePolicy.agentIdleMs - 3 * 60_000 - f.now);
  f.registry.threads.recordActivity(f.builder, { agent: f.now - 60_000 });
  await reviewing(f);
  const pylon = f.registry.threads.pylon(f.registry.threads.thread(f.builder)!.pylonId)!;
  const reads: string[] = [];
  const counted = { ...f.registry, threads: { ...f.registry.threads,
    pylonsWithThreadsOn: (name: NodeName) => { reads.push("every pylon with its thread"); return f.registry.threads.pylonsWithThreadsOn(name); },
    pylonsWithStatusOn: (name: NodeName) => { reads.push("every pylon with its status"); return f.registry.threads.pylonsWithStatusOn(name); },
    pylonsWithThreadsAmong: (name: NodeName, ids: readonly PylonId[]) => { reads.push(`among ${ids.join(" ")}`); return f.registry.threads.pylonsWithThreadsAmong(name, ids); },
  } };
  const observed = (committedMemoryGiB: number) => {
    const capacity = testCapacity({ memoryGiB: 16, committedMemoryGiB });
    f.registry.threads.ingested(testObservation(pylon.node, { capacity, pylons: [runningPylon(pylon.pylonId)] }), [{ record: "node", node: pylon.node, state: "online", capacity }]);
  };
  observed(pylon.boot.resources.memoryGiB);
  assert.deepEqual(freeHeldRoom(counted, pylon.node), [], "a node with room keeps the hold");
  observed(20);
  assert.deepEqual(freeHeldRoom(counted, pylon.node), [f.builder], "one committed past its memory takes the held builder's room back");
  assert.deepEqual(reads, [`among ${pylon.pylonId}`, `among ${pylon.pylonId}`], "each time by one read of the pylons that are up or may come up");
});

test("a builder's pylon stays up while its reviewer reads a round, so its findings need no wake, and never while the review waits on the person", async (t) => {
  // The registry reads the real clock, so the fixture's starts there, with the builder's turn just ended.
  const setUp = (idle = false) => {
    const f = fixture(t);
    f.tick(Date.now() - f.now);
    if (!idle) f.registry.threads.recordActivity(f.builder, { agent: f.now - 60_000 });
    return { f, loop: f.loop(), builder: () => desiredPhase(f.registry.threads.thread(f.builder)!, f.now) };
  };
  const { f, loop, builder } = setUp();
  await loop.start(f.builder, { land: null });
  await loop.poll();
  const reviewer = f.review().reviewer;
  f.tick(idlePolicy.agentIdleMs + 3 * 60_000);
  assert.equal(builder(), "running", "a reviewer that reads for 8 minutes finds the builder up");
  const builderPylon = f.registry.threads.pylon(f.registry.threads.thread(f.builder)!.pylonId)!;
  const held = () => f.registry.threads.pylonsWithHeldThreadsOn(builderPylon.node).map(({ pylon, thread }) => [pylon.pylonId, thread.id]);
  assert.deepEqual(held(), [[builderPylon.pylonId, f.builder]], "placement finds the held builder among its node's threads");
  f.reply(reviewer, verdict(f.review(), { verdict: "changes", findings: [serious] }));
  const read = f.holdPolls(0);
  const pass = loop.poll();
  await read.entered;
  assert.equal(f.review().outbox?.to, "builder");
  assert.equal(builder(), "running", "findings that wait on GitHub before they go still find the builder up");
  read.release();
  await pass;
  assert.equal(f.sent.at(-1)!.to, f.builder);
  assert.equal(f.registry.threads.thread(f.builder)!.awaitedUntil, undefined, "the findings went, so the review awaits the builder no more");
  assert.deepEqual(held(), [], "and no longer once the review awaits it no more");

  f.reply(f.builder, answers(f.review(), [{ id: "F1", action: "fixed", reason: "Added a TTL." }]));
  f.registry.threads.recordActivity(f.builder, { agent: f.now });
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, head: head2 } };
  await loop.poll();
  await loop.poll();
  assert.equal(f.review().phase.kind, "reviewing");
  f.tick(29 * 60_000);
  assert.equal(builder(), "running", "each round keeps it up");
  f.tick(2 * 60_000);
  assert.equal(builder(), "paused", "a reviewer that reads for over 30 minutes holds the builder's memory no longer");
  f.reply(reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "approved" });
  assert.equal(builder(), "paused", "an approval that waits for the person's Land holds nothing up");

  const failing = setUp();
  await failing.loop.start(failing.f.builder, { land: null, rounds: 1 });
  await failing.loop.poll();
  failing.f.failedTurn(failing.f.review().reviewer, "Request timed out.");
  await failing.loop.poll();
  failing.f.tick(idlePolicy.agentIdleMs);
  assert.equal(failing.f.review().phase.kind, "reviewing");
  assert.equal(failing.builder(), "paused", "nor while the reviewer's model fails");
  failing.f.tick(2 * 60_000);
  await failing.loop.poll();
  failing.f.reply(failing.f.review().reviewer, verdict(failing.f.review(), { verdict: "changes", findings: [serious] }));
  await failing.loop.poll();
  assert.equal(failing.f.review().phase.kind, "needs-person");
  assert.equal(failing.builder(), "paused", "nor once the review is held for the person");

  const late = setUp(true);
  await late.loop.start(late.f.builder, { land: null });
  await late.loop.poll();
  assert.equal(late.f.review().phase.kind, "reviewing");
  assert.equal(late.builder(), "paused", "a builder already paused when its review starts is not woken to be held");

  const ended = fixture(t);
  ended.registry.threads.recordActivity(ended.builder, { agent: ended.now });
  await reviewing(ended);
  assert.equal(ended.review().phase.kind, "reviewing");
  assert.equal(ended.registry.threads.thread(ended.builder)!.awaitedUntil, undefined, "a hold that ended by the registry's clock is not shown");
});

/** A review whose request to the reviewer the inbox keeps putting off, so each pass tries to deliver it once. */
async function undelivered(t: import("node:test").TestContext) {
  const f = fixture(t);
  const loop = f.loop();
  f.delivery = "later";
  await loop.start(f.builder, { land: null });
  await loop.close();
  return { f, loop, before: f.delivering };
}

test("a poll while a pass runs joins it and settles after it, and a poll after it settles runs a new pass", async (t) => {
  const { f, loop, before } = await undelivered(t);
  const held = f.holdDeliveries();
  const first = loop.poll();
  await held.entered;
  const second = watch(loop.poll());
  assert.equal(await second(), false, "the joined poll waits for the pass it joined");
  held.release();
  await first;
  assert.equal(await second(), true);
  assert.equal(f.delivering, before + 1, "one pass ran for both polls");
  await loop.poll();
  assert.equal(f.delivering, before + 2);
});

test("close waits for the pass in flight", async (t) => {
  const { f, loop, before } = await undelivered(t);
  const held = f.holdDeliveries();
  void loop.poll();
  await held.entered;
  const closed = watch(loop.close());
  assert.equal(await closed(), false);
  f.delivery = "delivered";
  held.release();
  assert.equal(await closed(), true);
  assert.equal(f.delivering, before + 1);
  assert.equal(f.sent.length, 1, "the pass delivered before close resolved");
});

test("a wake steps only the reviews its thread takes part in, at once", async (t) => {
  const f = fixture(t);
  const loop = f.loop();
  await loop.start(f.builder, { land: null });
  const second = await secondBuilder(f, loop);
  // The first poll joins the pass the first start began, before the second review was saved.
  await loop.poll();
  await loop.poll();
  const first = f.review();
  const other = f.registry.reviews.review(second)!;
  f.reply(first.reviewer, verdict(first, { verdict: "changes", findings: [serious] }));
  f.reply(other.reviewer, verdict(other, { verdict: "changes", findings: [serious] }));
  const polls = f.polls;
  await loop.wake(first.reviewer);
  assert.equal(f.review().phase.kind, "fixing", "the woken reviewer's verdict moves its review on");
  assert.equal(f.registry.reviews.review(second)!.phase.kind, "reviewing", "the other review waits for its poll");
  assert.equal(f.polls, polls + 1, "only the woken review's PR is read");
  await loop.wake("th-none" as ThreadId);
  assert.equal(f.polls, polls + 1, "a thread no review holds steps nothing");
  await loop.poll();
  assert.equal(f.registry.reviews.review(second)!.phase.kind, "fixing");
});

test("a wake after close steps nothing, as from a check whose stream ends while the control plane stops", async (t) => {
  const f = fixture(t);
  const loop = await reviewing(f);
  await loop.close();
  const polls = f.polls;
  await loop.wake(f.builder);
  assert.equal(f.polls, polls);
});

test("a review's start answers once the review is recorded, and the loop starts its reviewers after", async (t) => {
  const f = fixture(t, { secondReview: { always: true }, secrets: claudeToken });
  const loop = f.loop();
  const starting = Promise.withResolvers<void>();
  f.onStart = () => starting.promise;
  const started = await Promise.race([loop.start(f.builder, { land: "nLAPTOP" }), setTimeout(60_000, "still starting" as const, { ref: false })]);
  if (started === "still starting") assert.fail("the start does not wait for a reviewer thread");
  assert.deepEqual([f.review().id, f.review().reviewer], [started.id, started.reviewer], "the answer is the recorded review");
  starting.resolve();
  await loop.poll();
  await loop.poll();
  assert.equal(f.started[0]!.id, started.reviewer, "the first reviewer starts under the ID the review was recorded with");
  assert.equal(f.review().second?.kind, "worker", "the second reviewer starts in the loop too");
  assert.deepEqual(f.started.map((s) => s.effort), ["high", "high"], "each reviewer starts at the effort its seat names, which the review does not store");
  assert.deepEqual(f.sent.map((s) => s.to), [started.reviewer], "the first reviewer gets its first request once its thread exists");
  assert.deepEqual(f.statuses(), ["active", "active"]);
});

test("a restart of a review counts the rounds the PR's earlier reviews spent, and only --rounds grants more", async (t) => {
  const f = fixture(t);
  const loop = await changesAsked(f);
  f.reply(f.builder, answers(f.review(), [{ id: "F1", action: "fixed", reason: "Added a TTL." }]));
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, head: head2 } };
  await loop.poll();
  assert.equal(roundsSpent(f.review()), 2);
  loop.cancel(f.builder, "nLAPTOP");

  const restarted = await loop.start(f.builder, { land: null });
  assert.equal(restarted.maxRounds, 3, "the restart may spend what the PR's 5 rounds left");
  assert.match(reviewSaidText(restarted), /round 3 of 5/, "the person reads the rounds the PR spent, not the restart's alone");
  assert.deepEqual([reviewView(restarted, []).round, reviewView(restarted, []).maxRounds], [3, 5]);
  loop.cancel(f.builder, "nLAPTOP");

  f.registry.reviews.saveReview({ ...f.review(), reviewerStarted: true, maxRounds: 3, rounds: [head1, head2, "3".repeat(40)].map((head) => ({ head, base: "main", verdict: null, check: null, answers: null })) });
  await assert.rejects(loop.start(f.builder, { land: null }), (err: Error) => err instanceof Refusal
    && err.message === `pull request #7 has had 5 rounds over its reviews, and Nexus gives one 5 without the person's word. Run nexus review ${f.builder} --rounds N to grant it N more`);
  const granted = await loop.start(f.builder, { rounds: 2, land: null });
  assert.equal(granted.maxRounds, 2);
  assert.match(reviewSaidText(granted), /round 6 of 7/);
});

test("a review that starts on its own spends no more than its project's round limit, and the person's start still spends what the PR's 5 left", async (t) => {
  const f = fixture(t, { autoReview: { mode: "review", enabledBy: "nLAPTOP" } });
  f.registry.projects.editProject(f.registry.threads.thread(f.builder)!.project, (p) => ({ ...p, reviewRounds: 3 }));
  await autoReviewing(f);
  assert.equal(f.review().auto, true);
  assert.equal(reviewView(f.review(), []).maxRounds, 3);
  assert.match(reviewSaidText(f.review()), /round 1 of 3/);
  const loop = f.loop();
  loop.cancel(f.builder, "nLAPTOP");
  assert.equal((await loop.start(f.builder, { land: null })).maxRounds, 4, "the cancelled review spent round 1 of the PR's 5");
});

test("the rounds of a PR's reviews count for it alone, whichever review of the builder's came between", async (t) => {
  const f = fixture(t);
  const other = testPr({ repo: "ramtinJ95/nexus", number: 8, title: "Add the queue" });
  f.others.set(8, { ...f.snapshot, pr: { ...other } });
  f.registry.prWatches.savePrWatch(f.builder, { links: [{ pr: f.pr, seen: [], failed: false }, { pr: other, seen: [], failed: false }], commentWakes: 0, pending: null, error: null });
  const loop = f.loop();
  await loop.start(f.builder, { pr: 7, land: null });
  loop.cancel(f.builder, "nLAPTOP");
  f.registry.reviews.saveReview({ ...f.review(), reviewerStarted: true, rounds: [head1, head2, "3".repeat(40), "4".repeat(40), "5".repeat(40)].map((head) => ({ head, base: "main", verdict: null, check: null, answers: null })) });
  await loop.start(f.builder, { pr: 8, land: null });
  loop.cancel(f.builder, "nLAPTOP");
  await assert.rejects(loop.start(f.builder, { pr: 7, land: null }), /pull request #7 has had 5 rounds over its reviews/);
});

test("a review of a builder's next pull request does not silently take the place of one that waits on the person for a pull request still open", async (t) => {
  const f = fixture(t);
  const other = testPr({ repo: "ramtinJ95/nexus", number: 8, title: "Add the queue" });
  f.others.set(8, { ...f.snapshot, pr: { ...other } });
  const watch = (first: "open" | "closed") => f.registry.prWatches.savePrWatch(f.builder, { links: [{ pr: { ...f.pr, state: first }, seen: [], failed: false }, { pr: other, seen: [], failed: false }], commentWakes: 0, pending: null, error: null });
  const loop = await approved(f, null);
  const first = f.review();
  assert.deepEqual(first.phase, { kind: "approved" });
  // The builder opens a second pull request while the first's approved review waits for the person's Land.
  watch("open");
  await assert.rejects(loop.start(f.builder, { pr: 8, land: null }), (err: unknown) => err instanceof Refusal && err.kind === "conflict"
    && err.message === `review ${first.id} of pull request #7 is approved and lands once you land it, and a review of #8 would take its place as ${f.builder}'s one review, so #7's approval would be given up. Land it first with nexus land ${f.builder}, or start this one with --replace to give it up`);
  assert.equal(f.review().id, first.id, "the approved review is still the builder's");
  // One held for the person after its approval can be landed or ended, and the refusal says both.
  f.registry.reviews.saveReview({ ...first, phase: personPhase("policy", "The pull request's GitHub checks are failed.") });
  await assert.rejects(loop.start(f.builder, { pr: 8, land: null }), (err: unknown) => err instanceof Refusal
    && err.message === `review ${first.id} of pull request #7 is held for you, and a review of #8 would take its place as ${f.builder}'s one review, so #7's approval would be given up. Land it first with nexus land ${f.builder}, end it with nexus review --cancel ${f.builder}, or start this one with --replace to give it up`);
  // One held with no approval, as when its rounds ran out, takes no Land, so none is offered.
  f.registry.reviews.saveReview({ ...first, rounds: first.rounds.map((round) => ({ ...round, verdict: null })), phase: personPhase("rounds", "The reviewer still requests changes after 5 rounds, the most this review allows.") });
  await assert.rejects(loop.start(f.builder, { pr: 8, land: null }), (err: unknown) => err instanceof Refusal
    && err.message === `review ${first.id} of pull request #7 is held for you, and a review of #8 would take its place as ${f.builder}'s one review, so #7's review would be given up. End it with nexus review --cancel ${f.builder}, or start this one with --replace to give it up`);
  // A first pull request that closed has nothing left to land, so its review gives way.
  watch("closed");
  const next = await loop.start(f.builder, { pr: 8, land: null });
  assert.equal(next.pr.number, 8);
});

test("a review of a builder's next pull request replaces one that waits on the person when the person says so, and the same pull request's review starts again as before", async (t) => {
  const f = fixture(t);
  const other = testPr({ repo: "ramtinJ95/nexus", number: 8, title: "Add the queue" });
  f.others.set(8, { ...f.snapshot, pr: { ...other } });
  const loop = await approved(f, null);
  const first = f.review();
  f.registry.prWatches.savePrWatch(f.builder, { links: [{ pr: f.pr, seen: [], failed: false }, { pr: other, seen: [], failed: false }], commentWakes: 0, pending: null, error: null });
  const again = await loop.start(f.builder, { pr: 7, land: null });
  assert.equal(again.pr.number, 7, "nothing of another pull request's is lost by it");
  loop.cancel(f.builder, "nLAPTOP");
  f.registry.reviews.saveReview({ ...first, startedAt: f.review().startedAt + 1 });
  assert.equal(f.review().id, first.id);
  await assert.rejects(loop.start(f.builder, { pr: 8, land: null }), /would take its place/);
  const replaced = await loop.start(f.builder, { pr: 8, land: null, replace: true });
  assert.equal(replaced.pr.number, 8);
  assert.equal(f.review().id, replaced.id);
});

test("a start that reads GitHub while another leaves a review waiting on the person does not replace it either", async (t) => {
  const f = fixture(t);
  const other = testPr({ repo: "ramtinJ95/nexus", number: 8, title: "Add the queue" });
  f.others.set(8, { ...f.snapshot, pr: { ...other } });
  const loop = await approved(f, null);
  const first = f.review();
  f.registry.reviews.saveReview({ ...first, phase: { kind: "cancelled", who: "person", by: "nLAPTOP" } });
  f.registry.prWatches.savePrWatch(f.builder, { links: [{ pr: f.pr, seen: [], failed: false }, { pr: other, seen: [], failed: false }], commentWakes: 0, pending: null, error: null });
  // The start of #8 passes the first look, since the builder's review does not wait on the person yet, and waits for GitHub.
  const polled = f.holdPolls();
  const slow = loop.start(f.builder, { pr: 8, land: null });
  await polled.entered;
  // Meanwhile another start's review of #7 comes to wait on the person.
  f.registry.reviews.saveReview(first);
  polled.release();
  await assert.rejects(slow, /review .* of pull request #7 is approved and lands once you land it, and a review of #8 would take its place/);
  assert.equal(f.review().id, first.id);
});

test("a start that reads GitHub while its builder is archived or deleted records no review, and leaves the PR to a later one", async (t) => {
  for (const status of ["archived", "deleted"] as const) {
    const f = fixture(t);
    const loop = f.loop();
    const polled = f.holdPolls();
    const slow = loop.start(f.builder, { land: null });
    await polled.entered;
    f.registry.threads.setThreadStatus(f.builder, status);
    polled.release();
    await assert.rejects(slow, new RegExp(`thread ${f.builder} is ${status}`));
    assert.equal(f.registry.reviews.review(f.builder), null);
    assert.equal(f.registry.reviews.prReviewed(f.pr.repo, f.pr.number), false);
  }
});

test("an automatic start that reads GitHub while its project stops reviewing on its own, or is removed, records no review", async (t) => {
  const edits = [(p: Project) => ({ ...p, autoReview: null }), (p: Project) => ({ ...p, removed: { at: 1, by: "nLAPTOP" } })];
  for (const edit of edits) {
    const f = fixture(t, { autoReview: { mode: "review", enabledBy: "nLAPTOP" } });
    const loop = f.loop();
    const polled = f.holdPolls();
    const slow = loop.auto(f.registry.threads.thread(f.builder)!, f.pr);
    await polled.entered;
    f.registry.projects.editProject(f.registry.threads.thread(f.builder)!.project, edit);
    polled.release();
    await slow;
    assert.equal(f.registry.reviews.review(f.builder), null);
    assert.equal(f.registry.reviews.prReviewed(f.pr.repo, f.pr.number), false);
  }
});

test("an automatic start that reads GitHub while its project's round limit changes records no review, and the owed review then starts with the new limit", async (t) => {
  const f = fixture(t, { autoReview: { mode: "review", enabledBy: "nLAPTOP" } });
  const loop = f.loop();
  const polled = f.holdPolls();
  const slow = loop.auto(f.registry.threads.thread(f.builder)!, f.pr);
  await polled.entered;
  f.registry.projects.editProject(f.registry.threads.thread(f.builder)!.project, (p) => ({ ...p, reviewRounds: 1 }));
  polled.release();
  await slow;
  assert.equal(f.registry.reviews.review(f.builder), null);
  await loop.poll();
  assert.equal(f.review().auto, true);
  assert.equal(f.review().maxRounds, 1);
  await loop.poll();
  f.reply(f.review().reviewer, verdict(f.review(), { verdict: "changes", findings: [serious] }));
  await loop.poll();
  const { phase } = f.review();
  assert.equal(phase.kind === "needs-person" && phase.cause, "rounds", "changes asked in its one round wait for the person");
});

test("a PR runs one review at a time, whichever of its builders starts it, so its rounds stay within one budget", async (t) => {
  const f = fixture(t);
  const other = f.add("th-other", true);
  f.registry.prWatches.savePrWatch(other, { links: [{ pr: f.pr, seen: [], failed: false }], commentWakes: 0, pending: null, error: null });
  const loop = f.loop();
  const polled = f.holdPolls();
  const first = loop.start(f.builder, { land: null });
  await polled.entered;
  const raced = loop.start(other, { land: null });
  polled.release();
  const [a, b] = await Promise.allSettled([first, raced]);
  assert.equal(a.status, "fulfilled");
  assert.equal(b.status, "rejected", "a start that raced the first is refused once it would record a second review");
  assert.match((b as PromiseRejectedResult).reason.message, new RegExp(`pull request #7 is under review ${f.review().id} of ${f.builder}`));
  await assert.rejects(loop.start(other, { land: null }), /pull request #7 is under review/);
  f.registry.reviews.saveReview({ ...f.review(), phase: { kind: "approved" } });
  await assert.rejects(loop.start(other, { land: null }), (err: Error) => err.message === `pull request #7 is under review ${f.review().id} of ${f.builder}, which is approved. Land it with nexus land ${f.builder}, or start the review again from ${f.builder}`);
  f.registry.reviews.saveReview({ ...f.review(), phase: { kind: "deploying", commit: "m".repeat(40), previous: null, requested: false, deadline: 0 } });
  await assert.rejects(loop.start(other, { land: null }), /which is deploying, and a merge or deploy that has begun is seen through/);
  f.registry.reviews.saveReview({ ...f.review(), phase: { kind: "reviewing" } });
  loop.cancel(f.builder, "nLAPTOP");
  assert.equal((await loop.start(other, { land: null })).builder, other, "once that review ended, another builder's starts");
});

test("a reviewer whose start keeps failing is tried each pass for 30 minutes, then the review waits on the person", async (t) => {
  const f = fixture(t);
  f.failStart = () => "the harness is unreachable";
  const loop = await reviewing(f);
  f.tick(29 * 60_000);
  await loop.poll();
  assert.equal(f.review().phase.kind, "reviewing", "a failure inside 30 minutes is tried again");
  assert.equal(f.review().reviewerStarted, false);
  f.tick(2 * 60_000);
  await loop.poll();
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [`The reviewer thread ${f.review().reviewer} did not start within 30 minutes: the harness is unreachable.`] });
});

test("a reviewer no node has room for waits for room, and starts once a node has it, never on its builder's full node", async (t) => {
  const f = fixture(t);
  f.noRoomStart = () => "no node has room for this pylon: rj-firebat has 30 of 31.2 GiB of memory committed, and the pylon needs 4";
  const loop = await reviewing(f);
  f.tick(29 * 60_000);
  await loop.poll();
  assert.equal(f.review().phase.kind, "reviewing", "a start refused for room waits for it");
  assert.deepEqual([f.review().reviewerStarted, f.started.length], [false, 0]);
  f.noRoomStart = () => null;
  await loop.poll();
  assert.deepEqual([f.review().reviewerStarted, f.started.length], [true, 1]);
});

test("a reviewer no node has room for in 30 minutes waits on the person, with the node's memory as the reason", async (t) => {
  const f = fixture(t);
  f.noRoomStart = () => "no node has room for this pylon: rj-firebat has 30 of 31.2 GiB of memory committed, and the pylon needs 4";
  const loop = await reviewing(f);
  f.tick(31 * 60_000);
  await loop.poll();
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [`The reviewer thread ${f.review().reviewer} did not start within 30 minutes: no node has room for this pylon: rj-firebat has 30 of 31.2 GiB of memory committed, and the pylon needs 4.`] });
});

test("a reviewer thread that a start made before a crash is not started again", async (t) => {
  const f = fixture(t);
  const loop = f.loop();
  const r = await loop.start(f.builder, { land: null });
  await loop.poll();
  f.registry.reviews.saveReview({ ...r, reviewerStarted: false });
  f.started.length = 0;
  f.sent.length = 0;
  await loop.poll();
  await loop.poll();
  assert.deepEqual(f.started, [], "the thread under the recorded ID is the reviewer");
  assert.equal(f.review().reviewerStarted, true);
  assert.deepEqual(f.sent.map((s) => s.to), [r.reviewer], "the reviewer gets its first request");
});

test("a review whose reviewer never started spent no round of its PR's", async (t) => {
  const f = fixture(t);
  f.refuseStart = () => "no node has room for this pylon";
  const loop = await reviewing(f);
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [`The reviewer thread ${f.review().reviewer} did not start: no node has room for this pylon.`] });
  f.refuseStart = () => null;
  assert.equal((await loop.start(f.builder, { land: null })).maxRounds, 5);
});

test("a check that fails after an approval with P3 notes asks the builder to answer only the check, under a new token", async (t) => {
  const f = fixture(t);
  f.check = { kind: "done", passed: false, output: "src/cache.ts(1,1): error TS2322" };
  const loop = await reviewing(f);
  f.reply(f.review().reviewer, verdict(f.review(), { findings: [{ id: "M1", priority: "P3", summary: "Name the constant" }] }));
  await loop.poll();
  assert.equal(f.review().phase.kind, "fixing");
  const toBuilder = f.sent.filter((s) => s.to === f.builder).map((s) => s.message.text);
  assert.equal(toBuilder.length, 2, "the approval's notes, then the check's failure");
  const ids = f.sent.map((s) => s.message.id);
  assert.equal(new Set(ids).size, ids.length, "every message has its own request ID");
  assert.match(toBuilder[1]!, /CHECK \(P0\) \.nexus\/check: \.nexus\/check failed at 1{40}\n {4}src\/cache\.ts\(1,1\): error TS2322/);
  assert.doesNotMatch(toBuilder[1]!, /M1/, "the notes came with the approval already");
  assert.ok(toBuilder[1]!.includes(f.review().expect));
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, head: head2 } };
  f.reply(f.builder, answers(f.review(), [{ id: "CHECK", action: "fixed", reason: "Fixed the type." }]));
  await loop.poll();
  assert.equal(f.review().phase.kind, "reviewing", "the check is the only finding to answer");
  assert.equal(f.review().rounds.at(-1)!.head, head2);
});

test("a description-only fixed answer starts a fresh review at the same head with the new description", async (t) => {
  const f = fixture(t);
  const loop = await reviewing(f);
  f.reply(f.review().reviewer, verdict(f.review(), { findings: [{ id: "F1", priority: "P2", summary: "Description lacks screenshots" }] }));
  await loop.poll();
  const body = `${f.snapshot.detail.body}\n\nScreenshots: https://example.com/new-capture.png`;
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, body } };
  f.reply(f.builder, answers(f.review(), [{ id: "F1", action: "fixed", reason: "Added the CI screenshots to the description. No code change." }]));
  await loop.poll();
  assert.equal(f.review().phase.kind, "fixing", "a push the turn made may still be on its way");
  f.tick(60_000);
  await loop.poll();
  assert.equal(f.review().phase.kind, "reviewing", "no ten-minute wait for a commit the fix does not need");
  assert.deepEqual(f.review().rounds.map((r) => r.head), [head1, head1]);
  assert.ok(f.sent.at(-1)!.message.text.includes(body), "the reviewer must see GitHub's current description, not its old copy");
  assert.match(f.sent.at(-1)!.message.text, /F1: fixed/);
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.equal(f.review().phase.kind, "approved");
});

test("a description edited beside a push that GitHub shows late gets its round at the pushed head", async (t) => {
  const f = fixture(t);
  const loop = await reviewing(f);
  f.reply(f.review().reviewer, verdict(f.review(), { findings: [serious] }));
  await loop.poll();
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, body: "Adds a TTL. F1 fixed." } };
  f.reply(f.builder, answers(f.review(), [{ id: "F1", action: "fixed", reason: "Added a TTL." }]));
  await loop.poll();
  f.tick(30_000);
  await loop.poll();
  assert.equal(f.review().phase.kind, "fixing", "the edited description alone does not start a round at the old head");
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, head: head2 } };
  await loop.poll();
  assert.equal(f.review().phase.kind, "reviewing");
  assert.deepEqual(f.review().rounds.map((r) => r.head), [head1, head2]);
});

test("a round recorded before description digests keeps the push grace when the description changes", async (t) => {
  const f = fixture(t);
  const loop = await reviewing(f);
  f.reply(f.review().reviewer, verdict(f.review(), { findings: [serious] }));
  await loop.poll();
  const { describedFrom: _, ...legacy } = f.review().rounds[0]!;
  saveOlder(f, { ...f.review(), rounds: [legacy] });
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, body: "Edited." } };
  f.reply(f.builder, answers(f.review(), [{ id: "F1", action: "fixed", reason: "Edited the description." }]));
  await loop.poll();
  f.tick(5 * 60_000);
  await loop.poll();
  assert.equal(f.review().phase.kind, "fixing");
  assert.equal(f.review().rounds.length, 1);
  f.tick(5 * 60_000);
  await loop.poll();
  assert.match(f.sent.at(-1)!.message.text, /head is still 1{40}\. Push the fixes\./);
});

test("a description-only fix still waits for the builder's answering turn to end", async (t) => {
  const f = fixture(t);
  const loop = await reviewing(f);
  f.reply(f.review().reviewer, verdict(f.review(), { findings: [{ id: "F1", priority: "P2", summary: "Description lacks screenshots" }] }));
  await loop.poll();
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, body: "Screenshots added." } };
  const text = answers(f.review(), [{ id: "F1", action: "fixed", reason: "Description updated." }]);
  f.replies.set(f.builder, [text]);
  f.tick(1_000);
  workerRead(f, [{ kind: "reply", at: f.now, text }], ["session.turn-started"]);
  await loop.poll();
  assert.equal(f.review().phase.kind, "fixing");
  assert.equal(f.review().rounds.length, 1);
});

test("a changed description cannot replace the new commit a failed check requires", async (t) => {
  const f = fixture(t);
  f.check = { kind: "done", passed: false, output: "1 test failed" };
  const loop = await approved(f, null);
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, body: "Changed only the description." } };
  f.reply(f.builder, answers(f.review(), [{ id: "CHECK", action: "fixed", reason: "Added evidence." }]));
  await loop.poll();
  assert.equal(f.review().phase.kind, "fixing");
  f.tick(10 * 60_000);
  await loop.poll();
  assert.equal(f.review().phase.kind, "needs-person");
  assert.equal(f.review().rounds.length, 1);
  assert.deepEqual(f.merges, []);
});

test("commits pushed with answers that fixed nothing still get another round", async (t) => {
  const f = fixture(t);
  f.check = { kind: "done", passed: false, output: "flaky" };
  const loop = await approved(f, null);
  assert.equal(f.review().phase.kind, "fixing");
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, head: head2 } };
  f.reply(f.builder, answers(f.review(), [{ id: "CHECK", action: "rejected", reason: "The check is flaky." }]));
  await loop.poll();
  assert.equal(f.review().phase.kind, "reviewing");
  assert.equal(f.review().rounds.at(-1)!.head, head2);
});

test("a check the pylon cannot run goes to the person with its output, and costs the builder nothing", async (t) => {
  const f = fixture(t);
  f.check = { kind: "unrunnable", output: "The repository has no executable .nexus/check at 1." };
  await approved(f, null);
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [
    `.nexus/check could not run at ${head1}.`,
    "The check's output:\nThe repository has no executable .nexus/check at 1.",
  ] });
  assert.equal(f.sent.length, 1, "neither agent hears of it");
  assert.equal(f.review().rounds.length, 1);
  assert.deepEqual(f.discarded, f.checkThreads);
});

test("a check or live check that cannot check out a commit force-pushed away starts a round on the PR's new head", async (t) => {
  const gone = `The check pylon did not boot: pylon-th-check could not check out its commit on its template's disk: Setup exited 128\nfatal: reference is not a tree: ${head1}`;
  const forcePushed = (f: ReturnType<typeof fixture>) => { f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, head: head2 } }; };

  const f = fixture(t);
  f.check = { kind: "running" };
  await approved(f, null);
  assert.equal(f.review().phase.kind, "checking");
  forcePushed(f);
  f.check = { kind: "unrunnable", output: gone };
  await f.loop().poll();
  assert.equal(f.review().phase.kind, "reviewing", "the check's commit is gone, so no person is asked");
  assert.deepEqual(f.review().rounds.map((r) => r.head), [head1, head2]);
  assert.deepEqual(f.discarded, f.checkThreads);

  const g = fixture(t);
  g.check = { kind: "unrunnable", output: gone };
  const loop = await reviewing(g);
  forcePushed(g);
  g.reply(g.review().reviewer, verdict(g.review(), {}));
  await loop.poll();
  assert.equal(g.review().phase.kind, "reviewing", "the check beside the reviewer could not run at a head the PR left");
  assert.deepEqual(g.review().rounds.map((r) => r.head), [head1, head2]);

  const h = fixture(t);
  h.verifies = true;
  h.live = { kind: "running" };
  await approved(h, null);
  assert.equal(h.review().phase.kind, "verifying");
  forcePushed(h);
  h.live = { kind: "unrunnable", output: gone.replace("check pylon", "verify pylon") };
  await h.loop().poll();
  assert.equal(h.review().phase.kind, "reviewing", "the live check's commit is gone, so no person is asked");
  assert.deepEqual(h.review().rounds.map((r) => r.head), [head1, head2]);
  assert.equal(h.archived.length, 1, "the verify pylon is archived");
});

test("a failed check the builder answers without a push goes to the person at once, not back to the reviewer", async (t) => {
  const f = fixture(t);
  f.check = { kind: "done", passed: false, output: "npm error code SELF_SIGNED_CERT_IN_CHAIN" };
  await approved(f, null);
  assert.equal(f.review().phase.kind, "fixing");
  f.reply(f.builder, answers(f.review(), [{ id: "CHECK", action: "rejected", reason: "npm cannot reach the registry from the check pylon." }]));
  await f.loop().poll();
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [
    `.nexus/check failed at ${head1}, and the builder pushed nothing for it: npm cannot reach the registry from the check pylon.`,
    "The check's output:\nnpm error code SELF_SIGNED_CERT_IN_CHAIN",
  ] });
  assert.equal(f.sent.length, 2, "the reviewer is not asked to approve the same head again");
  assert.equal(f.checkThreads.length, 1);
});

test("a failed check answered as fixed with no push goes to the person once the push grace ends", async (t) => {
  const f = fixture(t);
  f.check = { kind: "done", passed: false, output: "1 test failed" };
  const loop = await approved(f, null);
  f.reply(f.builder, answers(f.review(), [{ id: "CHECK", action: "fixed", reason: "Fixed the test." }]));
  await loop.poll();
  assert.equal(f.review().phase.kind, "fixing", "a push may land a little after the turn");
  f.tick(10 * 60_000);
  await loop.poll();
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [`.nexus/check failed at ${head1}, and the builder pushed nothing for it: Fixed the test.`, "The check's output:\n1 test failed"] });
  assert.equal(f.sent.length, 2, "no reminder, and no round for the reviewer");
});

test("a check that fails again at a head where it failed before goes to the person", async (t) => {
  const f = fixture(t);
  f.check = { kind: "done", passed: false, output: "1 test failed" };
  const loop = await approved(f, null);
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, head: head2 } };
  f.reply(f.builder, answers(f.review(), [{ id: "CHECK", action: "fixed", reason: "Fixed the test." }]));
  await loop.poll();
  f.reply(f.review().reviewer, verdict(f.review(), { verdict: "changes", findings: [serious] }));
  await loop.poll();
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, head: head1 } };
  f.reply(f.builder, answers(f.review(), [{ id: "F1", action: "fixed", reason: "Reverted to the first head." }]));
  await loop.poll();
  assert.equal(f.review().rounds.at(-1)!.head, head1);
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [`.nexus/check failed again at ${head1}, where it failed before.`, "The check's output:\n1 test failed"] });
});

test("a reviewer a later review replaced is still a reviewer, and an archived builder cannot land", async (t) => {
  const f = fixture(t);
  const loop = await reviewing(f, { land: null, rounds: 1 });
  const first = f.review().reviewer;
  f.reply(first, verdict(f.review(), { verdict: "changes", findings: [serious] }));
  await loop.poll();
  await loop.start(f.builder, { land: null });
  assert.notEqual(f.review().reviewer, first);
  assert.equal(f.registry.reviews.isReviewer(first), true);
  archive(f.registry, f.builder);
  assert.throws(() => loop.land(f.builder, "nLAPTOP"), /archived/);
});

test("each check runs in its own check thread, thrown away after its verdict, and a check thread no review holds is thrown away", async (t) => {
  const f = fixture(t);
  await approved(f, null);
  assert.deepEqual(f.review().phase, { kind: "approved" });
  assert.equal(f.checkThreads.length, 1);
  assert.deepEqual(f.discarded, f.checkThreads, "the check thread goes once it gave its verdict");
  assert.notEqual(f.checkThreads[0], f.review().reviewer, "the check never runs in the reviewer's pylon");
  const orphan = f.add("th-check-orphan", false, checkCaller);
  await f.loop().poll();
  assert.ok(f.discarded.includes(orphan));
});

test("a head with a .nexus/verify lands once its live check passes in a verify pylon, which stands in for the statement of what was not checked live", async (t) => {
  const f = fixture(t);
  f.verifies = true;
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, body: "Adds a cache." } };
  const loop = await reviewing(f, { land: "nLAPTOP" });
  f.reply(f.review().reviewer, verdict(f.review(), { notCheckedLive: null }));
  await loop.poll();
  assert.deepEqual(f.merges, [head1]);
  assert.deepEqual(f.review().rounds.at(-1)!.live, { kind: "ran", thread: f.liveThreads[0], passed: true, output: "fleet ok" });
  assert.equal(f.liveThreads.length, 1);
  assert.deepEqual(f.archived, f.liveThreads, "the verify pylon is archived once it gave its verdict");
  assert.deepEqual(f.registry.threads.events("0", { kinds: ["review.changed"] }).map((e) => (e.payload.phase as { kind: string }).kind).slice(0, 4), ["reviewing", "checking", "verifying", "merging"]);

  const g = fixture(t, { path: ":memory:" });
  g.snapshot = { ...g.snapshot, detail: { ...g.snapshot.detail, body: "Adds a cache." } };
  const gLoop = await reviewing(g, { land: "nLAPTOP" });
  g.reply(g.review().reviewer, verdict(g.review(), { notCheckedLive: null }));
  await gLoop.poll();
  assert.deepEqual(g.merges, [], "a head without .nexus/verify still needs the statement");
  assert.deepEqual(g.liveThreads, []);
  assert.deepEqual(g.review().rounds.at(-1)!.live, { kind: "absent" });
  assert.equal(g.review().phase.kind, "fixing", "which its builder is asked for first");
  g.reply(g.builder, declined(g.review()));
  await gLoop.poll();
  assert.deepEqual(shown(g.review().phase), { kind: "needs-person", reasons: [undeclared] });
});

test("a landing stored before live checks, whose head has a .nexus/verify, is held until a landing runs its live check", async (t) => {
  const f = fixture(t);
  const loop = await approved(f, null);
  const { live: _, ...unverified } = f.review().rounds[0]!;
  f.registry.reviews.saveReview({ ...f.review(), land: { requestedBy: "nLAPTOP" }, rounds: [unverified], phase: { kind: "merging", authorized: null } });
  f.verifies = true;
  await loop.poll();
  assert.deepEqual(f.merges, []);
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [`The live check has not run at ${head1}.`] });
  loop.land(f.builder, "nLAPTOP");
  await loop.poll();
  assert.equal(f.liveThreads.length, 1, "landing again ran the live check");
  assert.deepEqual(f.merges, [head1]);
});

test("a verify pylon the person unarchives stays open, after its verdict, after its review is replaced, or after it timed out", async (t) => {
  const unarchive = (f: ReturnType<typeof fixture>, id: ThreadId) => { f.registry.threads.setThreadStatus(id, "active"); f.registry.threads.recordActivity(id, { human: 2 }); };
  const f = fixture(t);
  f.verifies = true;
  const loop = await approved(f, null);
  assert.deepEqual(f.archived, f.liveThreads);
  unarchive(f, f.liveThreads[0]!);
  await loop.poll();
  f.registry.reviews.saveReview({ ...f.review(), id: "rv-next", rounds: [{ head: head2, verdict: null, check: null, answers: null }], phase: { kind: "approved" } });
  await loop.poll();
  assert.equal(f.registry.threads.thread(f.liveThreads[0]!)!.status, "active", "the review that recorded it is gone");
  assert.equal(f.archived.length, 1);

  const g = fixture(t, { path: ":memory:" });
  g.verifies = true;
  g.live = { kind: "running" };
  const gLoop = await approved(g, null);
  g.tick(61 * 60_000);
  await gLoop.poll();
  assert.equal(g.review().phase.kind, "needs-person");
  assert.deepEqual(g.archived, g.liveThreads, "the timed-out verify pylon was archived as its review ended");
  unarchive(g, g.liveThreads[0]!);
  await gLoop.poll();
  assert.equal(g.registry.threads.thread(g.liveThreads[0]!)!.status, "active");
});

test("a live check that fails holds the landing like a failed check: the builder answers it as a P0, and a failure it does not push for goes to the person", async (t) => {
  const f = fixture(t);
  f.verifies = true;
  f.live = { kind: "done", passed: false, output: "verify-nexus: the thread never reported running" };
  const loop = await approved(f, "nLAPTOP");
  assert.deepEqual(f.merges, []);
  assert.equal(f.review().phase.kind, "fixing");
  const toBuilder = f.sent.filter((s) => s.to === f.builder).map((s) => s.message.text).at(-1)!;
  assert.match(toBuilder, /the live check failed after the reviewer approved and the repository's checks passed/);
  assert.match(toBuilder, /LIVE \(P0\) \.nexus\/verify: The live check failed at 1{40}\n {4}verify-nexus: the thread never reported running/);
  assert.throws(() => loop.land(f.builder, "nLAPTOP"), { kind: "conflict" });
  f.reply(f.builder, answers(f.review(), [{ id: "LIVE", action: "rejected", reason: "The stack is flaky." }]));
  await loop.poll();
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [
    `The live check failed at ${head1}, and the builder pushed nothing for it: The stack is flaky.`,
    "The live check's output:\nverify-nexus: the thread never reported running",
  ] });
  assert.throws(() => loop.land(f.builder, "nLAPTOP"), { kind: "conflict", message: /not approved with its checks passing/ });
  assert.deepEqual(f.archived, f.liveThreads);

  const g = fixture(t, { path: ":memory:" });
  g.verifies = true;
  g.live = { kind: "done", passed: false, output: "boom" };
  const gLoop = await approved(g, "nLAPTOP");
  g.snapshot = { ...g.snapshot, detail: { ...g.snapshot.detail, head: head2 } };
  g.reply(g.builder, answers(g.review(), [{ id: "LIVE", action: "fixed", reason: "Fixed the boot." }]));
  await gLoop.poll();
  assert.equal(g.review().phase.kind, "reviewing", "a pushed fix gets a new round");
  g.live = { kind: "done", passed: true, output: "fleet ok" };
  g.reply(g.review().reviewer, verdict(g.review(), {}));
  await gLoop.poll();
  assert.deepEqual(g.merges, [head2]);
  assert.equal(g.liveThreads.length, 2, "each head gets a fresh verify pylon");
});

test("a verify pylon no node can take yet is tried again, and the person hears why once the live check's hour is up", async (t) => {
  const f = fixture(t);
  f.verifies = true;
  f.refuse = "no node can run this pylon: rj-firebat is offline";
  const loop = await approved(f, "nLAPTOP");
  const { startedAt: _, ...waiting } = f.review().phase as Extract<Review["phase"], { kind: "verifying" }>;
  assert.deepEqual(waiting, { kind: "verifying", thread: null, refused: "no node can run this pylon: rj-firebat is offline" });
  f.tick(30 * 60_000);
  f.refuse = null;
  await loop.poll();
  assert.equal(f.liveThreads.length, 1, "a node that came back takes it");
  assert.deepEqual(f.merges, [head1]);

  const g = fixture(t, { path: ":memory:" });
  g.verifies = true;
  g.refuse = "no node can run this pylon: infra-testbench cannot give a pylon KVM of its own: its probe does not report nested virtualization";
  const gLoop = await approved(g, "nLAPTOP");
  g.tick(61 * 60_000);
  await gLoop.poll();
  assert.deepEqual(shown(g.review().phase), { kind: "needs-person", reasons: [
    `The live check gave no verdict within 60 minutes at ${head1}.`,
    "No node could take its verify pylon: no node can run this pylon: infra-testbench cannot give a pylon KVM of its own: its probe does not report nested virtualization",
  ] });
});

test("a verify pylon no node has room for waits past the live check's hour, starts once room frees, and its hour counts from that start", async (t) => {
  const f = fixture(t);
  f.verifies = true;
  f.liveRoom = false;
  f.live = { kind: "running" };
  const loop = await approved(f, "nLAPTOP");
  f.tick(90 * 60_000);
  await loop.poll();
  assert.equal(f.review().phase.kind, "verifying", "a wait for room is no stop for the person");
  const { startedAt: _, ...waiting } = f.review().phase as Extract<Review["phase"], { kind: "verifying" }>;
  assert.deepEqual(waiting, { kind: "verifying", thread: null, refused: "no node can run this pylon: node is overcommitted", room: true });
  assert.deepEqual(f.liveThreads, []);
  f.liveRoom = true;
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "verifying", startedAt: f.now, thread: f.liveThreads[0] }, "room that frees starts the live check");
  f.tick(59 * 60_000);
  await loop.poll();
  assert.equal(f.review().phase.kind, "verifying", "the live check's hour counts from its pylon's start");
  f.live = { kind: "done", passed: true, output: "fleet ok" };
  await loop.poll();
  assert.deepEqual(f.merges, [head1]);
});

/**
 * Another builder in `f`'s project with PR `number` at `head2`, whose review the person starts with `land`, or the
 * project's setting starts on its own.
 */
async function otherBuilder(f: ReturnType<typeof fixture>, loop: ReturnType<ReturnType<typeof fixture>["loop"]>, id: string, number: number, start: "person" | "auto") {
  const builder = f.add(id, true);
  const pr = { ...f.pr, number, url: `https://github.com/ramtinJ95/nexus/pull/${number}` };
  f.registry.prWatches.savePrWatch(builder, { links: [{ pr, seen: [], failed: false }], commentWakes: 0, pending: null, error: null });
  f.others.set(number, { ...f.snapshot, pr: { ...pr }, detail: { ...f.snapshot.detail, head: head2, branch: id } });
  if (start === "person") await loop.start(builder, { land: "nLAPTOP" });
  else await loop.auto(f.registry.threads.thread(builder)!, pr);
  return builder;
}

const reviewOf = (f: ReturnType<typeof fixture>, builder: ThreadId) => f.registry.reviews.review(builder)!;

const behindVerify = (builder: string, pr: number) => `waits for ${builder}: PR #${pr}'s verify pylon waits for a node to have room, which goes to it first`;

test("a verify pylon that waits for room gets the room that frees before another review's reviewer or check that asked later, which start once it has it", async (t) => {
  const f = fixture(t, { autoReview: { mode: "review", enabledBy: "nLAPTOP" } });
  f.verifies = true;
  f.live = { kind: "running" };
  f.liveRoom = false;
  const loop = await approved(f, "nLAPTOP");
  f.check = { kind: "running" };
  const checked = await otherBuilder(f, loop, "th-builder-2", 8, "person");
  await loop.poll();
  assert.equal(reviewOf(f, checked).phase.kind, "reviewing");
  // From here the node frees memory 4 GiB at a time, half a verify pylon.
  f.liveRoom = true;
  f.freeGiB = 4;
  f.placed.length = 0;
  f.forgetChecks();
  const auto = await otherBuilder(f, loop, "th-builder-3", 9, "auto");
  await loop.poll();
  assert.equal(f.review().phase.kind, "verifying");
  assert.deepEqual(f.placed, [], "neither the check that starts again nor the reviewer of a later review takes the room");
  assert.match(reviewSaidText(reviewOf(f, checked)), new RegExp(`its check ${behindVerify(f.builder, 7)}`));
  assert.match(reviewSaidText(reviewOf(f, auto)), new RegExp(`its reviewer ${behindVerify(f.builder, 7)}`));
  f.free(4);
  await loop.poll();
  assert.equal(f.placed[0], `verify pylon of ${f.builder}`, "the verify pylon fits once the second piece of room frees");
  f.free(4);
  await loop.poll();
  await loop.poll();
  assert.deepEqual(f.placed, [`verify pylon of ${f.builder}`, `check of ${checked}`, `reviewer of ${auto}`], "the held reviews start once the gate has its pylon");
  assert.equal(reviewOf(f, auto).reviewerStarted, true);
  assert.doesNotMatch(reviewSaidText(reviewOf(f, checked)) + reviewSaidText(reviewOf(f, auto)), /waits for th-builder:/);
});

test("verify pylons that wait for room start in the order they began to wait, and a held one keeps its place and has no deadline", async (t) => {
  const f = fixture(t);
  f.verifies = true;
  f.live = { kind: "running" };
  f.liveRoom = false;
  const loop = f.loop();
  await loop.start(f.builder, { land: "nLAPTOP" });
  const earlier = await otherBuilder(f, loop, "th-builder-2", 8, "person");
  await loop.poll();
  await loop.poll();
  f.reply(reviewOf(f, earlier).reviewer, verdict(reviewOf(f, earlier), {}));
  await loop.poll();
  assert.equal(reviewOf(f, earlier).phase.kind, "verifying");
  f.tick(60_000);
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.equal(f.review().phase.kind, "verifying", "the later wait, whose review the loop steps first");
  f.liveRoom = true;
  f.freeGiB = 8;
  f.placed.length = 0;
  await loop.poll();
  assert.deepEqual(f.placed, [`verify pylon of ${earlier}`], "the room goes to the wait that began first");
  assert.match(reviewSaidText(f.review()), new RegExp(`its live check ${behindVerify(earlier, 8)}`));
  f.tick(90 * 60_000);
  await loop.poll();
  assert.equal(f.review().phase.kind, "verifying", "a held live check is no stop for the person");
  f.free(8);
  await loop.poll();
  assert.deepEqual(f.placed, [`verify pylon of ${earlier}`, `verify pylon of ${f.builder}`]);
});

test("a check held behind another review's wait has no deadline, and starts once that wait ends", async (t) => {
  const f = fixture(t);
  f.verifies = true;
  f.live = { kind: "running" };
  f.liveRoom = false;
  const loop = f.loop();
  const earlier = await otherBuilder(f, loop, "th-builder-2", 8, "person");
  await loop.poll();
  f.reply(reviewOf(f, earlier).reviewer, verdict(reviewOf(f, earlier), {}));
  await loop.poll();
  assert.equal(reviewOf(f, earlier).phase.kind, "verifying");
  f.tick(1_000);
  await loop.start(f.builder, { land: "nLAPTOP" });
  await loop.poll();
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.equal(f.review().phase.kind, "checking");
  f.tick(2 * 60 * 60_000);
  await loop.poll();
  assert.equal(f.review().phase.kind, "checking", "a held check is no stop for the person");
  assert.match(reviewSaidText(f.review()), new RegExp(`its check ${behindVerify(earlier, 8)}`));
  f.liveRoom = true;
  f.placed.length = 0;
  await loop.poll();
  await loop.poll();
  assert.deepEqual(f.placed.slice(0, 2), [`verify pylon of ${earlier}`, `check of ${f.builder}`]);
  assert.notEqual(f.review().phase.kind, "needs-person");
});

test("a gate's wait holds neither its own review's steps, nor the person's review, and a refusal room cannot end holds nothing", async (t) => {
  const f = fixture(t, { secondReview: { always: true }, secrets: claudeToken, autoReview: { mode: "review", enabledBy: "nLAPTOP" } });
  f.failStart = (request) => request.model === "claude-opus-5-5" ? "the harness is unreachable" : null;
  f.checkRoom = false;
  const loop = await reviewing(f);
  assert.equal(checkBeside(f.review()), ", .nexus/check waits to start: no node has room for this pylon: node is overcommitted");
  assert.equal(f.review().second?.kind, "starting");
  f.failStart = () => null;
  f.tick(61_000);
  await loop.poll();
  assert.equal(f.review().second?.kind, "worker", "the review's own wait does not hold its second reviewer");

  const person = await otherBuilder(f, loop, "th-builder-2", 8, "person");
  await loop.poll();
  assert.equal(reviewOf(f, person).reviewerStarted, true, "a review the person started does not wait for its reviewer");
  assert.equal(reviewOf(f, person).second?.kind, "starting", "its second reviewer, which the loop starts, waits");
  assert.match(reviewSaidText(reviewOf(f, person)), /its second reviewer waits for th-builder: PR #7's check thread waits for a node to have room, which goes to it first/);

  f.checkRoom = true;
  f.checkRefused = "no node can run this pylon: node is offline";
  f.forgetChecks();
  const auto = await otherBuilder(f, loop, "th-builder-3", 9, "auto");
  await loop.poll();
  await loop.poll();
  assert.equal(reviewOf(f, auto).reviewerStarted, true, "a check refused for what room cannot end is no wait, so nothing waits behind it");
  assert.equal(reviewOf(f, person).second?.kind, "worker");
});

test("a verify pylon that waits for room keeps its place when a start fails other than by a refusal", async (t) => {
  const f = fixture(t);
  f.verifies = true;
  f.live = { kind: "running" };
  f.liveRoom = false;
  const loop = f.loop();
  await loop.start(f.builder, { land: "nLAPTOP" });
  const earlier = await otherBuilder(f, loop, "th-builder-2", 8, "person");
  await loop.poll();
  await loop.poll();
  f.reply(reviewOf(f, earlier).reviewer, verdict(reviewOf(f, earlier), {}));
  await loop.poll();
  f.tick(60_000);
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.equal(f.review().phase.kind, "verifying");
  f.liveRoom = true;
  f.freeGiB = 8;
  f.liveStartFails = 1;
  f.placed.length = 0;
  await loop.poll();
  assert.deepEqual(f.placed, [], "the start failed");
  assert.equal((reviewOf(f, earlier).phase as { room?: true }).room, true, "the wait keeps its room flag");
  await loop.poll();
  assert.deepEqual(f.placed, [`verify pylon of ${earlier}`], "and its place ahead of the later wait");

  const held = f.review().phase as Extract<Review["phase"], { kind: "verifying" }>;
  assert.ok(held.behind !== undefined, "the later wait was held behind the earlier one");
  f.registry.reviews.saveReview({ ...f.review(), phase: { ...held, refused: "no node can run this pylon: node is overcommitted", room: true } });
  f.freeGiB = 8;
  f.liveStartFails = 1;
  await loop.poll();
  const after = f.review().phase as Extract<Review["phase"], { kind: "verifying" }>;
  assert.deepEqual([after.room, after.startedAt], [true, held.startedAt], "a wait for room that was also held keeps its place when its start fails");
  await loop.poll();
  assert.deepEqual(f.placed, [`verify pylon of ${earlier}`, `verify pylon of ${f.builder}`]);
});

test("a live check held before it tried keeps its place, so a later one the loop steps first does not pass it", async (t) => {
  const f = fixture(t);
  f.verifies = true;
  f.live = { kind: "running" };
  f.liveRoom = false;
  const loop = f.loop();
  await loop.start(f.builder, { land: "nLAPTOP" });
  const later = await otherBuilder(f, loop, "th-builder-2", 8, "person");
  const earlier = await otherBuilder(f, loop, "th-builder-3", 9, "person");
  await loop.poll();
  await loop.poll();
  for (const builder of [f.builder, earlier, later]) {
    f.reply(reviewOf(f, builder).reviewer, verdict(reviewOf(f, builder), {}));
    await loop.poll();
    assert.equal(reviewOf(f, builder).phase.kind, "verifying");
  }
  assert.match(reviewSaidText(reviewOf(f, later)), new RegExp(`its live check ${behindVerify(f.builder, 7)}`));
  f.liveRoom = true;
  f.freeGiB = 16;
  f.placed.length = 0;
  await loop.poll();
  assert.deepEqual(f.placed, [`verify pylon of ${f.builder}`, `verify pylon of ${earlier}`]);
});

test("a second reviewer held with its review's first keeps its 30 minutes for after the hold", async (t) => {
  const f = fixture(t, { secondReview: { always: true }, secrets: claudeToken, autoReview: { mode: "review", enabledBy: "nLAPTOP" } });
  f.checkRoom = false;
  const loop = await reviewing(f);
  const auto = await otherBuilder(f, loop, "th-builder-2", 8, "auto");
  await loop.poll();
  assert.equal(reviewOf(f, auto).reviewerStarted, false);
  f.tick(31 * 60_000);
  f.checkRoom = true;
  f.failStart = (request) => request.model === "claude-opus-5-5" && request.title.startsWith("Second review of #8") ? "the harness is unreachable" : null;
  await loop.poll();
  await loop.poll();
  assert.equal(reviewOf(f, auto).reviewerStarted, true);
  assert.equal(reviewOf(f, auto).second?.kind, "starting", "a failed start right after the hold is tried again");
});

/** `f`'s own review approved with its live check waiting for room, in `f`'s loop. */
async function verifyWaits(f: ReturnType<typeof fixture>) {
  f.verifies = true;
  f.live = { kind: "running" };
  f.liveRoom = false;
  const loop = await approved(f, "nLAPTOP");
  assert.equal(f.review().phase.kind, "verifying");
  f.tick(1_000);
  return loop;
}

test("a check held beside the reviewer keeps its place in line through the reviewer's approval", async (t) => {
  const f = fixture(t);
  const loop = await verifyWaits(f);
  const earlier = await otherBuilder(f, loop, "th-builder-3", 9, "person");
  await loop.poll();
  f.tick(1_000);
  const later = await otherBuilder(f, loop, "th-builder-2", 8, "person");
  await loop.poll();
  f.reply(reviewOf(f, earlier).reviewer, verdict(reviewOf(f, earlier), {}));
  await loop.poll();
  assert.equal(reviewOf(f, earlier).phase.kind, "checking");
  f.liveRoom = true;
  f.placed.length = 0;
  await loop.poll();
  await loop.poll();
  assert.deepEqual(f.placed.slice(0, 3), [`verify pylon of ${f.builder}`, `check of ${earlier}`, `check of ${later}`]);
});

test("a check beside the reviewer that waits for room keeps its place in line through the reviewer's approval", async (t) => {
  const f = fixture(t);
  f.checkRoom = false;
  const loop = await reviewing(f);
  f.tick(1_000);
  const later = await otherBuilder(f, loop, "th-builder-2", 8, "person");
  await loop.poll();
  assert.match(reviewSaidText(reviewOf(f, later)), /its check waits for th-builder: PR #7's check thread waits for a node to have room/);
  f.placed.length = 0;
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.placed, [`check of ${f.builder}`], "the approved head's check, which never waits for room, starts in the place its wait had");
  assert.equal(f.review().phase.kind, "approved");
});

test("a held start that fails once let through ends its hold, so it holds no other start and its deadline runs", async (t) => {
  const f = fixture(t, { autoReview: { mode: "review", enabledBy: "nLAPTOP" } });
  const loop = await verifyWaits(f);
  const checked = await otherBuilder(f, loop, "th-builder-2", 8, "person");
  await loop.poll();
  f.reply(reviewOf(f, checked).reviewer, verdict(reviewOf(f, checked), {}));
  await loop.poll();
  assert.match(reviewSaidText(reviewOf(f, checked)), new RegExp(`its check ${behindVerify(f.builder, 7)}`));
  const auto = await otherBuilder(f, loop, "th-builder-3", 9, "auto");
  await loop.poll();
  assert.equal(reviewOf(f, auto).reviewerStarted, false);
  f.checkStartFails = true;
  f.liveRoom = true;
  await loop.poll();
  assert.doesNotMatch(reviewSaidText(reviewOf(f, checked)), /waits for th-builder:/);
  assert.equal(reviewOf(f, auto).reviewerStarted, true, "a start that failed holds nothing");
  assert.ok(f.logged.some((line) => line.includes(`of ${checked}: a check that waited in line did not start and will be tried again`)), "the failure is logged");
  f.tick(61 * 60_000);
  await loop.poll();
  assert.deepEqual(shown(reviewOf(f, checked).phase), { kind: "needs-person", reasons: [`.nexus/check gave no verdict within 60 minutes at ${head2}.`] });
});

test("a live check its pylon cannot run goes to the person, and a verify pylon no review holds is archived", async (t) => {
  const f = fixture(t);
  f.verifies = true;
  f.live = { kind: "unrunnable", output: "The verify pylon did not boot: This pylon asked for nested virtualization, and its guest has no /dev/kvm." };
  await approved(f, "nLAPTOP");
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [
    `The live check could not run at ${head1}.`,
    "The live check's output:\nThe verify pylon did not boot: This pylon asked for nested virtualization, and its guest has no /dev/kvm.",
  ] });
  assert.deepEqual(f.merges, []);
  const orphan = f.add("th-verify-orphan", false, verifyCaller);
  await f.loop().poll();
  assert.ok(f.archived.includes(orphan));
});

test("a check run that cannot give a verdict starts again in a fresh check thread", async (t) => {
  const f = fixture(t);
  f.check = { kind: "void" };
  const loop = await approved(f, null);
  assert.equal(f.review().phase.kind, "checking");
  f.check = { kind: "done", passed: true, output: "ok" };
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "approved" });
  assert.ok(f.checkThreads.length >= 2, "the void run's thread was replaced");
  assert.deepEqual(f.discarded, f.checkThreads);
});

test("the check runs beside the reviewer, and the round goes on once both are in, whichever comes first", async (t) => {
  const f = fixture(t);
  const loop = await reviewing(f);
  assert.equal(f.review().phase.kind, "reviewing");
  assert.deepEqual(f.review().rounds[0]!.check, { passed: true, output: "ok" }, "the check gave its result before the reviewer");
  assert.deepEqual(f.discarded, f.checkThreads);
  assert.equal(checkBeside(f.review()), `, .nexus/check passed at ${head1.slice(0, 12)}`);
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "approved" });
  assert.deepEqual(f.checkHeads, [head1], "the approval runs no check of its own");

  const g = fixture(t);
  g.check = { kind: "running" };
  const slow = await reviewing(g);
  assert.equal(checkBeside(g.review()), `, .nexus/check running at ${head1.slice(0, 12)} in check thread ${g.checkThreads[0]}`);
  g.reply(g.review().reviewer, verdict(g.review(), {}));
  await slow.poll();
  const phase = g.review().phase;
  assert.ok(phase.kind === "checking" && phase.thread === g.checkThreads[0], "the verdict waits on the check already running");
  assert.equal(checkBeside(g.review()), "");
  g.check = { kind: "done", passed: true, output: "ok" };
  await slow.poll();
  assert.deepEqual(g.review().phase, { kind: "approved" });
  assert.deepEqual(g.checkHeads, [head1]);
  assert.deepEqual(g.discarded, g.checkThreads);
});

test("a check that fails beside the reviewer reaches the builder only once the reviewer approves", async (t) => {
  const f = fixture(t);
  f.check = { kind: "done", passed: false, output: "1 test failed" };
  const loop = await reviewing(f);
  assert.equal(f.review().phase.kind, "reviewing", "the reviewer's verdict is still owed");
  assert.deepEqual(f.review().rounds[0]!.check, { passed: false, output: "1 test failed" });
  assert.equal(f.sent.length, 1);
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.equal(f.review().phase.kind, "fixing");
  assert.match(f.sent.at(-1)!.message.text, /CHECK \(P0\) \.nexus\/check: \.nexus\/check failed at 1{40}\n {4}1 test failed/);
  assert.deepEqual(f.checkHeads, [head1]);
});

test("a reviewer that asks for changes while the check runs stops the check, and the fixed head gets its own", async (t) => {
  const f = fixture(t);
  f.check = { kind: "running" };
  const loop = await reviewing(f);
  const first = f.checkThreads[0]!;
  f.reply(f.review().reviewer, verdict(f.review(), { verdict: "changes", findings: [serious] }));
  await loop.poll();
  assert.equal(f.review().phase.kind, "fixing");
  assert.deepEqual(f.discarded, [first], "the check of a head the builder will move is stopped");
  assert.equal(f.registry.threads.thread(first)!.status, "deleted");
  assert.doesNotMatch(f.sent.at(-1)!.message.text, /CHECK/);
  f.check = { kind: "done", passed: false, output: "1 test failed" };
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, head: head2 } };
  f.reply(f.builder, answers(f.review(), [{ id: "F1", action: "fixed", reason: "Added a TTL." }]));
  await loop.poll();
  assert.equal(f.review().rounds[0]!.check, null, "the stopped check reports nothing");
  assert.deepEqual(f.checkHeads, [head1, head2]);
  assert.deepEqual(f.review().rounds[1]!.check, { passed: false, output: "1 test failed" });
  assert.equal(f.review().phase.kind, "reviewing");
});

test("a builder that pushes nothing for the reviewer's changes gets a round at the same head with no second check", async (t) => {
  const f = fixture(t);
  const loop = await changesAsked(f);
  assert.deepEqual(f.review().rounds[0]!.check, { passed: true, output: "ok" }, "the check finished before the reviewer asked for changes");
  f.reply(f.builder, answers(f.review(), [{ id: "F1", action: "rejected", reason: "The cache is rebuilt on every deploy." }]));
  await loop.poll();
  assert.equal(f.review().rounds[1]!.head, head1);
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "approved" });
  assert.deepEqual(f.checkHeads, [head1], "head1 was checked beside the first round");
});

test("a check that cannot start beside the reviewer leaves the reviewer's reminders running, and starts once the reviewer approves", async (t) => {
  const f = fixture(t);
  f.checkStartFails = true;
  const loop = await reviewing(f);
  f.reply(f.review().reviewer, "I looked and it seems fine.");
  await loop.poll();
  assert.match(f.sent.at(-1)!.message.text, /no nexus-review block/);
  assert.equal(f.review().nudges, 1);
  assert.deepEqual(f.logged, [`review ${f.review().id} of ${f.builder}: the check beside the reviewer did not start and will be tried again (Error)`], "the passes it failed in log it once");
  f.checkStartFails = false;
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "approved" });
  assert.deepEqual(f.checkHeads, [head1]);
});

test("a check start refused once the reviewer approves leaves the review checking, and the next pass starts it and approves", async (t) => {
  const f = fixture(t);
  f.checkRefused = "no image is current yet, so a pylon has nothing to boot";
  const loop = await approved(f, null);
  assert.equal(f.review().phase.kind, "checking");
  assert.equal((f.review().phase as { thread: ThreadId | null }).thread, null, "no check thread started");
  assert.deepEqual(f.checkThreads, []);
  f.checkRefused = null;
  await loop.poll();
  assert.deepEqual(f.checkHeads, [head1]);
  assert.deepEqual(f.review().phase, { kind: "approved" }, "the check that started passed");
});

test("a check that finished as the reviewer asked for changes keeps its result for a round at the same head", async (t) => {
  const f = fixture(t);
  f.check = { kind: "running" };
  const loop = await reviewing(f);
  f.check = { kind: "done", passed: true, output: "ok" };
  f.reply(f.review().reviewer, verdict(f.review(), { verdict: "changes", findings: [serious] }));
  await loop.poll();
  assert.equal(f.review().phase.kind, "fixing");
  assert.deepEqual(f.review().rounds[0]!.check, { passed: true, output: "ok" });
  f.reply(f.builder, answers(f.review(), [{ id: "F1", action: "rejected", reason: "The cache is rebuilt on every deploy." }]));
  await loop.poll();
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "approved" });
  assert.deepEqual(f.checkHeads, [head1]);
});

test("a head the branch returns to keeps the check an earlier round ran there", async (t) => {
  const f = fixture(t);
  const loop = await reviewing(f);
  for (const head of [head2, head1]) {
    f.reply(f.review().reviewer, verdict(f.review(), { verdict: "changes", findings: [serious] }));
    await loop.poll();
    f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, head } };
    f.reply(f.builder, answers(f.review(), [{ id: "F1", action: "fixed", reason: "Added a TTL." }]));
    await loop.poll();
  }
  assert.deepEqual(f.review().rounds.map((r) => r.head), [head1, head2, head1]);
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "approved" });
  assert.deepEqual(f.checkHeads, [head1, head2], "head1 was checked in the first round");
});

test("a check beside the reviewer starts only where a node has room, and otherwise once room frees or the reviewer approves", async (t) => {
  const f = fixture(t);
  f.checkRoom = false;
  const loop = await reviewing(f);
  assert.deepEqual(f.checkThreads, [], "no check pylon the node cannot hold");
  assert.equal(checkBeside(f.review()), ", .nexus/check waits to start: no node has room for this pylon: node is overcommitted");
  f.checkRoom = true;
  await loop.poll();
  assert.deepEqual(f.checkIfRoom, [true], "room that frees while the reviewer reads starts the check beside it");
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "approved" });
  assert.deepEqual(f.checkHeads, [head1]);

  const h = fixture(t);
  h.checkRoom = false;
  await approved(h, null);
  assert.deepEqual(h.review().phase, { kind: "approved" });
  assert.deepEqual(h.checkIfRoom, [false], "a check still refused at the verdict starts as it always did");

  const g = fixture(t);
  await approved(g, null);
  assert.deepEqual(g.checkIfRoom, [true], "the check beside the reviewer asks for room");
});

test("a check the pylon cannot run beside the reviewer says so, is not run again after a restart, and goes to the person on the approval", async (t) => {
  const f = fixture(t);
  f.check = { kind: "unrunnable", output: "The repository has no executable .nexus/check at 1." };
  await reviewing(f);
  assert.equal(checkBeside(f.review()), `, .nexus/check could not run at ${head1.slice(0, 12)}`);
  assert.deepEqual(f.discarded, f.checkThreads);
  f.forgetChecks();
  const restarted = f.loop();
  await restarted.poll();
  assert.equal(f.checkThreads.length, 1, "a fresh pylon would fail the same way");
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await restarted.poll();
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [`.nexus/check could not run at ${head1}.`, "The check's output:\nThe repository has no executable .nexus/check at 1."] });
  assert.equal(f.sent.length, 1, "neither agent hears of it");
});

test("a check that passed while the reviewer reads says the live check waits for the approval", async (t) => {
  const f = fixture(t);
  const loop = await reviewing(f);
  assert.equal(liveNote(f.review()), `no live check yet: it runs at ${head1.slice(0, 12)} once the reviewer approves it`);
  f.reply(f.review().reviewer, verdict(f.review(), { verdict: "changes", findings: [serious] }));
  await loop.poll();
  assert.equal(f.review().phase.kind, "fixing");
  assert.equal(liveNote(f.review()), `no live check yet: it runs at ${head1.slice(0, 12)} once the reviewer approves it`);
  const g = fixture(t);
  await approved(g, null);
  assert.equal(liveNote(g.review()), `no live check: ${head1.slice(0, 12)} has no .nexus/verify, so the landing reads the pull request's statement of what could not be checked live`);
});

test("a check beside the reviewer is not started for a pull request GitHub says merged, ahead of the PR watch", async (t) => {
  const f = fixture(t);
  f.checkStartFails = true;
  const loop = await reviewing(f);
  f.checkStartFails = false;
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, state: "merged" }, detail: { ...f.snapshot.detail, mergeCommit: merged } };
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "merged" });
  assert.deepEqual(f.checkThreads, []);
});

test("a check that failed beside a request for changes reaches the builder with the findings", async (t) => {
  const f = fixture(t);
  f.check = { kind: "done", passed: false, output: "src/cache.ts(1,1): error TS2322" };
  await changesAsked(f);
  const text = f.sent.at(-1)!.message.text;
  assert.match(text, /F1 \(P1\)/);
  assert.match(text, /\.nexus\/check also failed at 1{40} while the reviewer read it\. It needs no answer, but fix it in the same push\. Its output:\nsrc\/cache\.ts\(1,1\): error TS2322/);
  assert.doesNotMatch(text, /CHECK \(P0\)/, "the reviewer's changes are what the builder answers");
});

test("a request for changes stops a check whose pylon has not run it, without starting it", async (t) => {
  const f = fixture(t);
  f.check = { kind: "waiting" };
  const loop = await reviewing(f);
  f.reply(f.review().reviewer, verdict(f.review(), { verdict: "changes", findings: [serious] }));
  const stepped = f.steps.length;
  await loop.poll();
  assert.equal(f.review().phase.kind, "fixing");
  assert.equal(f.steps.length, stepped, "the stopped check was not stepped, so it opened no run");
  assert.deepEqual(f.discarded, f.checkThreads);
});

test("a review that ends while the reviewer reads throws its check thread away", async (t) => {
  const endings: [string, (f: ReturnType<typeof fixture>) => Promise<void>][] = [
    ["out of rounds", async (f) => f.reply(f.review().reviewer, verdict(f.review(), { verdict: "changes", findings: [serious] }))],
    ["reviewer silent", async (f) => { for (let i = 0; i < 3; i++) { f.reply(f.review().reviewer, "I looked and it seems fine."); await f.loop().poll(); } }],
    ["pull request closed", async (f) => f.watched("closed")],
  ];
  for (const [kind, ending] of endings) {
    const f = fixture(t);
    f.check = { kind: "running" };
    const loop = await reviewing(f, { land: null, rounds: 1 });
    assert.equal(f.checkThreads.length, 1, kind);
    await ending(f);
    await loop.poll();
    assert.ok(ended(f.review()), `${kind}: ${f.review().phase.kind}`);
    assert.deepEqual(f.discarded, f.checkThreads, `${kind}: the check thread goes with the review`);
  }
});

test("a head that moves while the reviewer and the check run gets its own round and its own check", async (t) => {
  const f = fixture(t);
  f.check = { kind: "running" };
  const loop = await reviewing(f, { land: "nLAPTOP" });
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, head: head2 } };
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.equal(f.review().phase.kind, "checking");
  f.check = { kind: "done", passed: true, output: "ok" };
  await loop.poll();
  assert.equal(f.review().rounds.length, 2);
  assert.deepEqual(f.review().rounds.map((r) => [r.head, r.check]), [[head1, { passed: true, output: "ok" }], [head2, { passed: true, output: "ok" }]]);
  assert.deepEqual(f.checkHeads, [head1, head2], "each head's check ran at that head");
  assert.equal(f.review().phase.kind, "reviewing");
  assert.deepEqual(f.merges, []);
});

test("a restart while the reviewer reads keeps a check that gave its result, and starts again only one that had not", async (t) => {
  const f = fixture(t);
  await reviewing(f);
  assert.deepEqual(f.review().rounds[0]!.check, { passed: true, output: "ok" });
  f.forgetChecks();
  const restarted = f.loop();
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await restarted.poll();
  assert.deepEqual(f.review().phase, { kind: "approved" });
  assert.deepEqual(f.checkHeads, [head1], "the head checked before the restart is not checked again");

  const g = fixture(t);
  g.check = { kind: "running" };
  await reviewing(g);
  g.forgetChecks();
  const again = g.loop();
  await again.poll();
  assert.deepEqual(g.discarded, [g.checkThreads[0]], "the run the restart lost gives no verdict, so its thread goes");
  const phase = g.review().phase;
  assert.ok(phase.kind === "reviewing" && phase.check?.thread === g.checkThreads[1]);
  g.reply(g.review().reviewer, verdict(g.review(), {}));
  g.check = { kind: "done", passed: true, output: "ok" };
  await again.poll();
  assert.deepEqual(g.review().phase, { kind: "approved" });
  assert.deepEqual(g.checkHeads, [head1, head1], "one run at the head gave a verdict");
  assert.deepEqual(g.discarded, g.checkThreads);
});

const labelStates = (f: ReturnType<typeof fixture>) => f.registry.threads.events("0", { kinds: ["review.changed"] }).map((e) => (e.payload.phase as { label?: { state: string } }).label?.state).filter((s) => s !== undefined);

async function labelsOnceAcrossRetries(f: ReturnType<typeof fixture>, loop: ReturnType<ReturnType<typeof fixture>["loop"]>, exhaust: () => void, ...reasons: string[]) {
  f.labelAnswer = (name) => { f.labels.add(name); throw new Error("connection reset"); };
  exhaust();
  await loop.poll();
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons, label: { state: "adding" } }, "a failed call leaves the label to add at the next pass");
  f.labelAnswer = (name) => { f.labels.add(name); return { kind: "labelled" }; };
  await loop.poll();
  await loop.poll();
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons, label: { state: "added" } });
  assert.deepEqual([...f.labels], [humanLabel]);
  assert.equal(f.labelCalls.length, 2, "once more after the failed call, then never again");
  assert.deepEqual(labelStates(f), ["adding", "added"]);
}

test("a reviewer that still requests changes after the last round gets the PR labelled for the person, once across retries", async (t) => {
  const f = fixture(t);
  const loop = await reviewing(f, { land: null, rounds: 1 });
  await labelsOnceAcrossRetries(f, loop, () => f.reply(f.review().reviewer, verdict(f.review(), { verdict: "changes", findings: [serious] })),
    "The reviewer still requests changes after 1 rounds, the most this review allows.");
});

test("a check that fails after the last round gets the PR labelled for the person, once across retries", async (t) => {
  const f = fixture(t);
  f.check = { kind: "done", passed: false, output: "error" };
  const loop = await reviewing(f, { land: null, rounds: 1 });
  await labelsOnceAcrossRetries(f, loop, () => f.reply(f.review().reviewer, verdict(f.review(), {})), `.nexus/check failed at ${head1} after the last round this review allows.`, "The check's output:\nerror");
});

/** A review saved before the cap and priorities: 10 rounds allowed, findings with a severity, and 5 rounds run. */
function legacyReview(f: ReturnType<typeof fixture>, phase: "reviewing" | "fixing"): void {
  const r = f.review();
  const old = { id: "F1", severity: "serious", where: "src/cache.ts:1", summary: "The cache never expires" };
  const round = (head: string) => ({ head, verdict: { token: "x", verdict: "changes", findings: [old, { id: "M1", severity: "minor", summary: "Name the constant" }], reserved: [], notCheckedLive: null }, check: null, answers: [{ id: "F1", action: "fixed", reason: "TTL" }] });
  const last = phase === "reviewing" ? { head: head1, verdict: null, check: null, answers: null } : { ...round(head1), answers: null };
  saveOlder(f, { ...r, maxRounds: 10, phase: { kind: phase }, rounds: [round("a".repeat(40)), round("b".repeat(40)), round("c".repeat(40)), round("d".repeat(40)), last] });
}

test("a review stored with more rounds reads back capped at 5 with priorities, and stops at round 5 with the label", async (t) => {
  const f = fixture(t);
  const loop = await reviewing(f);
  legacyReview(f, "reviewing");
  assert.equal(f.review().maxRounds, 5);
  assert.deepEqual(f.review().rounds[0]!.verdict!.findings.map((x) => [x.id, x.priority]), [["F1", "P1"], ["M1", "P3"]], "serious reads as P1 and minor as P3");
  assert.equal("severity" in f.review().rounds[0]!.verdict!.findings[0]!, false);
  f.reply(f.review().reviewer, verdict(f.review(), { verdict: "changes", findings: [serious] }));
  await loop.poll();
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: ["The reviewer still requests changes after 5 rounds, the most this review allows."], label: { state: "added" } });
  assert.deepEqual(f.labelCalls, [humanLabel]);
});

test("a builder that pushes fixes after the last round gets the PR labelled for the person, once across retries", async (t) => {
  const f = fixture(t);
  const loop = await reviewing(f);
  legacyReview(f, "fixing");
  await labelsOnceAcrossRetries(f, loop, () => {
    f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, head: head2 } };
    f.reply(f.builder, answers(f.review(), [{ id: "F1", action: "fixed", reason: "Added a TTL." }]));
  }, "The builder pushed fixes after round 5, the last this review allows, so they are unreviewed.");
});

test("a token that cannot label tells the person why, and the loop does not try again", async (t) => {
  const f = fixture(t);
  f.labelAnswer = () => ({ kind: "denied", message: "GitHub answered 403: Resource not accessible by personal access token" });
  const loop = await changesAsked(f, { land: null, rounds: 1 });
  const phase = { kind: "needs-person", reasons: [
    "The reviewer still requests changes after 1 rounds, the most this review allows.",
    `Nexus could not add the label "needs human review" to pull request #7 (GitHub answered 403: Resource not accessible by personal access token). Labelling needs a token that may write issues or pull requests, which only the person can grant.`,
  ], label: { state: "failed", why: "GitHub answered 403: Resource not accessible by personal access token" } };
  assert.deepEqual(shown(f.review().phase), phase);
  assert.deepEqual(shown(f.registry.threads.events("0", { kinds: ["review.changed"] }).at(-1)!.payload.phase as Review["phase"]), phase, "the event log says the label could not be added");
  await loop.poll();
  await loop.poll();
  assert.equal(f.labelCalls.length, 1);
  assert.deepEqual(f.labels, new Set());
});

test("an approval with only P3 findings goes straight to the check, sending the builder its notes with nothing to answer", async (t) => {
  const f = fixture(t);
  const loop = await reviewing(f);
  f.reply(f.review().reviewer, verdict(f.review(), { findings: [{ id: "N1", priority: "P3", where: "src/cache.ts:1", summary: "Name the constant" }] }));
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "approved" });
  assert.equal(f.review().rounds.length, 1);
  const toBuilder = f.sent.filter((s) => s.to === f.builder).map((s) => s.message.text);
  assert.equal(toBuilder.length, 1);
  assert.ok(toBuilder[0]!.startsWith(senders.review.prefix));
  assert.match(toBuilder[0]!, new RegExp(`approved pull request #7 \\(.*\\) at ${head1} in round 1`));
  assert.match(toBuilder[0]!, /N1 \(P3\) src\/cache\.ts:1: Name the constant/);
  assert.match(toBuilder[0]!, /Do not push to this pull request's branch/);
  assert.doesNotMatch(toBuilder[0]!, /nexus-review-answers/);
  assert.deepEqual(f.registry.threads.events("0", { kinds: ["review.changed"] }).map((e) => (e.payload.phase as { kind: string }).kind), ["reviewing", "checking", "approved"], "no fixing round");
});

test("the findings decide the verdict: changes with only P3 findings is an approval, and an approval with a P2 finding requests changes", async (t) => {
  const f = fixture(t);
  const loop = await reviewing(f);
  f.reply(f.review().reviewer, verdict(f.review(), { verdict: "changes", findings: [{ id: "N1", priority: "P3", summary: "Name the constant" }] }));
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "approved" });

  const g = fixture(t);
  const other = await reviewing(g);
  g.reply(g.review().reviewer, verdict(g.review(), { findings: [{ id: "T1", priority: "P2", summary: "No test for the expiry" }] }));
  await other.poll();
  assert.equal(g.review().phase.kind, "fixing");
  assert.equal(g.review().rounds[0]!.verdict!.verdict, "changes");
});

test("a check that fails again at an earlier head in the last round still gets the PR labelled", async (t) => {
  const f = fixture(t);
  f.check = { kind: "done", passed: false, output: "1 test failed" };
  const loop = await reviewing(f, { land: null, rounds: 3 });
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, head: head2 } };
  f.reply(f.builder, answers(f.review(), [{ id: "CHECK", action: "fixed", reason: "Fixed the test." }]));
  await loop.poll();
  f.reply(f.review().reviewer, verdict(f.review(), { verdict: "changes", findings: [serious] }));
  await loop.poll();
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, head: head1 } };
  f.reply(f.builder, answers(f.review(), [{ id: "F1", action: "fixed", reason: "Reverted to the first head." }]));
  await loop.poll();
  assert.equal(f.review().rounds.length, 3);
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", label: { state: "added" }, reasons: [
    `.nexus/check failed at ${head1} after the last round this review allows.`, `.nexus/check failed again at ${head1}, where it failed before.`, "The check's output:\n1 test failed",
  ] });
  assert.deepEqual([...f.labels], ["needs human review"]);
});

test("a reviewer's verdict in the old severity shape still reads: serious blocks as P1, minor is a P3 note", async (t) => {
  const f = fixture(t);
  const loop = await reviewing(f);
  f.reply(f.review().reviewer, verdict(f.review(), { verdict: "changes", findings: [{ id: "F1", severity: "serious", summary: "The cache never expires" }, { id: "M1", severity: "minor", summary: "Name the constant" }] }));
  await loop.poll();
  assert.equal(f.review().phase.kind, "fixing");
  const text = f.sent.at(-1)!.message.text;
  assert.match(text, /F1 \(P1\): The cache never expires\n/);
  assert.match(text, /These P3 notes do not block and need no answer[^\n]*\n\nM1 \(P3\): Name the constant/);
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, head: head2 } };
  f.reply(f.builder, answers(f.review(), [{ id: "F1", action: "fixed", reason: "Added a TTL." }]));
  await loop.poll();
  assert.equal(f.review().phase.kind, "reviewing", "the P3 note needs no answer");
});

test("a builder or reviewer thread the person archives or deletes cancels the review, with no label or decision", async (t) => {
  const f = fixture(t);
  const loop = await reviewing(f);
  archive(f.registry, f.review().reviewer);
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "cancelled", who: "reviewer", status: "archived" });
  assert.deepEqual(f.labelCalls, []);
  assert.ok(!f.attention().includes("decision"));
  const restarted = await loop.start(f.builder, { land: null });
  assert.equal(restarted.phase.kind, "reviewing", "a cancelled review makes way for a new one");

  const g = fixture(t);
  const fixing = await changesAsked(g);
  g.registry.threads.setThreadStatus(g.builder, "deleted");
  await fixing.poll();
  assert.deepEqual(g.review().phase, { kind: "cancelled", who: "builder", status: "deleted" });

  const h = fixture(t);
  h.check = { kind: "running" };
  await approved(h, null);
  assert.equal(h.review().phase.kind, "checking");
  archive(h.registry, h.review().reviewer);
  await h.loop().poll();
  assert.equal(h.review().phase.kind, "cancelled");
  assert.deepEqual(h.discarded, h.checkThreads, "its check thread goes with it");
});

test("the person cancels a review that is reviewing, fixing or checking, which archives its reviewer and leaves its builder", async (t) => {
  const f = fixture(t);
  const loop = await reviewing(f);
  const reviewer = f.review().reviewer;
  const cancelled = loop.cancel(f.builder, "nPHONE");
  assert.deepEqual(cancelled.phase, { kind: "cancelled", who: "person", by: "nPHONE" });
  assert.deepEqual(f.review(), cancelled);
  assert.deepEqual(f.statuses(), ["active", "archived"]);
  assert.deepEqual(f.woken, [reviewer], "the reviewer's pylon pauses at once");
  await loop.poll();
  assert.equal(f.sent.length, 1, "a cancelled review sends nothing more");
  assert.ok(!f.attention().includes("decision"));
  assert.throws(() => loop.cancel(f.builder, "nPHONE"), (err: Refusal) => err.kind === "conflict" && /already ended cancelled/.test(err.message));
  assert.equal((await loop.start(f.builder, { land: null })).phase.kind, "reviewing", "a cancelled review makes way for a new one");

  const g = fixture(t);
  const fixing = await changesAsked(g);
  assert.equal(g.review().phase.kind, "fixing");
  assert.match(String(await fixing.start(g.builder, { land: null }).catch((err: Error) => err.message)), new RegExp(`is fixing. Cancel it with nexus review --cancel ${g.builder} to start another$`));
  fixing.cancel(g.builder, "nPHONE");
  assert.deepEqual(g.review().phase, { kind: "cancelled", who: "person", by: "nPHONE" });
  assert.deepEqual(g.statuses(), ["active", "archived"]);

  const h = fixture(t);
  h.check = { kind: "running" };
  const checking = await approved(h, "nLAPTOP");
  assert.equal(h.review().phase.kind, "checking");
  checking.cancel(h.builder, "nPHONE");
  assert.equal(h.review().phase.kind, "cancelled");
  assert.deepEqual(h.discarded, h.checkThreads, "its check thread goes with it");
  h.check = { kind: "done", passed: true, output: "ok" };
  await checking.poll();
  assert.deepEqual(h.merges, [], "a cancelled landing never merges");
});

test("a review that authorized its merge, is deploying or rolling back, or has ended other than for the person is not cancelled, and says why", async (t) => {
  const f = fixture(t);
  released(f, previous);
  const loop = await approved(f, "nLAPTOP");
  assert.equal(f.review().phase.kind, "deploying");
  const seenThrough = (err: Refusal) => err.kind === "conflict" && /a merge or deploy that has begun is seen through, so it cannot be cancelled/.test(err.message);
  assert.throws(() => loop.cancel(f.builder, "nPHONE"), seenThrough);
  const deploying = f.review();
  for (const phase of [{ kind: "merging", authorized: head1 }, { kind: "rolling-back", commit: merged, previous, why: "failed", requested: true, deadline: 0 }] as const) {
    f.registry.reviews.saveReview({ ...deploying, phase });
    assert.throws(() => loop.cancel(f.builder, "nPHONE"), seenThrough, phase.kind);
  }
  assert.deepEqual(f.statuses(), ["active", "active"], "a refused cancel archives nothing");
  f.registry.reviews.saveReview({ ...deploying, merged: null, phase: { kind: "merging", authorized: null } });
  assert.equal(loop.cancel(f.builder, "nPHONE").phase.kind, "cancelled", "a landing that has not authorized its merge is cancelled");

  const g = fixture(t);
  const stopped = await approved(g, null);
  assert.equal(g.review().phase.kind, "approved");
  assert.throws(() => stopped.cancel(g.builder, "nPHONE"), (err: Refusal) => err.kind === "conflict" && /already ended approved, so there is nothing to cancel/.test(err.message));
  assert.throws(() => stopped.cancel(g.add("th-other", true), "nPHONE"), (err: Refusal) => err.kind === "conflict" && /has no review/.test(err.message));
});

test("the person cancels a review that ended for them, which ends its decision, archives its reviewer and leaves the builder", async (t) => {
  const f = fixture(t);
  const loop = await changesAsked(f, { land: null, rounds: 1 });
  assert.equal(f.review().phase.kind, "needs-person");
  assert.equal(f.registry.threads.attention(f.builder), "decision");
  const sent = f.sent.length;

  assert.deepEqual(loop.cancel(f.builder, "nPHONE").phase, { kind: "cancelled", who: "person", by: "nPHONE" });
  assert.notEqual(f.registry.threads.attention(f.builder), "decision");
  assert.deepEqual(f.statuses(), ["active", "archived"]);
  await loop.poll();
  assert.equal(f.sent.length, sent, "a cancelled review sends nothing more");
  assert.equal(f.review().phase.kind, "cancelled");
});

test("a pass that was stepping a review when the person cancelled it does not save over the cancel", async (t) => {
  const { f, loop } = await undelivered(t);
  f.delivery = "delivered";
  const held = f.holdDeliveries();
  const pass = loop.poll();
  await held.entered;
  loop.cancel(f.builder, "nPHONE");
  held.release();
  await pass;
  assert.deepEqual(f.review().phase, { kind: "cancelled", who: "person", by: "nPHONE" });
  assert.equal(f.review().outbox, null);
  await loop.poll();
  assert.equal(f.review().phase.kind, "cancelled", "the next pass steps from the cancel");
  assert.deepEqual(f.registry.threads.events("0", { kinds: ["review.changed"] }).map((e) => (e.payload.phase as { kind: string }).kind), ["reviewing", "cancelled"]);
});

test("a check thread or verify pylon a pass starts as the person cancels the review is thrown away at once", async (t) => {
  for (const verifies of [false, true]) {
    const f = fixture(t);
    f.verifies = verifies;
    f.check = { kind: "running" };
    const loop = await approved(f, "nLAPTOP");
    // The check runs beside the reviewer, so the pass held here starts the live check once the check passed, or the
    // check again after a run that gave no verdict, and each reads GitHub before it starts its thread.
    f.check = verifies ? { kind: "done", passed: true, output: "ok" } : { kind: "void" };
    const held = f.holdPolls(0);
    const pass = loop.poll();
    await held.entered;
    assert.equal(f.review().phase.kind, verifies ? "verifying" : "checking");
    loop.cancel(f.builder, "nPHONE");
    held.release();
    await pass;
    const started = verifies ? f.liveThreads : f.checkThreads.slice(1);
    assert.equal(started.length, 1, `the pass started its ${verifies ? "verify pylon" : "check thread"}`);
    assert.deepEqual(verifies ? f.archived : f.discarded.slice(1), started, "and threw it away before the pass ended");
    assert.equal(f.review().phase.kind, "cancelled");
  }
});

test("a builder's PR in a project that lands on its own is reviewed with no command and lands for whoever turned it on", async (t) => {
  const f = fixture(t, { autoReview: { mode: "land", enabledBy: "nLAPTOP" } });
  released(f, previous);
  const loop = f.loop();
  await loop.auto(f.registry.threads.thread(f.builder)!, f.pr);
  assert.equal(f.review().auto, true);
  assert.deepEqual(f.review().land, { requestedBy: "nLAPTOP", fromProject: true });
  await loop.poll();
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.merges, [head1]);
  assert.equal(f.review().phase.kind, "deploying");
  assert.equal(f.registry.releases.desiredRelease()?.commit, merged);
});

test("nothing starts on its own without the project's setting, for a thread the loop started, or twice for one PR", async (t) => {
  const off = fixture(t);
  await off.loop().auto(off.registry.threads.thread(off.builder)!, off.pr);
  assert.equal(off.registry.reviews.review(off.builder), null, "a project without the setting");

  const f = fixture(t, { path: tempDb(), autoReview: { mode: "review", enabledBy: "nPHONE" } });
  const loop = f.loop();
  for (const [id, by] of [["th-reviewing", reviewerCaller], ["th-checking", checkCaller]] as const) {
    await loop.auto(f.registry.threads.thread(f.add(id, true, by))!, f.pr);
    assert.equal(f.registry.reviews.review(id as ThreadId), null, `a thread started by ${by}`);
  }
  await loop.auto(f.registry.threads.thread(f.builder)!, f.pr);
  assert.equal(f.review().land, null, "a project that only reviews stops at approval");
  const first = f.review().id;
  await loop.poll();
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.equal(f.review().phase.kind, "approved");
  await loop.auto(f.registry.threads.thread(f.builder)!, f.pr);
  assert.equal(f.review().id, first, "a review that ended stays ended");
  assert.equal(f.started.length, 1);
  const again = await loop.start(f.builder, { land: null });
  assert.notEqual(again.id, first, "the person can still start one");
  assert.equal(again.auto, false);
});

test("a review held for the person ends once the person closes its PR or archives or deletes its builder, and asks nothing more", async (t) => {
  for (const [how, ending] of [
    ["closed", { kind: "closed" }],
    ["archived", { kind: "cancelled", who: "builder", status: "archived" }],
    ["deleted", { kind: "cancelled", who: "builder", status: "deleted" }],
  ] as const) {
    const f = fixture(t);
    const loop = await changesAsked(f, { land: null, rounds: 1 });
    assert.equal(f.review().phase.kind, "needs-person");
    assert.equal(f.attention().at(-1), "decision");
    if (how === "closed") f.watched("closed");
    else f.registry.threads.setThreadStatus(f.builder, how);
    await loop.poll();
    assert.deepEqual(f.review().phase, ending, `a held review whose ${how === "closed" ? "PR was closed" : `builder was ${how}`}`);
    assert.notEqual(f.attention().at(-1), "decision", "the builder no longer needs a decision");
  }
});

test("a review whose rounds ran out reads landed once its PR merges outside it, archived or not, and stays held while the PR is open", async (t) => {
  for (const land of [null, "nLAPTOP"]) {
    const f = fixture(t);
    const loop = await changesAsked(f, { land, rounds: 1 });
    const stage = () => threadStage(f.registry, f.builder, f.now).phase;
    const held = stage();
    assert.equal(held.kind, "held", `land ${land}`);
    assert.match(held.why, /^its review ended for the person: /);
    await loop.poll();
    assert.deepEqual(stage(), held, `land ${land}: an open pull request keeps it held`);

    f.watched("merged");
    f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, state: "merged" }, detail: { ...f.snapshot.detail, mergeCommit: merged } };
    await loop.poll();
    const landed = { kind: "landed", why: `PR #${f.review().pr.number} merged outside its review` };
    assert.deepEqual(stage(), landed, `land ${land}: nexus items and nexus item show read it landed`);
    assert.deepEqual(f.merges, [], "Nexus merged nothing");
    assert.notEqual(f.attention().at(-1), "decision", "it no longer waits on the person");
    assert.deepEqual(personNeeds(f.registry, f.registry.threads.thread(f.builder)!, f.now), []);
    assert.equal(waitOf(f.registry, f.builder).state, "landed", "a thread queued after it starts");

    archive(f.registry, f.builder);
    assert.deepEqual(stage(), landed, `land ${land}: its thread archived, it reads landed, not archived or held`);
    await loop.poll();
    assert.deepEqual(stage(), landed);
  }
});

test("a held review ends before its label is retried, and one whose PR watch stopped asks GitHub whether its PR closed", async (t) => {
  const f = fixture(t);
  const loop = await reviewing(f, { land: null, rounds: 1 });
  f.labelAnswer = () => { throw new Error("GitHub is down"); };
  f.reply(f.review().reviewer, verdict(f.review(), { verdict: "changes", findings: [serious] }));
  await loop.poll();
  assert.deepEqual((f.review().phase as { label?: unknown }).label, { state: "adding" });
  archive(f.registry, f.builder);
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "cancelled", who: "builder", status: "archived" });

  const g = fixture(t);
  const held = await changesAsked(g, { land: null, rounds: 1 });
  g.registry.prWatches.savePrWatch(g.builder, { ...g.registry.prWatches.prWatch(g.builder)!, commentWakes: 10 });
  g.snapshot = { ...g.snapshot, pr: { ...g.snapshot.pr, state: "closed" } };
  await held.poll();
  assert.deepEqual(g.review().phase, { kind: "closed" });
});

test("a PR that another thread on its branch has a review of gets none on its own", async (t) => {
  const f = fixture(t, { autoReview: { mode: "review", enabledBy: "nLAPTOP" } });
  const loop = f.loop();
  await loop.auto(f.registry.threads.thread(f.builder)!, f.pr);
  await loop.auto(f.registry.threads.thread(f.add("th-twin", true))!, f.pr);
  assert.equal(f.registry.reviews.review("th-twin" as ThreadId), null);
  assert.equal(f.started.length, 1);
});

test("a PR stays reviewed once its builder's record moves on to a review of another PR", async (t) => {
  const f = fixture(t, { autoReview: { mode: "review", enabledBy: "nLAPTOP" } });
  const loop = await autoReviewing(f);
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.equal(f.review().phase.kind, "approved");
  f.registry.reviews.saveReview({ ...f.review(), id: "rv-next", pr: { ...f.review().pr, number: f.pr.number + 1 }, phase: { kind: "reviewing" } });
  await loop.auto(f.registry.threads.thread(f.add("th-twin", true))!, f.pr);
  assert.equal(f.registry.reviews.review("th-twin" as ThreadId), null, "the twin's link of the first PR starts nothing");
  assert.equal(f.started.length, 1);
});

test("a held review whose PR watch hit its comment cap reads the PR once per PR watch interval", async (t) => {
  const f = fixture(t);
  const loop = await changesAsked(f, { land: null, rounds: 1 });
  assert.equal(f.review().phase.kind, "needs-person");
  f.registry.prWatches.savePrWatch(f.builder, { ...f.registry.prWatches.prWatch(f.builder)!, commentWakes: 10 });
  const before = f.polls;
  for (let i = 0; i < 7; i++) {
    await loop.poll();
    f.tick(15_000);
  }
  assert.equal(f.polls - before, 1, "seven passes within two minutes read GitHub once");
  f.tick(15_000);
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, state: "closed" } };
  await loop.poll();
  assert.equal(f.polls - before, 2);
  assert.deepEqual(f.review().phase, { kind: "closed" });
});

test("each gate that stops an approval goes to the builder as its P0 finding, and to the person once the builder pushes nothing for it", async (t) => {
  const gates: { id: string; land: string | null; fail(f: ReturnType<typeof fixture>): void; finding: string; codes: HoldCode[]; reasons: string[] }[] = [
    { id: "CHECK", land: null, fail(f) { f.check = { kind: "done", passed: false, output: "boom" }; }, finding: `CHECK (P0) .nexus/check: .nexus/check failed at ${head1}\n    boom`,
      codes: ["check-failed", "loop"], reasons: [`.nexus/check failed at ${head1}, and the builder pushed nothing for it: Not this branch.`, "The check's output:\nboom"] },
    { id: "LIVE", land: null, fail(f) { f.verifies = true; f.live = { kind: "done", passed: false, output: "boom" }; }, finding: `LIVE (P0) .nexus/verify: The live check failed at ${head1}\n    boom`,
      codes: ["live-failed", "loop"], reasons: [`The live check failed at ${head1}, and the builder pushed nothing for it: Not this branch.`, "The live check's output:\nboom"] },
    { id: "CONFLICT", land: "nLAPTOP", fail: conflicting, finding: `CONFLICT (P0) origin/main: The branch conflicts with main, so ${head1} cannot merge`,
      codes: ["loop"], reasons: ["The branch conflicts with main, and the builder did not rebase it: Not this branch."] },
  ];
  for (const { id, land, fail, finding, codes, reasons } of gates) {
    const f = fixture(t);
    fail(f);
    await approved(f, land);
    assert.equal(f.review().phase.kind, "fixing", id);
    assert.ok(f.sent.at(-1)!.message.text.includes(finding), id);
    f.reply(f.builder, answers(f.review(), [{ id, action: "rejected", reason: "Not this branch." }]));
    await f.loop().poll();
    const phase = f.review().phase as Extract<Review["phase"], { kind: "needs-person" }>;
    assert.deepEqual({ cause: phase.cause, codes: phase.holds.map((h) => h.code), reasons: phase.reasons }, { cause: "gate", codes, reasons }, id);
  }
});

test("a step that fails the same way every pass is logged once, by its error's name", async (t) => {
  const f = fixture(t);
  f.check = { kind: "running" };
  const loop = await reviewing(f);
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  f.check = { kind: "done", passed: true, output: "ok" };
  f.onFiles = () => { throw new Error("GitHub is down"); };
  for (let i = 0; i < 3; i++) await loop.poll();
  assert.deepEqual(f.logged, [`review ${f.review().id} of ${f.builder}: a step failed and will be retried (Error)`]);
});

test("a check that passed keeps its thread until the holds of its head are read", async (t) => {
  const f = fixture(t);
  f.check = { kind: "running" };
  const loop = await reviewing(f);
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  f.check = { kind: "done", passed: true, output: "ok" };
  f.onFiles = () => { throw new Error("GitHub is down"); };
  await loop.poll();
  assert.equal(f.review().phase.kind, "checking");
  assert.deepEqual(f.discarded, [], "the check's result is not lost with the failed read");
  f.onFiles = () => {};
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "approved" });
  assert.equal(f.checkThreads.length, 1, "no second check ran");
  assert.equal(f.review().rounds[0]!.check?.passed, true);
});

/** Pull request #8 of the builder's, which GitHub shows at `head2` and the PR watch has linked beside #7, as read with `over`. */
function secondPr(f: ReturnType<typeof fixture>, over: Partial<PrSnapshot["pr"]> = {}) {
  const pr = testPr({ repo: f.pr.repo, number: 8, title: "Trim the cache", ...over });
  f.others.set(8, { pr: { ...pr }, detail: { head: head2, branch: "trim", base: "main", body: "Trims the cache.\n\nNot checked live: the cache under real traffic.", mergeCommit: null }, failures: [], comments: [] });
  watchRead(f, 8, over);
  return pr;
}

/** The PR watch's read of pull request `number`, which keeps what it read before but `over`. */
function watchRead(f: ReturnType<typeof fixture>, number: number, over: Partial<PrSnapshot["pr"]>) {
  const watch = f.registry.prWatches.prWatch(f.builder)!;
  const known = watch.links.find((l) => l.pr.number === number);
  const links = known === undefined ? [...watch.links, { pr: testPr({ repo: f.pr.repo, number, title: "Trim the cache", ...over }), seen: [], failed: false }]
    : watch.links.map((l) => l.pr.number === number ? { ...l, pr: { ...l.pr, ...over } } : l);
  f.registry.prWatches.savePrWatch(f.builder, { ...watch, links });
}

const github8 = (f: ReturnType<typeof fixture>, over: Partial<PrSnapshot["pr"]>, head = head2) => {
  const s = f.others.get(8)!;
  f.others.set(8, { ...s, pr: { ...s.pr, ...over }, detail: { ...s.detail, head } });
};

const doctorOf = (f: ReturnType<typeof fixture>) => runDoctor({
  registry: f.registry, self, clock: () => f.now, startedAt: f.now, pins, claudeModels: { file: "claude-managed-settings.json", recipe: async () => "img-recipe" as ImageId }, harnesses: {}, loop: () => ({ slowest: { overMs: 60_000, p99Ms: 3, maxMs: 40, busy: 0.05 }, minutes: 5 }),
  backupStatus: async () => "missing", login: async () => ({ provider: "openai", modelId: "gpt-6-astra", credential: null, offered: [], refresh: { ok: true } }),
  certificate: async () => ({ kind: "none" }), githubToken: async () => ({ kind: "none" }),
  tailnet: async () => parseTailscaleStatus(JSON.stringify({ Self: null, Peer: {} })),
}).then((r) => r.checks.find((c) => c.node === null && c.name === "unreviewed-prs")!);

test("a builder's second pull request, opened while its first is under review, is reviewed once the first lands, after the builder rebases it, and the builder stays open meanwhile", async (t) => {
  const f = fixture(t, { repo: "acme/shop", autoReview: { mode: "land", enabledBy: "nLAPTOP" } });
  const loop = await autoReviewing(f);
  const first = f.review();
  const second = secondPr(f);
  await loop.auto(f.registry.threads.thread(f.builder)!, second);
  await loop.poll();
  assert.equal(f.review().id, first.id, "the review of #7 runs on, and #8 waits behind it");
  assert.equal(f.registry.threads.attention(f.builder) === "decision", false, "a pull request that waits on a running review needs no one");

  // #7 merging moves the base, which #8 now conflicts with.
  github8(f, { conflict: true });
  f.reply(first.reviewer, verdict(first, {}));
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "landed", commit: merged });
  assert.equal(f.review().id, first.id, "no review of #8 starts while GitHub says it conflicts");
  assert.deepEqual(f.statuses(), ["active", "archived"], "the builder stays open with #8 open, and #7's reviewer is archived");
  watchRead(f, 7, { state: "merged" });
  watchRead(f, 8, { conflict: true });
  assert.deepEqual(threadStage(f.registry, f.builder, f.now).phase, { kind: "reviewing", why: "PR #8 waits for its review: it conflicts with its base, so its review starts once the builder rebases it" });

  github8(f, { conflict: false }, "3".repeat(40));
  watchRead(f, 8, { conflict: false });
  await loop.poll();
  assert.equal(f.review().id, first.id, "a start GitHub refused is tried again a PR watch interval later");
  f.tick(prWatchMs);
  await loop.poll();
  const next = f.review();
  assert.equal(next.pr.number, 8, "the rebased #8 gets its review on its own");
  assert.deepEqual([next.auto, next.land, next.rounds[0]!.head], [true, { requestedBy: "nLAPTOP", fromProject: true }, "3".repeat(40)]);
  await loop.poll();
  f.reply(next.reviewer, verdict(next, {}));
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "landed", commit: merged });
  assert.deepEqual(f.statuses(), ["archived", "archived"], "with nothing left open, the builder is archived once #8 lands");
});

test("a builder in a turn as its review lands, which opens another pull request in that turn, stays open once the turn ends", async (t) => {
  const f = fixture(t, { repo: "acme/shop", autoReview: { mode: "land", enabledBy: "nLAPTOP" } });
  const loop = await autoReviewing(f);
  f.registry.threads.recordActivity(f.builder, { agent: f.now, agentTurnRunning: true });
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.equal(f.review().phase.kind, "landed");
  secondPr(f);
  f.tick(60_000);
  f.registry.threads.recordActivity(f.builder, { agent: f.now, agentTurnRunning: false });
  f.tick(1_000);
  workerRead(f, [{ kind: "reply", at: f.now, text: "Opened #8." }], []);
  await loop.poll();
  assert.equal(f.registry.threads.thread(f.builder)!.status, "active", "its open #8 keeps it");
  assert.equal(f.review().pr.number, 8, "and #8 gets its review");
});

test("an open pull request on an archived builder, as one archived before this change, is named in its attention, the inbox, items and doctor, and is reviewed once the builder is unarchived", async (t) => {
  const f = fixture(t, { repo: "acme/shop", autoReview: { mode: "land", enabledBy: "nLAPTOP" } });
  const loop = await autoReviewing(f);
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.statuses(), ["archived", "archived"], "with only #7 open, its landing archives the builder");
  // As the loop before this change left a builder: archived with its next pull request open and unreviewed.
  secondPr(f);
  const why = "its thread is archived, so no review of it starts. Unarchive the thread, and its review starts on its own";
  assert.equal(f.registry.threads.attention(f.builder), "decision");
  const thread = f.registry.threads.thread(f.builder)!;
  assert.deepEqual(personNeeds(f.registry, thread, f.now).map((n) => n.kind === "unreviewed" ? [n.pr, n.why] : n.kind), [[8, why]], "the inbox shows it");
  assert.deepEqual(threadStage(f.registry, f.builder, f.now).phase, { kind: "held", why: `PR #8 has no review, as ${why}` }, "nexus items shows it");
  const doctor = await doctorOf(f);
  assert.deepEqual([doctor.status, doctor.text], ["warn", `pull request #8 of ${f.builder} (th-builder) is open, and ${why}`]);
  await loop.poll();
  assert.equal(f.review().pr.number, 7, "nothing reviews it while its builder is archived");

  f.registry.threads.setThreadStatus(f.builder, "active");
  assert.equal(f.registry.threads.attention(f.builder), null);
  await loop.poll();
  assert.equal(f.review().pr.number, 8, "unarchived, it gets its review on its own");
  assert.equal((await doctorOf(f)).status, "ok");
});

test("a second pull request waits behind its builder's approved review, which only the person lands, and starts once they land it", async (t) => {
  const f = fixture(t, { repo: "acme/shop", autoReview: { mode: "review", enabledBy: "nLAPTOP" } });
  const loop = await autoReviewing(f);
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.equal(f.review().phase.kind, "approved");
  secondPr(f);
  await loop.poll();
  assert.deepEqual([f.review().pr.number, f.review().phase.kind], [7, "approved"], "the approval is not replaced");
  assert.match(threadStage(f.registry, f.builder, f.now).phase.why, /approved/);
  loop.land(f.builder, "nLAPTOP");
  await loop.poll();
  assert.equal(f.review().pr.number, 8);
  assert.deepEqual(f.registry.threads.thread(f.builder)!.status, "active");
});

test("an owed review's start gives way to a review of its pull request the person saved while it read GitHub", async (t) => {
  const f = fixture(t, { repo: "acme/shop", autoReview: { mode: "land", enabledBy: "nLAPTOP" } });
  const loop = await autoReviewing(f);
  secondPr(f, { conflict: true });
  github8(f, { conflict: true });
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.equal(f.review().pr.number, 7, "#8 waits while GitHub says it conflicts");
  watchRead(f, 7, { state: "merged" });
  watchRead(f, 8, { conflict: false });
  github8(f, { conflict: false });
  f.tick(prWatchMs);
  const hold = f.holdPolls();
  const pass = loop.poll();
  await hold.entered;
  const cancelled: Review = { ...f.review(), id: "rv-person", pr: { ...f.review().pr, number: 8 }, phase: { kind: "cancelled", who: "person", by: "nLAPTOP" } };
  f.registry.reviews.saveReview(cancelled);
  hold.release();
  await pass;
  assert.equal(f.review().id, "rv-person", "the person's review of #8 stays as they left it");
});

test("a pull request the PR watch links while the loop reads whether the person wrote to a landed builder keeps the builder open", async (t) => {
  let link = () => {};
  const f = fixture(t, { repo: "acme/shop", autoReview: { mode: "land", enabledBy: "nLAPTOP" }, personWrote: () => async () => { link(); return false; } });
  const loop = await autoReviewing(f);
  f.registry.threads.recordActivity(f.builder, { agent: f.now, agentTurnRunning: true });
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.equal(f.review().phase.kind, "landed");
  link = () => { secondPr(f); };
  f.tick(60_000);
  f.registry.threads.recordActivity(f.builder, { agent: f.now, agentTurnRunning: false });
  f.tick(1_000);
  workerRead(f, [{ kind: "reply", at: f.now, text: "Opened #8." }], []);
  await loop.poll();
  assert.equal(f.registry.threads.thread(f.builder)!.status, "active");
});

test("a builder whose earlier pull request the PR watch has not seen merge is archived as its last one lands", async (t) => {
  const f = fixture(t, { repo: "acme/shop", autoReview: { mode: "land", enabledBy: "nLAPTOP" } });
  const loop = await autoReviewing(f);
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  secondPr(f);
  await loop.poll();
  await loop.poll();
  const second = f.review();
  assert.equal(second.pr.number, 8);
  f.reply(second.reviewer, verdict(second, {}));
  await loop.poll();
  assert.equal(f.review().phase.kind, "landed");
  assert.equal(f.registry.prWatches.prWatch(f.builder)!.links.find((l) => l.pr.number === 7)!.pr.state, "open", "the PR watch has not read #7's merge");
  assert.equal(f.registry.threads.thread(f.builder)!.status, "archived", "GitHub says #7 merged, so nothing keeps the builder");
});

test("a project edit, and another thread's review of the same pull request, recompute what a thread is owed", (t) => {
  const f = fixture(t, { workerBuilder: false });
  assert.equal(f.registry.threads.attention(f.builder), null, "no auto-review, so nothing is owed");
  f.registry.projects.editProject(f.registry.threads.thread(f.builder)!.project, (p) => ({ ...p, autoReview: { mode: "land", enabledBy: "nLAPTOP" } }));
  assert.equal(f.registry.threads.attention(f.builder), "decision", "turning auto-review on owes #7 a review no reviewer can give");
  const other = f.add("th-other", true);
  f.registry.reviews.saveReview(testReview({ id: "rv-other", builder: other, pr: { ...testReview().pr, repo: f.pr.repo, number: f.pr.number } }));
  assert.equal(f.registry.threads.attention(f.builder), null, "#7 got its review from the thread beside it");
});

test("a pull request the PR watch links while a landing asks GitHub about the builder's others keeps the builder open", async (t) => {
  let asked = () => {};
  const f = fixture(t, { repo: "acme/shop", autoReview: { mode: "land", enabledBy: "nLAPTOP" }, personWrote: () => async () => { asked(); return false; } });
  const loop = await autoReviewing(f);
  secondPr(f);
  github8(f, { state: "closed" });
  f.registry.threads.recordActivity(f.builder, { agent: f.now, agentTurnRunning: true });
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.equal(f.review().phase.kind, "landed");
  const holding = Promise.withResolvers<ReturnType<typeof f.holdPolls>>();
  asked = () => { holding.resolve(f.holdPolls()); };
  f.tick(60_000);
  f.registry.threads.recordActivity(f.builder, { agent: f.now, agentTurnRunning: false });
  f.tick(1_000);
  workerRead(f, [{ kind: "reply", at: f.now, text: "Opened #9." }], []);
  const pass = loop.poll();
  const hold = await holding.promise;
  await hold.entered;
  const nine = testPr({ repo: f.pr.repo, number: 9, title: "Name the constant" });
  f.others.set(9, { pr: { ...nine }, detail: { head: "9".repeat(40), branch: "name", base: "main", body: "Names it.", mergeCommit: null }, failures: [], comments: [] });
  watchRead(f, 9, {});
  hold.release();
  await pass;
  assert.equal(f.registry.threads.thread(f.builder)!.status, "active", "#9, linked while GitHub was asked about the closed #8, keeps the builder");
});

test("a landing whose read of the builder's other pull request fails is stepped again, and archives the builder once GitHub answers", async (t) => {
  const f = fixture(t, { repo: "acme/shop", autoReview: { mode: "land", enabledBy: "nLAPTOP" } });
  const loop = await autoReviewing(f);
  watchRead(f, 8, {});
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.equal(f.registry.threads.thread(f.builder)!.status, "active", "GitHub did not answer about #8");
  assert.notEqual(f.review().phase.kind, "landed", "so the landing is not saved yet");
  f.others.set(8, { pr: testPr({ repo: f.pr.repo, number: 8, title: "Trim the cache", state: "closed" }), detail: { head: head2, branch: "trim", base: "main", body: "", mergeCommit: null }, failures: [], comments: [] });
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "landed", commit: merged });
  assert.equal(f.registry.threads.thread(f.builder)!.status, "archived", "#8 is closed, so nothing keeps the builder");
});

test("a queued pull request the PR watch last read conflicting, and reads no more past its comment cap, is reviewed once GitHub says it merges cleanly", async (t) => {
  const f = fixture(t, { repo: "acme/shop", autoReview: { mode: "land", enabledBy: "nLAPTOP" } });
  const loop = await autoReviewing(f);
  secondPr(f, { conflict: true });
  f.registry.prWatches.savePrWatch(f.builder, { ...f.registry.prWatches.prWatch(f.builder)!, commentWakes: commentCap });
  github8(f, { conflict: true });
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.equal(f.review().pr.number, 7, "#8 conflicts, so its review waits");
  github8(f, { conflict: false }, "3".repeat(40));
  f.tick(prWatchMs);
  await loop.poll();
  assert.equal(f.registry.prWatches.prWatch(f.builder)!.links.find((l) => l.pr.number === 8)!.pr.conflict, true, "the stopped watch still shows #8 conflicting");
  assert.deepEqual([f.review().pr.number, f.review().rounds[0]!.head], [8, "3".repeat(40)], "the loop asked GitHub itself, and #8 gets its review");
});

test("behind a stopped PR watch, a queued pull request that closed does not hold back the rebased one after it", async (t) => {
  const f = fixture(t, { repo: "acme/shop", autoReview: { mode: "land", enabledBy: "nLAPTOP" } });
  const loop = await autoReviewing(f);
  secondPr(f, { conflict: true });
  const nine = testPr({ repo: f.pr.repo, number: 9, title: "Name the constant", conflict: true });
  f.others.set(9, { pr: { ...nine }, detail: { head: "9".repeat(40), branch: "name", base: "main", body: "Names it.\n\nNot checked live: the cache under real traffic.", mergeCommit: null }, failures: [], comments: [] });
  watchRead(f, 9, { conflict: true });
  f.registry.prWatches.savePrWatch(f.builder, { ...f.registry.prWatches.prWatch(f.builder)!, commentWakes: commentCap });
  github8(f, { conflict: true });
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.equal(f.review().pr.number, 7, "#8 and #9 both conflict, so neither starts");
  github8(f, { state: "closed" });
  f.others.set(9, { ...f.others.get(9)!, pr: { ...f.others.get(9)!.pr, conflict: false } });
  f.tick(prWatchMs);
  await loop.poll();
  assert.equal(f.registry.prWatches.prWatch(f.builder)!.links.find((l) => l.pr.number === 8)!.pr.state, "open", "the stopped watch still shows #8 open");
  assert.equal(f.review().pr.number, 9, "#9 gets its review though #8 is first in line");
});

test("behind a stopped PR watch, a queued pull request that closed does not hold back a clean one after it", async (t) => {
  const f = fixture(t, { repo: "acme/shop", autoReview: { mode: "land", enabledBy: "nLAPTOP" } });
  const loop = await autoReviewing(f);
  secondPr(f);
  const nine = testPr({ repo: f.pr.repo, number: 9, title: "Name the constant" });
  f.others.set(9, { pr: { ...nine }, detail: { head: "9".repeat(40), branch: "name", base: "main", body: "Names it.\n\nNot checked live: the cache under real traffic.", mergeCommit: null }, failures: [], comments: [] });
  watchRead(f, 9, {});
  f.registry.prWatches.savePrWatch(f.builder, { ...f.registry.prWatches.prWatch(f.builder)!, commentWakes: commentCap });
  github8(f, { state: "closed" });
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.equal(f.registry.prWatches.prWatch(f.builder)!.links.find((l) => l.pr.number === 8)!.pr.state, "open", "the stopped watch still shows #8 open and clean");
  assert.equal(f.review().pr.number, 9, "#9 gets its review though #8 is first in line");
});

test("on a shared install a project's own review and an owed one start none, while the person's starts", async (t) => {
  for (const people of [solo, peopleOf({ "alice@example.com": "admin" })]) {
    const f = fixture(t, { people, autoReview: { mode: "review", enabledBy: "nLAPTOP" } });
    const loop = f.loop();
    await loop.poll();
    if (!people.shared) {
      assert.notEqual(f.registry.reviews.review(f.builder), null, "a solo install starts the review the project owes on its own");
      continue;
    }
    await loop.auto(f.registry.threads.thread(f.builder)!, f.pr);
    f.tick(prWatchMs);
    await loop.poll();
    assert.equal(f.registry.reviews.review(f.builder), null, "no review started on its own");
    assert.deepEqual(f.logged.filter((line) => /review/.test(line)), [], "nothing is logged as a review that will be tried again");
    await loop.start(f.builder, { land: null });
    assert.equal(f.review().auto, false, "the person's start is recorded");
  }
});

test("on a shared install a review's check whose pylon waits in its node's line says why in the line's words, has no deadline there, and its deadline counts from when it leaves the line", async (t) => {
  const f = fixture(t, sharedReview);
  f.check = { kind: "waiting", inLine };
  const loop = await reviewing(f);
  assert.equal(checkBeside(f.review()), `, .nexus/check waits to start: ${inLine}`);
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.equal(f.review().phase.kind, "checking");
  f.tick(90 * 60_000);
  await loop.poll();
  assert.equal(f.review().phase.kind, "checking", "time in line counts toward no deadline");
  f.forgetChecks();
  f.check = { kind: "running" };
  await loop.poll();
  await loop.poll();
  assert.equal(f.checkThreads.length, 2, "a run that gave no verdict starts again in a fresh check thread, which has room now");
  f.tick(59 * 60_000);
  await loop.poll();
  assert.equal(f.review().phase.kind, "checking", "the deadline counts from when the pylon left the line");
  f.tick(2 * 60_000);
  await loop.poll();
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [`.nexus/check gave no verdict within 60 minutes at ${head1}.`] });
});

/** A shared review whose check runs on the real gate, with the planner's ways to hold its check pylon's boot as loop.ts records them. */
async function sharedCheck(t: import("node:test").TestContext) {
  const f = fixture(t, { ...sharedReview, gate: true });
  const loop = await reviewing(f);
  const thread = f.checkThreads.at(-1)!;
  const { pylonId } = f.registry.threads.thread(thread)!;
  const hold = (as: "cap" | "memory" | null, why: string | null) => {
    f.registry.placement.holdFor(pylonId, node, as);
    f.registry.threads.holdBoot(pylonId, thread, why);
  };
  const approve = async () => {
    f.reply(f.review().reviewer, verdict(f.review(), {}));
    await loop.poll();
    assert.equal(f.review().phase.kind, "checking");
  };
  return { f, loop, hold, approve };
}

test("on a shared install a review's check held for its owner's cap shows the cap's reason, is not handed to the person for the wait, and its 60 minutes count from when the cap frees", async (t) => {
  const { f, loop, hold, approve } = await sharedCheck(t);
  hold("cap", capped);
  await loop.poll();
  assert.equal(checkBeside(f.review()), `, .nexus/check waits to start: ${capped}`);
  await approve();
  f.tick(90 * 60_000);
  await loop.poll();
  assert.equal(f.review().phase.kind, "checking", "time held for the cap counts toward no deadline");
  hold(null, null);
  await loop.poll();
  f.tick(59 * 60_000);
  await loop.poll();
  assert.equal(f.review().phase.kind, "checking", "the 60 minutes count from when the cap freed");
  f.tick(2 * 60_000);
  await loop.poll();
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [`.nexus/check gave no verdict within 60 minutes at ${head1}.`] });
});

test("on a shared install a review's check whose boot is held for neither memory nor its owner's cap gets its 60 minutes", async (t) => {
  const { f, loop, hold, approve } = await sharedCheck(t);
  hold(null, "the spawn has yet to boot it");
  await loop.poll();
  assert.equal(checkBeside(f.review()), `, .nexus/check running at ${head1.slice(0, 12)} in check thread ${f.checkThreads[0]}`);
  await approve();
  f.tick(61 * 60_000);
  await loop.poll();
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [`.nexus/check gave no verdict within 60 minutes at ${head1}.`] });
});

test("on a shared install a live check whose verify pylon waits in its node's line says why in the line's words", async (t) => {
  const f = fixture(t, sharedReview);
  f.verifies = true;
  f.live = { kind: "waiting", inLine };
  const loop = await approved(f, null);
  await loop.poll();
  assert.equal(f.review().phase.kind, "verifying");
  assert.equal(liveNote(f.review()), `live check waiting to start its verify pylon: ${inLine}`);
  f.tick(90 * 60_000);
  await loop.poll();
  assert.equal(f.review().phase.kind, "verifying", "time in line counts toward no deadline");
  f.live = { kind: "running" };
  await loop.poll();
  assert.match(liveNote(f.review()) ?? "", /^live check running \.nexus\/verify/);
  f.tick(59 * 60_000);
  await loop.poll();
  assert.equal(f.review().phase.kind, "verifying", "the deadline counts from when the pylon left the line");
  f.tick(2 * 60_000);
  await loop.poll();
  assert.equal(f.review().phase.kind, "needs-person");
  assert.match(reviewSaidText(f.review()), /needs you: The live check gave no verdict within 60 minutes/);
});

test("on a shared install no review's start waits behind another review's gate pylon, since the planner's line orders every start", async (t) => {
  const f = fixture(t, sharedReview);
  f.checkRoom = false;
  const loop = await reviewing(f);
  assert.match(checkBeside(f.review()), /\.nexus\/check waits to start: /, "a check that waited for room before the line took review starts");
  const other = f.add("th-builder-2", true);
  const pr = { ...f.pr, number: 8, url: "https://github.com/ramtinJ95/nexus/pull/8" };
  f.registry.prWatches.savePrWatch(other, { links: [{ pr, seen: [], failed: false }], commentWakes: 0, pending: null, error: null });
  f.others.set(8, { ...f.snapshot, pr: { ...pr }, detail: { ...f.snapshot.detail, head: head2, branch: "th-builder-2" } });
  await loop.start(other, { land: null });
  await loop.poll();
  assert.doesNotMatch(reviewSaidText(reviewOf(f, other)), /waits for th-builder:/);
  assert.match(checkBeside(reviewOf(f, other)), /\.nexus\/check waits to start: /, "the later review's check tried its own start");
});

test("on a shared install a reviewer start refused for a reason other than room goes to the person at once", async (t) => {
  const f = fixture(t, sharedReview);
  f.refuseStart = () => "branch feature does not exist on the remote of project nexus";
  await reviewing(f);
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [`The reviewer thread ${f.review().reviewer} did not start: branch feature does not exist on the remote of project nexus.`] });
});
