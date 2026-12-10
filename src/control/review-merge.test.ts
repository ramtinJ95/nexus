import { solo } from "./people.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import type { TailnetNodeId } from "../foundation/ids.ts";
import type { ProjectId } from "../foundation/ids.ts";
import { landing } from "./dashboard/cards.ts";
import { phaseNote, reviewSaid, roundNote } from "./wording.ts";
import { ended, humanLabel, roundsSpent } from "./review-model.ts";
import type { Review } from "../contract/reviews.ts";
import { githubChecksMs } from "./review-merge.ts";
import { prWatchMs } from "./pr-watch-model.ts";
import { tempDir, until, watch } from "../test-support/kit.ts";
import { testReview } from "../test-support/registry-kit.ts";
import { reviewerCaller } from "./agent-protocol.ts";
import { node, head1, head2, merged, tempDb, previous, fixture, shown, workerRead, archive, verdict, answers, serious, healthy, released, reviewing, autoReviewing, changesAsked, approved, merged2, secondBuilder, conflicting, rebased, unshownChange, reservedHolds, pushed, silent, imageHold, dockerfile, holdQuestions, yolo, capped } from "./review-kit.ts";

test("a landing under the policy merges the approved head, deploys it and waits for every service to be healthy", async (t) => {
  const dir = await tempDir("nexus-review-", t);
  const path = join(dir, "registry.db");
  const f = fixture(t, { path });
  released(f, previous);
  await approved(f, "nLAPTOP");
  assert.deepEqual(f.merges, [head1]);
  assert.equal(f.review().phase.kind, "deploying");
  assert.equal(f.registry.releases.desiredRelease()?.commit, merged);
  assert.match(f.registry.releases.desiredRelease()!.requestedBy, /^nexus review rv-/);

  f.registry.close();
  const g = fixture(t, { path });
  g.snapshot = { ...g.snapshot, pr: { ...g.snapshot.pr, state: "merged" }, detail: { ...g.snapshot.detail, mergeCommit: merged } };
  const restarted = g.loop();
  await restarted.poll();
  assert.equal(g.review().phase.kind, "deploying", "a restart, such as the deploy's own, waits on without merging or deploying again");
  assert.deepEqual(g.merges, []);
  for (const role of ["control", "probe"] as const) g.registry.releases.reportRelease({ node, role, commit: merged, target: merged, state: "healthy", reason: null, observedAt: Date.now() });
  await restarted.poll();
  assert.deepEqual(g.review().phase, { kind: "landed", commit: merged });
  assert.equal(g.registry.releases.desiredRelease()?.commit, merged);
});

test("a landing into a branch other than the release branch merges and lands with no deploy", async (t) => {
  const f = fixture(t);
  released(f, previous);
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, base: "multiplayer" } };
  await approved(f, "nLAPTOP");
  assert.deepEqual(f.merges, [head1]);
  assert.deepEqual(f.review().phase, { kind: "landed", commit: merged });
  assert.deepEqual(f.registry.releases.desiredRelease(), { commit: previous, requestedBy: "person", requestedAt: 1 });
});

test("a landing follows the configured release branch: into it deploys, into main does not", async (t) => {
  const into = async (base: string) => {
    const f = fixture(t, { releaseBranch: "multiplayer" });
    released(f, previous);
    f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, base } };
    await approved(f, "nLAPTOP");
    assert.deepEqual(f.merges, [head1]);
    return f;
  };
  const release = await into("multiplayer");
  assert.equal(release.review().phase.kind, "deploying");
  assert.equal(release.registry.releases.desiredRelease()?.commit, merged);
  const main = await into("main");
  assert.deepEqual(main.review().phase, { kind: "landed", commit: merged });
  assert.deepEqual(main.registry.releases.desiredRelease(), { commit: previous, requestedBy: "person", requestedAt: 1 });
});

test("a deploy that fails rolls back to the previous release and tells the person what still needs reverting", async (t) => {
  const f = fixture(t);
  released(f, previous);
  const loop = await approved(f, "nLAPTOP");
  f.registry.releases.reportRelease({ node, role: "control", commit: previous, target: merged, state: "rolled-back", reason: "health check failed", observedAt: Date.now() });
  await loop.poll();
  assert.equal(f.registry.releases.desiredRelease()?.commit, previous);
  assert.equal(f.review().phase.kind, "rolling-back", "a rollback is not claimed until the fleet reports it healthy");
  for (const role of ["control", "probe"] as const) f.registry.releases.reportRelease({ node, role, commit: previous, target: previous, state: "healthy", reason: null, observedAt: Date.now() });
  await loop.poll();
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [
    `The deploy of ${merged} failed: node control rolled-back (health check failed).`,
    `Rolled back to the previous release, ${previous}, which every service reports healthy.`,
    `${merged} is still on main. Revert it before the next deploy only if it caused the failure: a deploy that failed before the release ran, as when the deployer could not reach the control plane, needs no revert.`,
  ] });
  assert.throws(() => loop.land(f.builder, "nLAPTOP"), /already merged/, "a merged review cannot land again");
});

test("another repository's PR merges without a deploy", async (t) => {
  const f = fixture(t, { repo: "acme/shop" });
  await approved(f, "nLAPTOP");
  assert.deepEqual(f.review().phase, { kind: "landed", commit: merged });
  assert.equal(f.registry.releases.desiredRelease(), null);
});

test("landings deploy one at a time: the second merges once the first is healthy, and rolls back to the first's commit", async (t) => {
  const f = fixture(t);
  released(f, previous);
  const loop = f.loop();
  await loop.start(f.builder, { land: "nLAPTOP" });
  const second = await secondBuilder(f, loop);
  await loop.poll();
  await loop.poll();
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  f.reply(f.registry.reviews.review(second)!.reviewer, verdict(f.registry.reviews.review(second)!, {}));
  await loop.poll();
  assert.deepEqual(f.merges, [head1], "the second waits before it merges, so main gains one undeployed commit at a time");
  assert.equal(f.registry.releases.desiredRelease()?.commit, merged);
  assert.equal(f.review().phase.kind, "deploying");
  assert.deepEqual(f.registry.reviews.review(second)!.phase, { kind: "merging", authorized: null, waiting: `${f.review().id} deploys` });
  assert.equal(phaseNote(f.registry.reviews.review(second)!), `, waiting while ${f.review().id} deploys`);

  healthy(f, merged);
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "landed", commit: merged });
  assert.deepEqual(f.merges, [head1, head2]);
  assert.equal(f.registry.releases.desiredRelease()?.commit, merged2);
  assert.deepEqual(f.registry.reviews.review(second)!.phase, { kind: "deploying", commit: merged2, previous: merged, requested: true, deadline: (f.registry.reviews.review(second)!.phase as { deadline: number }).deadline });

  f.registry.releases.reportRelease({ node, role: "control", commit: merged, target: merged2, state: "rolled-back", reason: "health check failed", observedAt: Date.now() });
  await loop.poll();
  assert.equal(f.registry.releases.desiredRelease()?.commit, merged, "the rollback goes to the first landing's commit, which was healthy");
  healthy(f, merged);
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "landed", commit: merged });
  assert.deepEqual((f.registry.reviews.review(second)!.phase as { reasons: string[] }).reasons, [
    `The deploy of ${merged2} failed: node control rolled-back (health check failed).`,
    `Rolled back to the previous release, ${merged}, which every service reports healthy.`,
    `${merged2} is still on main. Revert it before the next deploy only if it caused the failure: a deploy that failed before the release ran, as when the deployer could not reach the control plane, needs no revert.`,
  ]);
});

test("a landing waits to merge while the control plane drains for a deploy, and while another landing rolls back", async (t) => {
  const f = fixture(t);
  released(f, previous);
  f.registry.releases.setDrain({ commit: previous, expiresAt: Date.now() + 60_000 });
  const loop = await approved(f, "nLAPTOP");
  assert.deepEqual(f.merges, []);
  assert.deepEqual(f.review().phase, { kind: "merging", authorized: null, waiting: "a deploy drains the control plane" });
  f.registry.releases.setDrain(null);
  const second = await secondBuilder(f, loop);
  await loop.poll();
  await loop.poll();
  f.reply(f.registry.reviews.review(second)!.reviewer, verdict(f.registry.reviews.review(second)!, {}));
  await loop.poll();
  assert.deepEqual(f.merges, [head1], "the second waits for the first, which merged once the drain ended");
  f.registry.releases.reportRelease({ node, role: "control", commit: previous, target: merged, state: "rolled-back", reason: "health check failed", observedAt: Date.now() });
  await loop.poll();
  assert.equal(f.review().phase.kind, "rolling-back");
  assert.deepEqual(f.registry.reviews.review(second)!.phase, { kind: "merging", authorized: null, waiting: `${f.review().id} rolls back` });
  healthy(f, previous);
  await loop.poll();
  assert.equal(f.review().phase.kind, "needs-person");
  assert.deepEqual(f.merges, [head1, head2]);
  assert.equal((f.registry.reviews.review(second)!.phase as { previous: string }).previous, previous);
});

test("a landing waits to merge while the desired release is not healthy everywhere, as after a failed deploy with nothing to roll back to", async (t) => {
  const f = fixture(t);
  const loop = f.loop();
  await loop.start(f.builder, { land: "nLAPTOP" });
  const second = await secondBuilder(f, loop);
  await loop.poll();
  await loop.poll();
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  f.reply(f.registry.reviews.review(second)!.reviewer, verdict(f.registry.reviews.review(second)!, {}));
  await loop.poll();
  f.registry.releases.reportRelease({ node, role: "control", commit: null, target: merged, state: "failed", reason: "health check failed", observedAt: Date.now() });
  await loop.poll();
  assert.equal(f.review().phase.kind, "needs-person");
  assert.deepEqual(f.merges, [head1], "the failed release is still desired, so it must not become the second's rollback target");
  assert.deepEqual(f.registry.reviews.review(second)!.phase, { kind: "merging", authorized: null, waiting: `not every service reports ${merged.slice(0, 12)} healthy` });
  released(f, previous);
  await loop.poll();
  assert.deepEqual(f.merges, [head1, head2]);
  assert.equal((f.registry.reviews.review(second)!.phase as { previous: string }).previous, previous);
});

const manual = "c".repeat(40);

/** The person's `nexus deploy`, whose route sets the desired release unless a deploy drains. */
const deployByHand = (f: ReturnType<typeof fixture>) => f.registry.releases.setDesiredRelease({ commit: manual, requestedBy: "nLAPTOP", requestedAt: Date.now() });

test("a release the person deploys while a landing merges is not its rollback target: a failed deploy rolls back to the release the turn was taken at", async (t) => {
  const f = fixture(t);
  released(f, previous);
  f.mergeAnswer = () => {
    deployByHand(f);
    return { kind: "merged", commit: merged };
  };
  const loop = await approved(f, "nLAPTOP");
  assert.equal((f.review().phase as { previous: string }).previous, previous, "the rollback target was healthy when the landing took its turn");
  assert.equal(f.registry.releases.desiredRelease()?.commit, merged);
  f.registry.releases.reportRelease({ node, role: "control", commit: previous, target: merged, state: "rolled-back", reason: "health check failed", observedAt: Date.now() });
  await loop.poll();
  assert.equal(f.review().phase.kind, "rolling-back");
  assert.equal(f.registry.releases.desiredRelease()?.commit, previous, "never the release that has not run");
});

test("a release the person deploys after a landing took its turn gives the turn back, and the landing merges once that release is healthy, with it as the rollback target", async (t) => {
  const f = fixture(t);
  released(f, previous);
  // The deploy arrives between the step that saved the turn and the step that merges.
  f.onPoll = () => {
    const phase = f.registry.reviews.review(f.builder)?.phase;
    if (phase?.kind === "merging" && phase.authorized !== null && f.registry.releases.desiredRelease()?.commit === previous) deployByHand(f);
  };
  const loop = await approved(f, "nLAPTOP");
  assert.deepEqual(f.merges, [], "its merge would replace a release that has not run yet");
  assert.deepEqual(f.review().phase, { kind: "merging", authorized: null, waiting: `not every service reports ${manual.slice(0, 12)} healthy` });
  healthy(f, manual);
  await loop.poll();
  assert.deepEqual(f.merges, [head1]);
  assert.equal((f.review().phase as { previous: string }).previous, manual);
});

test("a turn saved before Nexus recorded the release it was taken at rolls back to the desired release", async (t) => {
  const f = fixture(t);
  released(f, previous);
  f.mergeAnswer = () => { throw new Error("connection reset"); };
  const loop = await approved(f, "nLAPTOP");
  assert.deepEqual(f.review().phase, { kind: "merging", authorized: head1, previous });
  f.registry.reviews.saveReview({ ...f.review(), phase: { kind: "merging", authorized: head1 } }, []);
  released(f, manual);
  f.mergeAnswer = () => ({ kind: "merged", commit: merged });
  await loop.poll();
  assert.deepEqual(f.merges, [head1, head1], "a turn without the release it was taken at is not given back");
  assert.equal((f.review().phase as { previous: string }).previous, manual);
});

test("a review that lands archives its builder and reviewer, once, whether its PR deploys or not", async (t) => {
  for (const repo of ["ramtinJ95/nexus", "acme/shop"]) {
    const f = fixture(t, { repo });
    released(f, previous);
    const loop = await approved(f, "nLAPTOP");
    if (repo === "ramtinJ95/nexus") {
      assert.equal(f.review().phase.kind, "deploying");
      assert.deepEqual(f.statuses(), ["active", "active"], "a landing that still deploys archives nothing");
      for (const role of ["control", "probe"] as const) f.registry.releases.reportRelease({ node, role, commit: merged, target: merged, state: "healthy", reason: null, observedAt: Date.now() });
      await loop.poll();
    }
    assert.deepEqual(f.review().phase, { kind: "landed", commit: merged });
    assert.deepEqual(f.statuses(), ["archived", "archived"], `${repo}: both threads are archived once the review lands`);
    assert.deepEqual(f.woken, [f.builder, f.review().reviewer], "the planner hears of each archive, so their pylons pause");
    f.registry.threads.setThreadStatus(f.builder, "active");
    await loop.poll();
    assert.deepEqual(f.statuses(), ["active", "archived"], "a landed builder the person unarchives stays open");
  }
});

test("a landing whose save fails archives nothing, so a release that supersedes it before the retry leaves both threads open", async (t) => {
  const f = fixture(t);
  released(f, previous);
  const loop = await approved(f, "nLAPTOP");
  const save = f.registry.reviews.saveReview;
  f.registry.reviews.saveReview = (review, archive, read) => {
    if (review.phase.kind === "landed") throw new Error("disk I/O error");
    return save(review, archive, read);
  };
  for (const role of ["control", "probe"] as const) f.registry.releases.reportRelease({ node, role, commit: merged, target: merged, state: "healthy", reason: null, observedAt: Date.now() });
  await loop.poll();
  assert.equal(f.review().phase.kind, "deploying");
  assert.deepEqual(f.statuses(), ["active", "active"], "no thread is archived while the landing is unsaved");
  f.registry.reviews.saveReview = save;
  f.registry.releases.setDesiredRelease({ commit: "n".repeat(40), requestedBy: "person", requestedAt: 2 });
  await loop.poll();
  assert.equal(f.review().phase.kind, "needs-person");
  assert.deepEqual(f.statuses(), ["active", "active"]);
  assert.deepEqual(f.woken, []);
});

test("a review held for the person, or one that stops at approval, archives nothing", async (t) => {
  const held = fixture(t);
  held.files = [{ path: "images/pylon/Dockerfile", previous: null, patch: "@@ -1 +1 @@\n-FROM a\n+FROM b" }];
  await approved(held, "nLAPTOP");
  assert.equal(held.review().phase.kind, "needs-person");
  assert.deepEqual(held.merges, []);
  assert.deepEqual(held.statuses(), ["active", "active"], "a landing the policy holds");

  const rolledBack = fixture(t);
  released(rolledBack, previous);
  const loop = await approved(rolledBack, "nLAPTOP");
  rolledBack.registry.releases.reportRelease({ node, role: "control", commit: previous, target: merged, state: "failed", reason: "unit failed", observedAt: Date.now() });
  await loop.poll();
  for (const role of ["control", "probe"] as const) rolledBack.registry.releases.reportRelease({ node, role, commit: previous, target: previous, state: "healthy", reason: null, observedAt: Date.now() });
  await loop.poll();
  assert.equal(rolledBack.review().phase.kind, "needs-person");
  assert.deepEqual(rolledBack.statuses(), ["active", "active"], "a merge whose deploy rolled back");

  const approval = fixture(t);
  await approved(approval, null);
  assert.equal(approval.review().phase.kind, "approved");
  assert.deepEqual(approval.statuses(), ["active", "active"], "a review without a landing");
  assert.deepEqual([...held.woken, ...rolledBack.woken, ...approval.woken], []);
});

test("a builder in a turn as its review lands, as one answering the approval's notes, is archived once that turn ends, and no holds question stays open", async (t) => {
  const f = fixture(t, { autoReview: { mode: "yolo", enabledBy: "nLAPTOP" } });
  released(f, previous);
  f.files = [{ path: "images/pylon/Dockerfile", previous: null, patch: "@@ -1 +1 @@\n-FROM a\n+FROM b" }];
  const loop = await autoReviewing(f);
  workerRead(f, [{ kind: "reply", at: f.now, text: "Opened #7." }, { kind: "prompt", at: f.now + 1, text: "Keep the cache small", from: "person" }], []);
  f.tick(1_000);
  f.reply(f.review().reviewer, verdict(f.review(), { findings: [{ id: "N1", priority: "P3", where: "src/cache.ts:1", summary: "Name the constant" }] }));
  await loop.poll();
  assert.match(f.sent.findLast((s) => s.to === f.builder)!.message.text, /N1 \(P3\)/, "the builder gets the approval's notes");
  f.registry.threads.recordActivity(f.builder, { agent: f.now, agentTurnRunning: true });
  for (const role of ["control", "probe"] as const) f.registry.releases.reportRelease({ node, role, commit: merged, target: merged, state: "healthy", reason: null, observedAt: Date.now() });
  await loop.poll();
  assert.equal(f.review().phase.kind, "landed");
  assert.deepEqual(f.statuses(), ["active", "archived"], "a builder in a turn stays open as its review lands");
  assert.deepEqual(holdQuestions(f).filter((q) => q.answer === null && q.withdrawn === undefined), [], "no holds question is open once the review landed");
  await loop.poll();
  assert.deepEqual(f.statuses(), ["active", "archived"], "its turn keeps it open");
  f.tick(60_000);
  f.registry.threads.recordActivity(f.builder, { agent: f.now, agentTurnRunning: false });
  await loop.poll();
  assert.deepEqual(f.statuses(), ["active", "archived"], "its transcript is not read since the landing");
  f.tick(1_000);
  workerRead(f, [{ kind: "reply", at: f.now, text: "Named the constant." }], []);
  await loop.poll();
  assert.deepEqual(f.statuses(), ["archived", "archived"], "the person's message before the landing does not keep it");
  assert.deepEqual(f.woken.at(-1), f.builder, "the planner hears of the archive, so its pylon pauses");
  f.registry.threads.setThreadStatus(f.builder, "active");
  await loop.poll();
  assert.deepEqual(f.statuses(), ["active", "archived"], "a builder the person unarchives stays open");
});

test("a builder the person wrote to after its review landed stays open once its turn ends, though its transcript is read after that end", async (t) => {
  const f = fixture(t, { repo: "acme/shop" });
  f.registry.threads.recordActivity(f.builder, { agent: 1, agentTurnRunning: true });
  const loop = await approved(f, "nLAPTOP");
  assert.deepEqual(f.review().phase.kind, "landed");
  assert.deepEqual(f.statuses(), ["active", "archived"]);
  f.tick(1_000);
  const wrote = f.now;
  f.tick(1_000);
  f.registry.threads.recordActivity(f.builder, { agent: f.now, agentTurnRunning: false });
  f.registry.threads.recordReply(f.builder, f.now);
  await loop.poll();
  assert.deepEqual(f.statuses(), ["active", "archived"], "a transcript not read since the turn ended cannot say the person did not write");
  f.tick(1_000);
  workerRead(f, [{ kind: "prompt", at: wrote, text: "Now write the follow-up", from: "person" }, { kind: "reply", at: wrote + 1, text: "On it." }], []);
  await loop.poll();
  await loop.poll();
  assert.deepEqual(f.statuses(), ["active", "archived"], "the person's message since the landing makes it theirs");
  assert.deepEqual(f.review().phase, { kind: "landed", commit: merged }, "and the loop stops reading it");
  assert.deepEqual(f.woken, [f.review().reviewer]);
});

test("a builder that starts a turn or is deleted while the loop reads whether the person wrote to it is not archived", async (t) => {
  for (const meanwhile of ["turn", "deleted"] as const) {
    const f = fixture(t, {
      repo: "acme/shop",
      personWrote: (registry) => async (target) => {
        if (meanwhile === "turn") registry.threads.recordActivity(target.id, { agent: 3, agentTurnRunning: true });
        else registry.threads.setThreadStatus(target.id, "deleted");
        return false;
      },
    });
    f.registry.threads.recordActivity(f.builder, { agent: 1, agentTurnRunning: true });
    const loop = await approved(f, "nLAPTOP");
    f.registry.threads.recordActivity(f.builder, { agent: 2, agentTurnRunning: false });
    f.tick(1_000);
    workerRead(f, [], []);
    await loop.poll();
    assert.deepEqual(f.statuses(), [meanwhile === "turn" ? "active" : "deleted", "archived"], meanwhile);
  }
});

test("a review that ends merged, closed, cancelled by its builder's archive, or out of rounds archives its reviewer by the next pass", async (t) => {
  const ends: [Review["phase"]["kind"], (f: ReturnType<typeof fixture>) => void][] = [
    ["merged", (f) => f.watched("merged")],
    ["closed", (f) => f.watched("closed")],
    ["cancelled", (f) => archive(f.registry, f.builder)],
    ["needs-person", (f) => f.reply(f.review().reviewer, verdict(f.review(), { verdict: "changes", findings: [serious] }))],
  ];
  for (const [kind, end] of ends) {
    const f = fixture(t);
    const loop = await reviewing(f, { land: null, rounds: 1 });
    const reviewer = f.review().reviewer;
    end(f);
    await loop.poll();
    await loop.poll();
    assert.equal(f.review().phase.kind, kind);
    assert.equal(f.registry.threads.thread(reviewer)!.status, "archived", `${kind}: no round can go to the reviewer`);
    assert.deepEqual(f.woken, [reviewer], `${kind}: the planner hears of the archive, so its pylon pauses`);
  }
});

test("a review a new review replaces leaves its reviewer archived, and the new reviewer open", async (t) => {
  const f = fixture(t);
  const loop = await approved(f, null);
  const first = f.review().reviewer;
  await loop.poll();
  assert.equal(f.registry.threads.thread(first)!.status, "active", "a review at approval may still land, which needs its reviewer");
  await loop.start(f.builder, { land: null });
  await loop.poll();
  assert.equal(f.registry.threads.thread(first)!.status, "archived");
  assert.equal(f.registry.threads.thread(f.review().reviewer)!.status, "active");
});

test("a reviewer in a turn as its review lands is archived on a later pass, once the turn ends", async (t) => {
  const f = fixture(t, { repo: "acme/shop" });
  const loop = await reviewing(f, { land: "nLAPTOP" });
  const reviewer = f.review().reviewer;
  f.registry.threads.recordActivity(reviewer, { agent: 1, agentTurnRunning: true });
  f.reply(reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "landed", commit: merged });
  assert.deepEqual(f.statuses(), ["archived", "active"]);
  await loop.poll();
  assert.equal(f.registry.threads.thread(reviewer)!.status, "active", "a turn keeps it open");
  f.registry.threads.recordActivity(reviewer, { agent: 2, agentTurnRunning: false });
  await loop.poll();
  assert.deepEqual(f.statuses(), ["archived", "archived"]);
});

test("a review held for the person keeps its reviewer across passes, for the rounds a land or a new head can start", async (t) => {
  const f = fixture(t);
  f.files = [{ path: "images/pylon/Dockerfile", previous: null, patch: "@@ -1 +1 @@\n-FROM a\n+FROM b" }];
  const loop = await approved(f, "nLAPTOP");
  assert.equal(f.review().phase.kind, "needs-person");
  await loop.poll();
  await loop.poll();
  assert.deepEqual(f.statuses(), ["active", "active"]);
});

test("a merged review held for the person over its rolled-back deploy archives its reviewer by the next pass, and keeps its builder", async (t) => {
  const f = fixture(t);
  released(f, previous);
  const loop = await approved(f, "nLAPTOP");
  f.registry.releases.reportRelease({ node, role: "control", commit: previous, target: merged, state: "failed", reason: "unit failed", observedAt: Date.now() });
  await loop.poll();
  healthy(f, previous);
  await loop.poll();
  assert.equal(f.review().phase.kind, "needs-person");
  await loop.poll();
  assert.deepEqual(f.statuses(), ["active", "archived"], "no round can follow a merge");
});

test("a reviewer the person has been to since it started stays open after its review ends", async (t) => {
  const f = fixture(t);
  const loop = await reviewing(f);
  const reviewer = f.review().reviewer;
  f.registry.threads.recordActivity(reviewer, { human: 2 });
  f.watched("closed");
  await loop.poll();
  await loop.poll();
  assert.equal(f.review().phase.kind, "closed");
  assert.equal(f.registry.threads.thread(reviewer)!.status, "active");
});

test("reviewers left behind before the loop archived them, by a replaced review or a crash before its review saved, are archived on the first pass", async (t) => {
  const f = fixture(t);
  const earlier = f.add("th-reviewer-earlier", false, reviewerCaller);
  const crashed = f.add("th-reviewer-crashed", false, reviewerCaller);
  const later = f.add("th-reviewer-later", false, reviewerCaller);
  archive(f.registry, later);
  archive(f.registry, f.builder);
  f.registry.reviews.saveReview(testReview({ builder: f.builder, reviewer: later, merged, phase: { kind: "landed", commit: merged } }));
  await f.loop().poll();
  assert.deepEqual([earlier, crashed].map((id) => f.registry.threads.thread(id)!.status), ["archived", "archived"]);
  assert.deepEqual(f.woken.toSorted(), [crashed, earlier]);
});

test("a token that cannot merge holds the landing for the person, and a later land tries again", async (t) => {
  const f = fixture(t, { repo: "acme/shop" });
  f.mergeAnswer = () => ({ kind: "denied", message: "GitHub answered 403: Resource not accessible by personal access token" });
  const loop = await approved(f, "nLAPTOP");
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: ["The control plane's GitHub token cannot merge (GitHub answered 403: Resource not accessible by personal access token). Merging needs a token with write access to acme/shop's contents and pull requests, which only the person can grant."] });
  f.mergeAnswer = () => ({ kind: "merged", commit: merged });
  assert.throws(() => loop.land(f.builder, "nLAPTOP", "f".repeat(40)), /is at [0-9a-f]{40}, not f{40}, so it was not landed/, "a land for another commit than the approved one does nothing");
  assert.equal(f.review().phase.kind, "needs-person");
  loop.land(f.builder, "nLAPTOP", head1);
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "landed", commit: merged });
  assert.deepEqual(f.merges, [head1, head1]);
});

test("in a review stored before priorities, a reviewer's repeat approval of an unchanged head costs no round", async (t) => {
  const f = fixture(t);
  f.check = { kind: "running" };
  const loop = await reviewing(f, { land: null, rounds: 2 });
  f.reply(f.review().reviewer, verdict(f.review(), { findings: [serious] }));
  await loop.poll();
  // Before priorities, an approval with a serious finding was stored as an approval.
  const stored = f.review();
  f.registry.reviews.saveReview({ ...stored, rounds: [{ ...stored.rounds[0]!, verdict: { ...stored.rounds[0]!.verdict!, verdict: "approve" } }] });
  f.reply(f.builder, answers(f.review(), [{ id: "F1", action: "rejected", reason: "The cache is rebuilt on every deploy." }]));
  await loop.poll();
  assert.equal(f.review().rounds[1]!.head, head1);
  f.check = { kind: "done", passed: false, output: "1 test failed" };
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.equal(f.review().phase.kind, "fixing", "the failed check reaches the builder: the approval at the same head spent no round");
  assert.match(f.sent.at(-1)!.message.text, /^Round 1 of at most 2/m);
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, head: head2 } };
  f.check = { kind: "done", passed: true, output: "ok" };
  f.reply(f.builder, answers(f.review(), [{ id: "CHECK", action: "fixed", reason: "Fixed the test." }]));
  await loop.poll();
  assert.match(f.sent.at(-1)!.message.text, /^Round 2 of at most 2/m);
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "approved" });
});

test("a landing sees its deploy through, rolling back, though its threads are archived meanwhile", async (t) => {
  const f = fixture(t);
  released(f, previous);
  const loop = await approved(f, "nLAPTOP");
  assert.equal(f.review().phase.kind, "deploying");
  archive(f.registry, f.builder);
  archive(f.registry, f.review().reviewer);
  f.registry.releases.reportRelease({ node, role: "control", commit: previous, target: merged, state: "failed", reason: "unit failed", observedAt: Date.now() });
  await loop.poll();
  assert.equal(f.registry.releases.desiredRelease()?.commit, previous);
  f.registry.releases.reportRelease({ node, role: "control", commit: merged, target: previous, state: "failed", reason: "unit failed again", observedAt: Date.now() });
  await loop.poll();
  assert.match((f.review().phase as { reasons: string[] }).reasons[1]!, /^The rollback to p{40} failed too: node control failed \(unit failed again\)/, "a failed rollback says so");
});

test("a PR that merged at another head than the approved one is not deployed", async (t) => {
  const f = fixture(t);
  released(f, previous);
  f.mergeAnswer = () => ({ kind: "refused", message: "unused" });
  const loop = await reviewing(f, { land: "nLAPTOP" });
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, state: "merged" }, detail: { ...f.snapshot.detail, head: head2, mergeCommit: merged } };
  await loop.poll();
  assert.equal(f.registry.releases.desiredRelease()?.commit, previous);
  assert.equal(f.review().phase.kind, "needs-person");
});

test("every merge attempt checks the policy again, so checks that fail after approval, or across a restart, hold it", async (t) => {
  const dir = await tempDir("nexus-review-", t);
  const path = join(dir, "registry.db");
  const f = fixture(t, { path, repo: "acme/shop" });
  f.mergeAnswer = () => { throw new Error("GitHub is down"); };
  await approved(f, "nLAPTOP");
  assert.equal(f.review().phase.kind, "merging", "a failed attempt leaves the landing merging, to try again");
  f.registry.close();
  const g = fixture(t, { path, repo: "acme/shop" });
  g.snapshot = { ...g.snapshot, pr: { ...g.snapshot.pr, checks: "failed" } };
  await g.loop().poll();
  assert.deepEqual(g.merges, []);
  assert.deepEqual(shown(g.review().phase), { kind: "needs-person", reasons: ["The pull request's GitHub checks are failed."] });
});

test("a landing whose head's checks GitHub could not read neither merges nor goes to the person, and the next complete read merges", async (t) => {
  const f = fixture(t);
  f.mergeAnswer = () => { throw new Error("GitHub is down"); };
  const loop = await approved(f, "nLAPTOP");
  assert.equal(f.review().phase.kind, "merging");
  const phase = f.review().phase;
  f.mergeAnswer = () => ({ kind: "merged", commit: merged });
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, checks: "pending" }, checksUnread: true };
  await loop.poll();
  assert.deepEqual(f.merges, [head1], "only the attempt before the unread checks");
  assert.deepEqual(f.review().phase, phase);
  const { checksUnread: _, ...complete } = f.snapshot;
  f.snapshot = { ...complete, pr: { ...complete.pr, checks: "passing" } };
  await loop.poll();
  assert.deepEqual(f.merges, [head1, head1]);
  assert.notEqual(f.review().phase.kind, "merging");
});

test("a PR merged outside the review is held by the policy like this review's own merge, and never deployed past a hold", async (t) => {
  const f = fixture(t, { workerBuilder: false, secrets: [{ name: "CLAUDE_CODE_OAUTH_TOKEN", hosts: ["api.anthropic.com"] }] });
  released(f, previous);
  f.files = [{ path: "images/pylon/Dockerfile", previous: null, patch: "@@ -1 +1 @@\n-FROM a\n+FROM b" }];
  f.check = { kind: "running" };
  const loop = await approved(f, "nLAPTOP");
  assert.equal(f.review().phase.kind, "checking");
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, state: "merged" }, detail: { ...f.snapshot.detail, mergeCommit: merged } };
  f.check = { kind: "done", passed: true, output: "ok" };
  await loop.poll();
  assert.deepEqual(f.merges, []);
  assert.equal(f.registry.releases.desiredRelease()?.commit, previous, "nothing was deployed");
  const reasons = (f.review().phase as { reasons: string[] }).reasons;
  assert.equal(reasons[0], "Pull request #7 was merged outside this review, so it is not deployed.");
  assert.ok(reasons.some((r) => r.startsWith("A Claude reviewer approved it")));
  assert.ok(reasons.some((r) => r.startsWith("Always needs the person: pylon image rebuilds")));
  f.watched("merged");
  await loop.poll();
  assert.deepEqual((f.review().phase as { reasons: string[] }).reasons, reasons, "the PR watch reading the merge leaves the hold over it with the person");
  assert.equal(f.attention().at(-1), "decision");
});

test("a PR merged outside the review that the policy would have merged deploys", async (t) => {
  const f = fixture(t);
  released(f, previous);
  f.check = { kind: "running" };
  const loop = await approved(f, "nLAPTOP");
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, state: "merged" }, detail: { ...f.snapshot.detail, mergeCommit: merged } };
  f.check = { kind: "done", passed: true, output: "ok" };
  await loop.poll();
  assert.deepEqual(f.merges, []);
  assert.equal(f.review().phase.kind, "deploying");
  assert.equal(f.registry.releases.desiredRelease()?.commit, merged);
});

test("this review's own merge, recorded before the merge call, deploys after a crash without being judged again", async (t) => {
  const f = fixture(t);
  released(f, previous);
  f.mergeAnswer = () => {
    // GitHub merged it, then the control plane crashed before it saw the answer.
    f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, state: "merged" }, detail: { ...f.snapshot.detail, mergeCommit: merged } };
    throw new Error("connection reset");
  };
  await approved(f, "nLAPTOP");
  assert.deepEqual(f.review().phase, { kind: "merging", authorized: head1, previous }, "the head is authorized before the merge call, with the release the turn was taken at");
  f.files = [{ path: "images/pylon/Dockerfile", previous: null, patch: "" }];
  await f.loop().poll();
  assert.deepEqual(f.merges, [head1]);
  assert.equal(f.review().phase.kind, "deploying");
  assert.equal(f.registry.releases.desiredRelease()?.commit, merged);
});

test("a PR merged or closed outside a review that does not land ends it quietly, with no check, round, label or decision", async (t) => {
  const f = fixture(t);
  f.check = { kind: "running" };
  await approved(f, null);
  assert.equal(f.review().phase.kind, "checking");
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, state: "merged" }, detail: { ...f.snapshot.detail, mergeCommit: merged } };
  f.check = { kind: "unrunnable", output: "The check pylon did not boot: Setup exited 128" };
  await f.loop().poll();
  assert.deepEqual(f.review().phase, { kind: "merged" }, "a check the merge broke is not the person's");
  assert.deepEqual(f.discarded, f.checkThreads);
  assert.deepEqual(f.labelCalls, []);
  assert.ok(!f.attention().includes("decision"));
  assert.equal(f.sent.length, 1);

  const g = fixture(t);
  g.checkStartFails = true;
  const loop = await reviewing(g);
  g.checkStartFails = false;
  g.snapshot = { ...g.snapshot, pr: { ...g.snapshot.pr, state: "merged" }, detail: { ...g.snapshot.detail, mergeCommit: merged } };
  g.reply(g.review().reviewer, verdict(g.review(), {}));
  await loop.poll();
  assert.deepEqual(g.review().phase, { kind: "merged" }, "GitHub is read before a check starts, ahead of the PR watch");
  assert.deepEqual(g.checkThreads, []);

  const h = fixture(t);
  const silent = await reviewing(h);
  h.watched("closed");
  h.reply(h.review().reviewer, "I looked and it seems fine.");
  await silent.poll();
  assert.deepEqual(h.review().phase, { kind: "closed" }, "the PR watch's state ends it before the reviewer is reminded");
  assert.equal(h.sent.length, 1);
  assert.ok(!h.attention().includes("decision"));
  h.tick(4 * 60 * 60_000);
  await silent.poll();
  assert.deepEqual(h.review().phase, { kind: "closed" });

  const i = fixture(t);
  const fixing = await changesAsked(i);
  i.snapshot = { ...i.snapshot, pr: { ...i.snapshot.pr, state: "closed" } };
  i.reply(i.builder, answers(i.review(), [{ id: "F1", action: "fixed", reason: "Added a TTL." }]));
  await fixing.poll();
  assert.deepEqual(i.review().phase, { kind: "closed" });
  assert.equal(i.sent.length, 2, "the reviewer gets no next round");
});

test("an approved review whose PR the watch reads as closed or merged outside it is not landed", async (t) => {
  for (const state of ["closed", "merged"] as const) {
    const f = fixture(t);
    const loop = await approved(f, null);
    assert.equal(f.review().phase.kind, "approved");
    f.watched(state);
    assert.throws(() => loop.land(f.builder, "nLAPTOP"), { kind: "conflict", message: new RegExp(`pull request #\\d+ is ${state} on GitHub outside this review, so there is nothing to land`) });
    assert.equal(f.review().phase.kind, "approved", `a ${state} PR starts no landing`);
  }
});

test("a review that lands still sees a merge made outside it through, and a real failure while the PR is open still asks the person", async (t) => {
  const f = fixture(t);
  released(f, previous);
  f.check = { kind: "running" };
  await approved(f, "nLAPTOP");
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, state: "merged" }, detail: { ...f.snapshot.detail, mergeCommit: merged } };
  f.watched("merged");
  f.check = { kind: "done", passed: true, output: "ok" };
  await f.loop().poll();
  assert.equal(f.review().phase.kind, "deploying", "the landing decides whether the merge deploys");

  const g = fixture(t);
  const silent = await reviewing(g);
  g.tick(4 * 60 * 60_000);
  await silent.poll();
  assert.deepEqual(shown(g.review().phase), { kind: "needs-person", reasons: ["The reviewer gave no answer Nexus could read within 3 hours in round 1."] });
  assert.equal(g.attention().at(-1), "decision");
});

test("a check that passes after the PR merged or closed, before the PR watch saw it, ends the review merged or closed, not approved", async (t) => {
  for (const state of ["merged", "closed"] as const) {
    const f = fixture(t);
    f.check = { kind: "running" };
    await approved(f, null);
    assert.equal(f.review().phase.kind, "checking");
    f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, state }, detail: { ...f.snapshot.detail, mergeCommit: state === "merged" ? merged : null } };
    f.check = { kind: "done", passed: true, output: "ok" };
    await f.loop().poll();
    assert.deepEqual(f.review().phase, { kind: state });
    assert.deepEqual(f.discarded, f.checkThreads, "the check thread is still thrown away");
  }
});

test("a branch that conflicts at landing goes back to the builder to rebase, and the rebased head is reviewed again, then lands", async (t) => {
  const f = fixture(t);
  released(f, previous);
  const loop = await reviewing(f, { land: "nLAPTOP" });
  conflicting(f);
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.merges, [], "a conflicting branch does not merge");
  assert.equal(f.review().phase.kind, "fixing");
  assert.deepEqual(f.review().rounds[0]!.conflict, { base: "main" });
  const request = f.sent.at(-1)!;
  assert.equal(request.to, f.builder);
  assert.match(request.message.text, /the reviewer approved, but the branch conflicts with main, so it cannot merge/);
  assert.match(request.message.text, /CONFLICT \(P0\) origin\/main: The branch conflicts with main/);
  assert.match(request.message.text, /git rebase origin\/main/);
  assert.match(request.message.text, /git push --force-with-lease/);

  rebased(f);
  f.reply(f.builder, answers(f.review(), [{ id: "CONFLICT", action: "fixed", reason: "Rebased onto main, kept both sides' cache settings, the tests pass." }]));
  await loop.poll();
  assert.equal(f.review().phase.kind, "reviewing");
  assert.equal(f.review().rounds[1]!.head, head2, "the rebased head is a new round");
  assert.match(f.sent.at(-1)!.message.text, /CONFLICT: fixed\. Rebased onto main/);
  assert.match(f.sent.at(-1)!.message.text, new RegExp(`git diff origin/main\\.\\.\\.${head2}\\n  git range-diff origin/main ${head1} ${head2}`));
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.merges, [head2]);
  assert.equal(f.review().phase.kind, "deploying");
});

test("a builder that cannot rebase, or a conflict after the last round, goes to the person with why", async (t) => {
  const f = fixture(t);
  const loop = await reviewing(f, { land: "nLAPTOP" });
  conflicting(f);
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  f.reply(f.builder, answers(f.review(), [{ id: "CONFLICT", action: "rejected", reason: "main rewrote the cache this PR adds, so one side has to go." }]));
  await loop.poll();
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: ["The branch conflicts with main, and the builder did not rebase it: main rewrote the cache this PR adds, so one side has to go."] });

  const last = fixture(t, { path: tempDb() });
  const capped = await reviewing(last, { land: "nLAPTOP", rounds: 1 });
  conflicting(last);
  last.reply(last.review().reviewer, verdict(last.review(), {}));
  await capped.poll();
  assert.equal(last.review().phase.kind, "fixing", "the builder rebases after the last round too, since a rebase that keeps the change needs no round");
  rebased(last);
  last.reply(last.builder, answers(last.review(), [{ id: "CONFLICT", action: "fixed", reason: "Rebased onto main." }]));
  await capped.poll();
  assert.deepEqual(shown(last.review().phase), { kind: "needs-person", label: { state: "added" }, reasons: [`The builder pushed fixes after round 1, the last this review allows, so they are unreviewed.`] }, "a rebase that changed the change has no round left");
});

test("a landing reads the PR again before the merge it authorized, so checks that fail meanwhile hold it", async (t) => {
  const f = fixture(t);
  let reads = 0;
  f.onFiles = () => { if (++reads === 1) f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, checks: "failed" } }; };
  await approved(f, "nLAPTOP");
  assert.deepEqual(f.merges, []);
  assert.equal(f.review().phase.kind, "needs-person");
});

test("a merge GitHub refuses for a conflict it only now reports goes to the builder to rebase", async (t) => {
  const f = fixture(t);
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, conflict: null } };
  f.mergeAnswer = () => { conflicting(f); return { kind: "refused", message: "GitHub answered 405: Pull Request is not mergeable" }; };
  await approved(f, "nLAPTOP");
  assert.deepEqual(f.merges, [head1]);
  assert.equal(f.review().phase.kind, "fixing");
  assert.match(f.sent.at(-1)!.message.text, /git rebase origin\/main/);
});

test("a landing checked on a base that moved since brings the branch up to date and checks the new head before it merges", async (t) => {
  const f = fixture(t);
  released(f, previous);
  const change = [{ path: "src/cache.ts", previous: null, patch: "@@ -0,0 +1 @@\n+export {};" }];
  f.changes.set(head1, change);
  f.changes.set(head2, change);
  f.behind.add(head1);
  f.updateAnswer = () => { f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, head: head2 } }; return true; };
  const loop = await approved(f, "nLAPTOP");
  await loop.poll();
  assert.deepEqual(f.updates, [head1], "the branch checked on the old base is brought up to date");
  assert.deepEqual(f.checkHeads, [head1, head2], "the check runs again at the updated head");
  assert.deepEqual(f.merges, [head2], "only the head checked against the current base merges");
  assert.deepEqual(f.review().rounds.map((r) => [r.head, r.carried?.from]), [[head1, undefined], [head2, head1]], "the approval carries, so the reviewer gets no round");
  assert.equal(f.review().phase.kind, "deploying");
});

test("a disjoint base change that breaks the updated head fails its new check and never merges on the old green result", async (t) => {
  const f = fixture(t, { repo: "ramtinJ95/first-game" });
  const change = [{ path: "src/state.ts", previous: null, patch: "@@ -1 +1 @@\n-export type State = {};\n+export type State = { army: number };" }];
  f.changes.set(head1, change);
  f.changes.set(head2, change);
  f.behind.add(head1);
  f.updateAnswer = () => {
    // main added another file constructing State without army: no text conflict, but the combination fails.
    f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, head: head2 } };
    f.check = { kind: "done", passed: false, output: "src/new-state.ts: Property 'army' is missing in type '{}' but required in type 'State'." };
    return true;
  };
  const loop = await approved(f, "nLAPTOP");
  await loop.poll();
  assert.deepEqual(f.merges, [], "a green branch-only check must not authorize the broken combination");
  assert.deepEqual(f.updates, [head1]);
  assert.deepEqual(f.checkHeads, [head1, head2]);
  assert.equal(f.review().rounds[0]!.check!.passed, true, "the branch alone passed");
  assert.equal(f.review().rounds.at(-1)!.check!.passed, false, "the updated combination failed");
  assert.equal(f.review().rounds.at(-1)!.carried?.from, head1, "carrying approval must not carry the old check");
  assert.equal(f.review().phase.kind, "fixing");
  assert.match(f.sent.at(-1)!.message.text, /CHECK \(P0\)/);
  assert.match(f.sent.at(-1)!.message.text, /Property 'army' is missing/);
});

test("an update GitHub accepted but has not pushed yet is asked for once a minute, and nothing merges meanwhile", async (t) => {
  const f = fixture(t);
  f.behind.add(head1);
  const loop = await approved(f, "nLAPTOP");
  await loop.poll();
  assert.deepEqual(f.updates, [head1], "one update while GitHub works on it");
  assert.deepEqual(f.review().phase, { kind: "merging", authorized: null, updated: f.now }, "a merge of the stale head meanwhile is not this review's");
  f.tick(60_000);
  await loop.poll();
  assert.deepEqual(f.updates, [head1, head1]);
  assert.deepEqual(f.merges, []);
  assert.equal(f.review().phase.kind, "merging");
});

test("a branch behind its base that GitHub cannot bring up to date goes to the builder to rebase", async (t) => {
  const f = fixture(t);
  f.behind.add(head1);
  f.updateAnswer = () => false;
  await approved(f, "nLAPTOP");
  assert.deepEqual(f.merges, []);
  assert.equal(f.review().phase.kind, "fixing");
  assert.match(f.sent.at(-1)!.message.text, /git rebase origin\/main/);
});

test("a head pushed after the approval gets its own round instead of the person", async (t) => {
  const f = fixture(t);
  f.check = { kind: "running" };
  const loop = await approved(f, "nLAPTOP");
  rebased(f);
  f.check = { kind: "done", passed: true, output: "ok" };
  await loop.poll();
  assert.deepEqual(f.merges, []);
  assert.equal(f.review().phase.kind, "reviewing");
  assert.equal(f.review().rounds[1]!.head, head2);
  assert.match(f.sent.at(-1)!.message.text, new RegExp(`New commits were pushed to the branch after you approved ${head1}`));
});

test("each landing asks again whether its lander may deploy, and whether the project still lands on its own", async (t) => {
  const f = fixture(t);
  const loop = await reviewing(f, { land: "nLAPTOP" });
  f.deployers.delete("nLAPTOP");
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.merges, []);
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: ["nLAPTOP, who asked for this landing, is not among the control plane's deployers, so only the person can land it."] });

  const auto = fixture(t, { path: tempDb(), autoReview: { mode: "land", enabledBy: "nLAPTOP" } });
  const own = auto.loop();
  await own.auto(auto.registry.threads.thread(auto.builder)!, auto.pr);
  await own.poll();
  auto.registry.projects.editProject("nexus" as ProjectId, ({ autoReview: _, ...p }) => p);
  auto.reply(auto.review().reviewer, verdict(auto.review(), {}));
  await own.poll();
  assert.deepEqual(auto.merges, []);
  assert.deepEqual(shown(auto.review().phase), { kind: "needs-person", reasons: ["Project nexus no longer lands its builders' pull requests on its own, so this one is the person's to land."] });
});

test("a landing held for the person reviews a head pushed after the hold in a new round, and holds again there without the old head's waiver", async (t) => {
  const f = fixture(t);
  const image = "Always needs the person: pylon image rebuilds, as it changes images/pylon/Dockerfile.";
  f.files = [{ path: "src/control/schema.ts", previous: null, patch: "" }, { path: "images/pylon/Dockerfile", previous: null, patch: "" }];
  const loop = await approved(f, "nLAPTOP");
  loop.land(f.builder, "nLAPTOP", head1, reservedHolds);
  await loop.poll();
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [...reservedHolds, image] });
  pushed(f, head1);
  await loop.poll();
  assert.equal(f.review().phase.kind, "needs-person", "a read of the same head changes nothing");

  f.files = [{ path: "src/control/schema.ts", previous: null, patch: "" }];
  pushed(f, head2);
  await loop.poll();
  assert.equal(f.review().phase.kind, "reviewing");
  assert.deepEqual(f.review().rounds.map((round) => round.head), [head1, head2]);
  const request = f.sent.at(-1)!;
  assert.equal(request.to, f.review().reviewer);
  assert.match(request.message.text, new RegExp(`New commits were pushed to the branch after you approved ${head1}\\.`));
  assert.match(request.message.text, new RegExp(`git range-diff origin/main ${head1} ${head2}`));

  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.review().rounds[1]!.check, { passed: true, output: "ok" }, "the check runs at the new head");
  assert.deepEqual(f.merges, []);
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [unshownChange(head1, head2), ...reservedHolds] }, "the waiver named the head before the push");
  await loop.poll();
  assert.equal(f.review().rounds.length, 2);
  loop.land(f.builder, "nLAPTOP", head2, reservedHolds);
  await loop.poll();
  assert.deepEqual(f.merges, [head2]);
});

test("a review that stopped at approval reviews a head pushed after it in a new round, and stops at approval again", async (t) => {
  const f = fixture(t);
  const loop = await approved(f, null);
  assert.deepEqual(f.review().phase, { kind: "approved" });
  pushed(f, head2);
  await loop.poll();
  assert.equal(f.review().phase.kind, "reviewing");
  assert.equal(f.review().rounds[1]!.head, head2);
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "approved" });
  assert.deepEqual(f.review().rounds[1]!.check, { passed: true, output: "ok" });
  assert.deepEqual(f.merges, []);
});

test("a held review with no round left, or one held with the reviewer's changes open, names the head pushed after it and starts no round", async (t) => {
  const f = fixture(t);
  f.files = [{ path: "src/control/schema.ts", previous: null, patch: "" }];
  const loop = await reviewing(f, { land: "nLAPTOP", rounds: 1 });
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: reservedHolds });
  pushed(f, head2);
  await loop.poll();
  await loop.poll();
  const phase = f.review().phase as Extract<Review["phase"], { kind: "needs-person" }>;
  assert.equal(phase.kind, "needs-person");
  assert.deepEqual(phase.reasons, [`The pull request's head moved to ${head2} after round 1, the last this review allows, so ${head2} is unreviewed.`]);
  assert.deepEqual(phase.label, { state: "added" });
  assert.deepEqual(f.labelCalls, [humanLabel], "the label is added once");
  assert.equal(f.review().rounds.length, 1);
  assert.equal(f.sent.filter((s) => s.to === f.review().reviewer).length, 1, "the reviewer gets no round");
  assert.throws(() => loop.land(f.builder, "nLAPTOP", head1), { kind: "conflict" }, "the old head is no longer offered for landing");

  const g = fixture(t);
  const gave = await changesAsked(g);
  g.reply(g.builder, answers(g.review(), [{ id: "F1", action: "rejected", reason: "" }]));
  await gave.poll();
  g.reply(g.builder, "I think the cache is fine.");
  await gave.poll();
  g.reply(g.builder, "Still fine.");
  await gave.poll();
  const reasons = ["The builder ended 3 turns in a row without an answer Nexus could read, in round 1."];
  assert.deepEqual(shown(g.review().phase), { kind: "needs-person", reasons });
  pushed(g, head2);
  await gave.poll();
  await gave.poll();
  assert.deepEqual((g.review().phase as { reasons: string[] }).reasons, [...reasons,
    `The pull request's head moved to ${head2} after this review was held, so none of its rounds reviewed that commit. Run nexus review ${g.builder} to review it.`], "changes the reviewer requested stay the person's");
  assert.equal(g.review().rounds.length, 1);
  assert.deepEqual(g.labelCalls, []);
});

test("a review held after an approval for a conflict the builder did not rebase, or a check it pushed nothing for, reviews a head pushed after the hold", async (t) => {
  const f = fixture(t);
  const loop = await reviewing(f, { land: "nLAPTOP" });
  conflicting(f);
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  f.reply(f.builder, answers(f.review(), [{ id: "CONFLICT", action: "rejected", reason: "I will rebase once main settles." }]));
  await loop.poll();
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: ["The branch conflicts with main, and the builder did not rebase it: I will rebase once main settles."] });
  pushed(f, head2);
  await loop.poll();
  assert.equal(f.review().phase.kind, "reviewing");
  assert.deepEqual(f.review().rounds.map((round) => round.head), [head1, head2]);
  assert.equal(f.sent.at(-1)!.to, f.review().reviewer);
  assert.match(f.sent.at(-1)!.message.text, new RegExp(`git range-diff origin/main ${head1} ${head2}`));
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.merges, [head2], "the rebased head lands as the review asked");

  const g = fixture(t);
  g.check = { kind: "done", passed: false, output: "1 test failed" };
  const gave = await approved(g, null);
  g.reply(g.builder, answers(g.review(), [{ id: "CHECK", action: "rejected", reason: "The test is flaky." }]));
  await gave.poll();
  assert.deepEqual(shown(g.review().phase), { kind: "needs-person", reasons: [`.nexus/check failed at ${head1}, and the builder pushed nothing for it: The test is flaky.`, "The check's output:\n1 test failed"] });
  g.check = { kind: "done", passed: true, output: "ok" };
  pushed(g, head2);
  await gave.poll();
  assert.equal(g.review().phase.kind, "reviewing");
  g.reply(g.review().reviewer, verdict(g.review(), {}));
  await gave.poll();
  assert.deepEqual(g.review().phase, { kind: "approved" });
  assert.deepEqual(g.review().rounds[1]!.check, { passed: true, output: "ok" }, "the check runs at the new head");
});

test("a review that merged and is held over its deploy stays as it is whatever the PR watch reads", async (t) => {
  const f = fixture(t);
  released(f, previous);
  const loop = await approved(f, "nLAPTOP");
  f.registry.releases.reportRelease({ node, role: "control", commit: previous, target: merged, state: "failed", reason: "unit failed", observedAt: Date.now() });
  await loop.poll();
  for (const role of ["control", "probe"] as const) f.registry.releases.reportRelease({ node, role, commit: previous, target: previous, state: "healthy", reason: null, observedAt: Date.now() });
  await loop.poll();
  const held = f.review();
  assert.equal(held.phase.kind, "needs-person");
  assert.equal(held.merged, merged);
  pushed(f, head2);
  await loop.poll();
  assert.deepEqual(f.review(), held);
});

test("a held review settles on the head GitHub reports when the PR watch read an older push, and still gets its label", async (t) => {
  const f = fixture(t);
  const head3 = "3".repeat(40);
  f.files = [{ path: "src/control/schema.ts", previous: null, patch: "" }];
  const loop = await reviewing(f, { land: "nLAPTOP", rounds: 1 });
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  pushed(f, head2);
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, head: head3 } };
  await loop.poll();
  const settled = f.review();
  assert.deepEqual((settled.phase as { reasons: string[] }).reasons, [`The pull request's head moved to ${head3} after round 1, the last this review allows, so ${head3} is unreviewed.`]);
  assert.deepEqual((settled.phase as { label?: unknown }).label, { state: "added" }, "the label is added while the watch still reads the older push");
  await loop.poll();
  assert.deepEqual(f.review(), settled);
});

test("a review that stopped at approval under a stopped PR watch waits for its landing, which reviews the moved head", async (t) => {
  const f = fixture(t);
  const loop = await approved(f, null);
  pushed(f, head2);
  f.registry.prWatches.savePrWatch(f.builder, { ...f.registry.prWatches.prWatch(f.builder)!, commentWakes: 10 });
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "approved" }, "a stopped watch's head is not current, so nothing reads it");
  loop.land(f.builder, "nLAPTOP", head1);
  await loop.poll();
  assert.equal(f.review().phase.kind, "reviewing");
  assert.equal(f.review().rounds[1]!.head, head2);
  assert.deepEqual(f.merges, []);
});

test("a force-push back to a head an earlier round reviewed gets a new round", async (t) => {
  const f = fixture(t);
  f.files = [{ path: "src/control/schema.ts", previous: null, patch: "" }];
  const loop = await approved(f, "nLAPTOP");
  pushed(f, head2);
  await loop.poll();
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: reservedHolds });
  pushed(f, head1);
  await loop.poll();
  assert.equal(f.review().phase.kind, "reviewing");
  assert.deepEqual(f.review().rounds.map((round) => round.head), [head1, head2, head1]);
});

test("a pull request retargeted after its approval does not land on it: the landing reviews the head against the new base, or holds for the person with no round left", async (t) => {
  for (const rounds of [5, 1]) {
    const f = fixture(t);
    const loop = await reviewing(f, { land: null, rounds });
    f.reply(f.review().reviewer, verdict(f.review(), {}));
    await loop.poll();
    assert.deepEqual(f.review().phase, { kind: "approved" });
    f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, base: "release" } };
    loop.land(f.builder, "nLAPTOP", head1);
    await loop.poll();
    assert.deepEqual(f.merges, [], "the approval was of the change against main");
    const r = f.review();
    if (rounds === 1) {
      assert.deepEqual(shown(r.phase), { kind: "needs-person", label: { state: "added" }, unreviewed: head1, reasons: [`The pull request's base changed from main to release after round 1, the last this review allows, so ${head1} is unreviewed.`] });
      assert.throws(() => loop.land(f.builder, "nLAPTOP", head1), /base changed from main to release/);
      continue;
    }
    assert.equal(r.phase.kind, "reviewing");
    assert.deepEqual(r.rounds.map((round) => [round.head, round.base]), [[head1, "main"], [head1, "release"]]);
    assert.equal(roundNote(r), `a new round reviews ${head1.slice(0, 12)} against release, since the pull request's base changed from main after its approval`);
    const asked = f.sent.at(-1)!.message.text;
    assert.match(asked, /The pull request's base changed from main to release after you approved 1{40}\./);
    assert.match(asked, /git diff origin\/release\.\.\.1{40}/);
    f.reply(r.reviewer, verdict(r, {}));
    await loop.poll();
    assert.deepEqual(f.merges, [head1], "the approval against release lands");
    assert.equal(roundsSpent(f.review()), 2, "the round against release reviewed another change, so it counts");
  }
});

test("fixes pushed to a pull request retargeted meanwhile are reviewed against the new base, not as commits on the old head", async (t) => {
  const f = fixture(t);
  const loop = await changesAsked(f);
  assert.equal(f.review().phase.kind, "fixing");
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, base: "release" } };
  pushed(f, head2);
  f.reply(f.builder, answers(f.review(), [{ id: "F1", action: "fixed", reason: "Added a TTL." }]));
  await loop.poll();
  assert.equal(f.review().phase.kind, "reviewing");
  const asked = f.sent.at(-1)!.message.text;
  assert.match(asked, /The pull request's base also changed from main to release\./);
  assert.match(asked, /git diff origin\/release\.\.\.2{40}/);
  assert.doesNotMatch(asked, /git diff 1{40}\.\.2{40}/, "the builder's commits alone leave out what the new base adds");
});

test("a pull request retargeted and merged outside the review during its checks is not deployed", async (t) => {
  const f = fixture(t);
  f.check = { kind: "running" };
  const loop = await approved(f, "nLAPTOP");
  assert.equal(f.review().phase.kind, "checking");
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, state: "merged" }, detail: { ...f.snapshot.detail, base: "release", mergeCommit: merged } };
  f.check = { kind: "done", passed: true, output: "ok" };
  await loop.poll();
  assert.deepEqual(f.merges, [], "someone else merged it");
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [`Pull request #7 was merged outside this review into release, not main, the base its approval was of, so it is not deployed.`] });
  assert.equal(f.registry.releases.desiredRelease(), null);
});

test("a pull request retargeted and merged after the review authorized its merge into the old base is not deployed", async (t) => {
  const f = fixture(t);
  const loop = await approved(f, null);
  f.registry.reviews.saveReview({ ...f.review(), land: { requestedBy: "nLAPTOP" }, phase: { kind: "merging", authorized: head1 } });
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, state: "merged" }, detail: { ...f.snapshot.detail, base: "release", mergeCommit: merged } };
  await loop.poll();
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [`Pull request #7 was merged outside this review into release, not main, the base its approval was of, so it is not deployed.`] });
  assert.equal(f.registry.releases.desiredRelease(), null);
});

test("a landing whose only hold is pending GitHub checks waits for them, asking as often as the PR watch, and merges when they pass", async (t) => {
  const f = fixture(t);
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, checks: "pending" } };
  const loop = await approved(f, "nLAPTOP");
  const since = f.now;
  assert.deepEqual(f.review().phase, { kind: "merging", authorized: null, checks: since }, "it waits, and authorizes nothing meanwhile");
  assert.equal(phaseNote(f.review()), `, waiting for the pull request's GitHub checks to pass since ${new Date(since).toISOString().slice(11, 16)} UTC`);
  const polls = f.polls;
  f.tick(prWatchMs - 1);
  await loop.poll();
  assert.equal(f.polls, polls, "GitHub is not asked again within a PR watch interval");
  f.tick(1);
  await loop.poll();
  assert.equal(f.polls, polls + 1);
  assert.deepEqual(f.review().phase, { kind: "merging", authorized: null, checks: since }, "still pending, and the wait counts from its start");
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, checks: "passing" } };
  f.tick(prWatchMs);
  await loop.poll();
  assert.deepEqual(f.merges, [head1]);
  assert.equal(f.checkThreads.length, 1, "the check that passed at that head is kept");
});

test("a landing that waits for GitHub checks goes to the person when one fails", async (t) => {
  const f = fixture(t);
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, checks: "pending" } };
  const loop = await approved(f, "nLAPTOP");
  assert.equal(f.review().phase.kind, "merging");
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, checks: "failed" } };
  f.tick(prWatchMs);
  await loop.poll();
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: ["The pull request's GitHub checks are failed."] });
  assert.deepEqual(f.merges, []);
});

test("a landing that has waited an hour for GitHub checks goes to the person, and lands on their press once the checks pass", async (t) => {
  const f = fixture(t);
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, checks: "pending" } };
  const loop = await approved(f, "nLAPTOP");
  f.tick(githubChecksMs - 1);
  await loop.poll();
  assert.equal(f.review().phase.kind, "merging", "not before the hour is over");
  f.tick(prWatchMs);
  await loop.poll();
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: ["The pull request's GitHub checks are still pending, 62 minutes after its landing began to wait for them."] });
  const held = f.review().phase;
  assert.deepEqual(held.kind === "needs-person" && held.holds.map((h) => h.code), ["github-checks"]);
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, checks: "passing" } };
  loop.land(f.builder, "nLAPTOP", head1);
  await loop.poll();
  assert.equal(f.checkThreads.length, 1, "the press kept the check that passed at that head");
  assert.deepEqual(f.merges, [head1]);
});

test("a landing that waits for GitHub checks and then for its turn to deploy says which it waits for, and waits for the checks anew after", async (t) => {
  const f = fixture(t);
  released(f, previous);
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, checks: "pending" } };
  const loop = await approved(f, "nLAPTOP");
  assert.deepEqual(f.review().phase, { kind: "merging", authorized: null, checks: f.now });
  f.registry.releases.setDrain({ commit: previous, expiresAt: Date.now() + 60_000 });
  f.tick(prWatchMs);
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "merging", authorized: null, waiting: "a deploy drains the control plane" }, "its turn comes first, and the wait for checks is over");
  f.registry.releases.setDrain(null);
  f.tick(githubChecksMs);
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "merging", authorized: null, checks: f.now }, "the hour counts from when its turn came");
  assert.match(phaseNote(f.review()), /^, waiting for the pull request's GitHub checks to pass since /);
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, checks: "passing" } };
  f.tick(prWatchMs);
  await loop.poll();
  assert.deepEqual(f.merges, [head1]);
});

test("a landing that waits for GitHub checks which GitHub then cannot report asks no more often, and goes to the person after the hour", async (t) => {
  const f = fixture(t);
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, checks: "pending" } };
  const loop = await approved(f, "nLAPTOP");
  const since = f.now;
  f.snapshot = { ...f.snapshot, checksUnread: true };
  f.tick(prWatchMs);
  const polls = f.polls;
  await loop.poll();
  await loop.poll();
  assert.equal(f.polls, polls + 1, "a read that failed is tried again an interval later, not at every pass");
  assert.deepEqual(f.review().phase, { kind: "merging", authorized: null, checks: since });
  f.tick(githubChecksMs);
  await loop.poll();
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: ["The landing waited 62 minutes for the pull request's GitHub checks, and its last try failed (Error). Land it again once GitHub answers."] });
  assert.deepEqual(f.merges, []);
});

test("a landing that waits for GitHub checks while GitHub refuses the read asks no more often, and goes to the person after the hour", async (t) => {
  const f = fixture(t);
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, checks: "pending" } };
  const loop = await approved(f, "nLAPTOP");
  const since = f.now;
  f.onPoll = () => { throw new Error("GitHub answered 503"); };
  f.tick(prWatchMs);
  const polls = f.polls;
  await loop.poll();
  await loop.poll();
  assert.equal(f.polls, polls + 1, "a read GitHub refused is tried again an interval later, not at every pass");
  assert.deepEqual(f.review().phase, { kind: "merging", authorized: null, checks: since });
  f.tick(githubChecksMs);
  await loop.poll();
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: ["The landing waited 62 minutes for the pull request's GitHub checks, and its last try failed (Error). Land it again once GitHub answers."] });
  f.onPoll = () => {};
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, checks: "passing" } };
  loop.land(f.builder, "nLAPTOP", head1);
  await loop.poll();
  assert.deepEqual(f.merges, [head1], "and lands on the person's press once GitHub answers");
});

test("a landing that pending GitHub checks hold beside something else goes to the person at once", async (t) => {
  const f = fixture(t);
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, checks: "pending", conflict: true } };
  await approved(f, "nLAPTOP");
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: ["The branch conflicts with its base.", "The pull request's GitHub checks are pending."] });
});

test("a fresh busy drain extends a landing past its deadline without rollback or needs-person", async (t) => {
  const f = fixture(t);
  released(f, previous);
  const loop = await approved(f, "nLAPTOP");
  f.tick(31 * 60_000);
  f.registry.releases.reportRelease({ node, role: "control", commit: previous, target: merged, state: "waiting-for-idle", reason: "Waiting for th-builder", observedAt: f.now });
  await loop.poll();
  assert.equal(f.review().phase.kind, "deploying");
  assert.equal(f.registry.releases.desiredRelease()?.commit, merged);
  for (const role of ["control", "probe"] as const) f.registry.releases.reportRelease({ node, role, commit: merged, target: merged, state: "healthy", reason: null, observedAt: f.now });
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "landed", commit: merged });
});

/** What a shared install's review loop throws at a request to land. */
const landingOff = { name: "Error", code: "landing-off", message: "Nexus never merges on a shared install, so it lands no pull request. An engineer merges it on GitHub" };

test("on a shared install the loop refuses a review start with land, a land, and a Land answer with landing-off, and an approval ends for an engineer to merge on GitHub", async (t) => {
  const f = fixture(t, { shared: true });
  f.files = dockerfile;
  const loop = f.loop();
  await assert.rejects(loop.start(f.builder, { land: "nLAPTOP" }), landingOff);
  assert.equal(f.registry.reviews.review(f.builder), null);
  await loop.start(f.builder, { land: null });
  await loop.poll();
  assert.deepEqual(holdQuestions(f), [], "no question asks to land past holds that nothing here lands");
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "approved", onGitHub: true });
  assert.match(reviewSaid(f.review())[0]!, /: approved, .*, for an engineer to merge on GitHub, since Nexus never merges on a shared install/);
  assert.throws(() => loop.land(f.builder, "nLAPTOP"), landingOff);
  f.registry.questions.askQuestion({
    kind: "holds", id: "holds-rv-old", thread: f.builder, text: "Land?", options: ["Land", "Leave it"], reserved: "image-rebuild", answerer: "deployer", askedAt: 1,
    holds: { review: f.review().id, head: head1, base: "main", holds: [{ code: "reserved-path:image-rebuild", text: imageHold }] },
  });
  assert.throws(() => loop.answerHolds(f.registry.questions.question("holds-rv-old") as never, "Land", "nLAPTOP" as TailnetNodeId), landingOff);
  await loop.poll();
  assert.deepEqual([f.merges, f.updates], [[], []]);
});

test("on a shared install a project left in land or yolo reviews its pull requests and stops at approval, and yolo answers nothing", async (t) => {
  for (const mode of ["land", "yolo"] as const) {
    const f = fixture(t, { shared: true, autoReview: { mode, enabledBy: "nLAPTOP" } });
    f.files = dockerfile;
    const loop = f.loop();
    await loop.auto(f.registry.threads.thread(f.builder)!, f.pr);
    assert.equal(f.review().land, null, `${mode} asks for no landing`);
    await loop.poll();
    f.reply(f.review().reviewer, verdict(f.review(), {}));
    await loop.poll();
    await loop.poll();
    assert.deepEqual(f.review().phase, { kind: "approved", onGitHub: true }, mode);
    assert.deepEqual(holdQuestions(f), [], `${mode} has no question for its setting to answer`);
    assert.deepEqual([f.merges, f.updates], [[], []], mode);
  }
});

test("a landing asked for before the install became shared stops at approval, or, waiting in its merge, short of it with landing-off", async (t) => {
  const path = tempDb();
  const f = fixture(t, { path });
  released(f, previous);
  await f.loop().start(f.builder, { land: "nLAPTOP" });
  f.registry.close();
  const g = fixture(t, { path, shared: true });
  const loop = g.loop();
  await loop.poll();
  g.reply(g.review().reviewer, verdict(g.review(), {}));
  await loop.poll();
  assert.deepEqual([g.review().phase, g.review().land], [{ kind: "approved", onGitHub: true }, null], "one still under review stops at approval and asks to land no more");
  g.watched("merged");
  g.snapshot = { ...g.snapshot, pr: { ...g.snapshot.pr, state: "merged" }, detail: { ...g.snapshot.detail, mergeCommit: merged } };
  await loop.poll();
  assert.deepEqual(g.review().phase, { kind: "merged" }, "an engineer's merge on GitHub ends it");

  const merging = tempDb();
  const h = fixture(t, { path: merging });
  released(h, previous);
  h.snapshot = { ...h.snapshot, pr: { ...h.snapshot.pr, checks: "pending" } };
  await approved(h, "nLAPTOP");
  assert.equal(h.review().phase.kind, "merging", "it waits for the pull request's GitHub checks");
  h.registry.close();
  const k = fixture(t, { path: merging, shared: true });
  k.snapshot = { ...k.snapshot, pr: { ...k.snapshot.pr, checks: "passing" } };
  await k.loop().poll();
  assert.deepEqual(shown(k.review().phase), { kind: "needs-person", reasons: [`${landingOff.message}.`] });
  assert.deepEqual([g.merges, g.updates, k.merges, k.updates], [[], [], [], []]);
  assert.equal(k.registry.releases.desiredRelease()?.commit, previous);
});

test("an approval saved on a solo install says, once the install is shared, that an engineer merges it, and ends when they do", async (t) => {
  const path = tempDb();
  const f = fixture(t, { path });
  await approved(f, null);
  assert.deepEqual(f.review().phase, { kind: "approved" });
  f.registry.close();
  const g = fixture(t, { path, shared: true });
  const loop = g.loop();
  await loop.poll();
  assert.deepEqual([g.review().phase, g.review().land], [{ kind: "approved", onGitHub: true }, null]);
  assert.match(reviewSaid(g.review())[0]!, /for an engineer to merge on GitHub/);
  g.watched("merged");
  g.snapshot = { ...g.snapshot, pr: { ...g.snapshot.pr, state: "merged" }, detail: { ...g.snapshot.detail, mergeCommit: merged } };
  await loop.poll();
  assert.deepEqual(g.review().phase, { kind: "merged" });
  assert.deepEqual([g.merges, g.updates], [[], []]);
});
