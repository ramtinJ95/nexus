import { peopleOf } from "./people.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Thread } from "../contract/threads.ts";
import type { PylonId, ThreadId } from "../foundation/ids.ts";
import { wakeShort } from "./fair-share.ts";
import { alice, image as apiImage, observeNode as observeApiNode, sharedProject, testApi } from "../test-support/api-kit.ts";
import { tailnet } from "../test-support/people.ts";
import { pylonCapOf } from "./people.ts";
import type { ImageId, Person } from "../foundation/ids.ts";
import type { ChangedFile, PrSnapshot } from "./github.ts";
import { reservedCases, reservedNames } from "../contract/reserved.ts";
import { landing } from "./dashboard/cards.ts";
import { phaseNote } from "./wording.ts";
import { ended } from "./review-model.ts";
import type { Review } from "../contract/reviews.ts";
import { reviewLoop, type ReviewDeps } from "./review.ts";
import { installPolicy } from "./install-policy.ts";
import { agentReader, heard } from "./agent-conversation.ts";
import { agentInbox } from "./inbox.ts";
import { workerConversations } from "./worker-conversation.ts";
import { processStream } from "../backends/process-stream.ts";
import { claudeHook, claudeProjects } from "../../images/pylon/nexus-contract.ts";
import type { ProbeClient } from "../protocol/client.ts";
import type { CommandResult, PylonCommand } from "../protocol/commands.ts";
import { fakeHarness } from "../test-support/fake-harness.ts";
import { parseRecord, transcriptStart, type WorkerEntry } from "./claude-transcript.ts";
import { runningPylon, tempDir, until, watch } from "../test-support/kit.ts";
import { testPr, workerAt, observeNode, storedTranscripts } from "../test-support/registry-kit.ts";
import { checkCaller } from "./agent-protocol.ts";
import { node, self, head1, head2, merged, previous, fixture, shown, workerRead, verdict, answers, serious, declined, reviewing, changesAsked, approved, conflicting, silent, claudeToken, sharedReview, inLine } from "./review-kit.ts";

/**
 * A Claude builder's turn that ends in its transcript while a background shell keeps it working, as the pylon's Stop
 * hook reports it with heartbeats and no turn end.
 */
function heldTurn(f: ReturnType<typeof fixture>, text: string) {
  f.replies.set(f.builder, [...f.replies.get(f.builder) ?? [], text]);
  f.tick(1_000);
  workerRead(f, [{ kind: "reply", at: f.now, text }, { kind: "turn", at: f.now, durationMs: 60_000 }], ["session.turn-started", "session.heartbeat"]);
  f.tick(1_000);
}

test("both reviewers of another repository are told of five reserved cases, and of Nexus's own of all eight", async (t) => {
  const nexusOnly = ["tailnet", "image-rebuild", "cli-breaking"] as const;
  for (const repo of ["ramtinJ95/nexus", "verify/spoon"]) {
    const f = fixture(t, { repo, secondReview: { always: true }, secrets: claudeToken });
    const loop = f.loop();
    await loop.start(f.builder, { land: null });
    await loop.poll();
    const second = f.review().second;
    assert.equal(second?.kind, "worker");
    for (const asked of [f.review().asked, second.asked]) {
      const told = reservedCases.filter((c) => asked.includes(reservedNames[c]) && asked.includes(`"${c}"`));
      assert.deepEqual(told, repo === "verify/spoon" ? reservedCases.filter((c) => !nexusOnly.includes(c as never)) : reservedCases, `${repo}'s reviewer names each case and offers its ID`);
      assert.equal(asked.includes("A pylon image rebuild is"), repo !== "verify/spoon");
    }
  }
});

test("rounds that run out, and agents that never answer in the block, end with the person's attention", async (t) => {
  const f = fixture(t);
  const loop = await reviewing(f, { land: null, rounds: 1 });
  const reviewer = f.review().reviewer;
  f.reply(reviewer, verdict(f.review(), { verdict: "changes", findings: [serious] }));
  await loop.poll();
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: ["The reviewer still requests changes after 1 rounds, the most this review allows."], label: { state: "added" } });
  assert.equal(f.registry.threads.threads().find((th) => th.id === f.builder) && (f.registry.threads.events("0", { kinds: ["attention.changed"], thread: f.builder }).at(-1)?.payload.attention), "decision");

  const g = fixture(t);
  const silent = await reviewing(g);
  const r = g.review().reviewer;
  for (let i = 0; i < 2; i++) {
    g.reply(r, "I looked and it seems fine.");
    await silent.poll();
    assert.match(g.sent.at(-1)!.message.text, /no nexus-review block/);
  }
  assert.deepEqual(g.sent.map((s) => s.message.id), [1, 2, 3].map((n) => `${g.review().id}:${n}`));
  assert.ok(g.sent.slice(1).every((s) => s.message.text.includes(g.review().expect)), "a reminder asks for the same token");
  g.reply(r, "Still fine.");
  await silent.poll();
  assert.equal(g.review().phase.kind, "needs-person");
  await silent.poll();
  assert.equal(g.sent.length, 3, "a reply in the old turn's shape is not answered twice");
  assert.equal((g.review().phase as { label?: unknown }).label, undefined, "only rounds that ran out label the PR");
  assert.deepEqual(g.labelCalls, []);
});

test("a reviewer whose model fails gets its request again after 2, 5 and 10 minutes, under its token and with no reminder, and goes on once it answers", async (t) => {
  const f = fixture(t);
  const loop = await reviewing(f);
  const reviewer = f.review().reviewer;
  const request = f.sent[0]!.message.text;
  const token = f.review().expect;
  for (const minutes of [2, 5, 10]) {
    f.failedTurn(reviewer, "Request timed out.");
    await loop.poll();
    const sent = f.sent.length;
    f.tick(minutes * 60_000 - 1_000);
    await loop.poll();
    assert.equal(f.sent.length, sent, `nothing goes before the ${minutes} minutes are up`);
    f.tick(1_000);
    await loop.poll();
    assert.equal(f.sent.length, sent + 1, `the request goes again after ${minutes} minutes`);
    assert.equal(f.sent.at(-1)!.message.text, request);
  }
  assert.deepEqual(f.sent.map((s) => s.message.id), [1, 2, 3, 4].map((n) => `${f.review().id}:${n}`));
  assert.equal(f.review().expect, token);
  assert.equal(f.review().nudges, 0, "a model failure is no reminder");
  assert.match(phaseNote(f.review()), /^, the reviewer's model is failing \(3 in a row, last: Request timed out\.\)/);

  f.reply(reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "approved" });
});

test("nexus show and the dashboard say the agent's model is failing and when the loop tries again", async (t) => {
  const f = fixture(t);
  const loop = await reviewing(f);
  f.failedTurn(f.review().reviewer, "Request timed out.");
  await loop.poll();
  assert.equal(new Date(f.now).toISOString().slice(11, 19), "00:17:42");
  assert.equal(phaseNote(f.review()), ", the reviewer's model is failing (1 in a row, last: Request timed out.), retrying at 00:19 UTC");
});

test("a model that fails a fifth time in a row ends the review for the person with its last error", async (t) => {
  const f = fixture(t);
  const loop = await reviewing(f);
  const reviewer = f.review().reviewer;
  for (const error of ["Request timed out.", "Request timed out.", "Request timed out.", "Request timed out.", "529 Overloaded"]) {
    f.failedTurn(reviewer, error);
    await loop.poll();
    f.tick(20 * 60_000);
    await loop.poll();
  }
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: ["The reviewer's model failed 5 times in a row (last: 529 Overloaded), in round 1. Run nexus review again once the provider recovers."] });
  assert.equal(f.sent.length, 5, "the request and four resends");
  assert.deepEqual(f.labelCalls, []);
});

test("a turn with no answer after a model failure gets a reminder, and a Claude builder whose model fails gets its findings again", async (t) => {
  const f = fixture(t);
  const loop = await reviewing(f);
  const reviewer = f.review().reviewer;
  f.failedTurn(reviewer, "Request timed out.");
  await loop.poll();
  f.tick(2 * 60_000);
  await loop.poll();
  f.reply(reviewer, "I looked and it seems fine.");
  await loop.poll();
  assert.match(f.sent.at(-1)!.message.text, /no nexus-review block/);
  assert.equal(f.review().nudges, 1);
  assert.deepEqual(f.review().phase, { kind: "reviewing" }, "a turn that did not fail ends the failures in a row");

  f.reply(reviewer, verdict(f.review(), { verdict: "changes", findings: [serious] }));
  await loop.poll();
  const findings = f.sent.at(-1)!;
  assert.equal(findings.to, f.builder);
  f.failedTurn(f.builder, "API Error: 529 Overloaded");
  await loop.poll();
  assert.equal(f.sent.at(-1), findings);
  assert.match(phaseNote(f.review()), /^, the builder's model is failing \(1 in a row, last: API Error: 529 Overloaded\)/);
  f.tick(2 * 60_000);
  await loop.poll();
  assert.equal(f.sent.at(-1)!.message.text, findings.message.text);
  assert.equal(f.sent.at(-1)!.to, f.builder);
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, head: head2 } };
  f.reply(f.builder, answers(f.review(), [{ id: "F1", action: "fixed", reason: "Added a TTL." }]));
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "reviewing" });
  assert.equal(f.review().rounds.length, 2);
});

test("a failed turn whose end is reported twice, by a Claude worker's transcript and later by its hook, counts once", async (t) => {
  const f = fixture(t);
  const loop = await changesAsked(f);
  const findings = f.sent.at(-1)!;
  f.failedTurn(f.builder, "API Error: Request timed out.");
  await loop.poll();
  f.registry.threads.recordReply(f.builder, f.now);
  f.tick(61_000);
  await loop.poll();
  assert.match(phaseNote(f.review()), /\(1 in a row,/);
  f.tick(60_000);
  await loop.poll();
  assert.equal(f.sent.at(-1)!.message.text, findings.message.text, "the findings go again 2 minutes after the failure, not 5");
});

test("a builder whose turn gives an incomplete answer and then fails on its model gets its findings again at the retry", async (t) => {
  const f = fixture(t);
  const loop = await changesAsked(f);
  const findings = f.sent.at(-1)!;
  f.replies.set(f.builder, [answers(f.review(), [])]);
  f.failedTurn(f.builder, "API Error: Request timed out.");
  await loop.poll();
  assert.match(phaseNote(f.review()), /\(1 in a row,/);
  const failing = structuredClone(f.review().phase);
  for (let i = 0; i < 3; i++) {
    f.tick(10_000);
    await loop.poll();
    assert.deepEqual(f.review().phase, failing, "the answer from the failed turn neither clears the failure nor moves its retry");
  }
  f.tick(2 * 60_000);
  await loop.poll();
  assert.equal(f.sent.at(-1)!.message.text, findings.message.text);
  assert.equal(f.sent.length, 3);
});

test("a builder that answers after a model failure is no longer failing while the loop waits for its push", async (t) => {
  const f = fixture(t);
  const loop = await changesAsked(f);
  f.failedTurn(f.builder, "API Error: Request timed out.");
  await loop.poll();
  f.tick(2 * 60_000);
  await loop.poll();
  f.reply(f.builder, answers(f.review(), [{ id: "F1", action: "fixed", reason: "Added a TTL." }]));
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "fixing" });
  assert.equal(phaseNote(f.review()), "");
});

test("a Claude builder whose turn ends with a background shell running is read from its transcript, though it stays working", async (t) => {
  const f = fixture(t);
  const loop = await changesAsked(f);
  assert.equal(f.review().phase.kind, "fixing");
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, head: head2 } };
  heldTurn(f, answers(f.review(), [{ id: "F1", action: "fixed", reason: "Added a 5-minute TTL." }]));
  assert.equal(f.registry.threads.thread(f.builder)!.working, true, "heartbeats keep the builder working");
  assert.equal(f.registry.threads.thread(f.builder)!.lastReplyAt, null, "no turn end was reported");
  await loop.poll();
  assert.equal(f.review().phase.kind, "reviewing");
  assert.deepEqual(f.review().rounds[0]!.answers, [{ id: "F1", action: "fixed", reason: "Added a 5-minute TTL." }]);
  assert.match(f.sent.at(-1)!.message.text, /F1: fixed\. Added a 5-minute TTL\./);
});

test("a Claude builder whose turn ends with a background shell running and no answer gets a reminder after the grace", async (t) => {
  const f = fixture(t);
  const loop = await changesAsked(f);
  const sent = f.sent.length;
  heldTurn(f, "Started the tests in the background.");
  await loop.poll();
  assert.equal(f.sent.length, sent, "no reminder within the grace a transcript may lag the turn's end by");
  f.tick(60_000);
  await loop.poll();
  assert.equal(f.sent.length, sent + 1);
  assert.equal(f.sent.at(-1)!.to, f.builder);
  assert.match(f.sent.at(-1)!.message.text, /no nexus-review-answers block/);
  assert.equal(f.review().nudges, 1);
  assert.equal(f.registry.threads.thread(f.builder)!.working, true);

  f.tick(3 * 60 * 60_000 + 1);
  await loop.poll();
  assert.deepEqual((f.review().phase as { reasons: string[] }).reasons, ["The builder gave no answer Nexus could read within 3 hours in round 1."]);
});

test("a Claude builder that starts a newer turn after a held one gets no reminder until that turn ends too", async (t) => {
  const f = fixture(t);
  const loop = await changesAsked(f);
  const sent = f.sent.length;
  heldTurn(f, "Started the tests in the background.");
  workerRead(f, [{ kind: "task", at: f.now, toolUseId: "b1", status: "completed", summary: "Background command finished", result: null }], ["session.turn-started"]);
  f.tick(61_000);
  await loop.poll();
  assert.equal(f.sent.length, sent, "no reminder while the turn the finished shell started runs");
  heldTurn(f, "The tests pass.");
  f.tick(60_000);
  await loop.poll();
  assert.equal(f.sent.length, sent + 1);
  assert.match(f.sent.at(-1)!.message.text, /no nexus-review-answers block/);
});

test("a Claude builder that answers it fixed findings in a turn that has not ended is waited on, and asks the person after the hours", async (t) => {
  const f = fixture(t);
  const loop = await changesAsked(f);
  const sent = f.sent.length;
  const text = answers(f.review(), [{ id: "F1", action: "fixed", reason: "Added a 5-minute TTL." }]);
  f.replies.set(f.builder, [text]);
  f.tick(1_000);
  workerRead(f, [{ kind: "reply", at: f.now, text }], ["session.turn-started"]);
  f.tick(20 * 60_000);
  await loop.poll();
  assert.equal(f.review().phase.kind, "fixing");
  assert.equal(f.sent.length, sent, "no reminder before the turn ends");
  f.tick(3 * 60 * 60_000);
  await loop.poll();
  assert.deepEqual((f.review().phase as { reasons: string[] }).reasons, ["The builder gave no answer Nexus could read within 3 hours in round 1."]);
});

test("a fixed failed check answered in a Claude builder's newer turn waits for that turn's end and push, not an earlier held turn's", async (t) => {
  const f = fixture(t);
  f.check = { kind: "done", passed: false, output: "1 test failed" };
  const loop = await approved(f, null);
  assert.equal(f.review().phase.kind, "fixing");
  heldTurn(f, "Started the tests in the background.");
  workerRead(f, [{ kind: "task", at: f.now, toolUseId: "b1", status: "completed", summary: "Background command finished", result: null }], ["session.turn-started"]);
  f.tick(11 * 60_000);
  const text = answers(f.review(), [{ id: "CHECK", action: "fixed", reason: "Fixed the failing test." }]);
  f.replies.set(f.builder, [...f.replies.get(f.builder) ?? [], text]);
  workerRead(f, [{ kind: "reply", at: f.now, text }], []);
  f.tick(1_000);
  await loop.poll();
  assert.equal(f.review().phase.kind, "fixing", "the turn that answered still runs, so its push may still come");
  f.check = { kind: "done", passed: true, output: "ok" };
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, head: head2 } };
  heldTurn(f, "Pushed.");
  await loop.poll();
  assert.equal(f.review().phase.kind, "reviewing");
  assert.equal(f.review().rounds[1]!.head, head2);
});

test("a message the inbox cannot deliver yet is sent again under the same request ID, never twice", async (t) => {
  const f = fixture(t);
  const loop = f.loop();
  f.delivery = "later";
  await loop.start(f.builder, { land: null });
  await loop.poll();
  assert.equal(f.sent.length, 0);
  assert.ok(f.review().outbox);
  f.delivery = "delivered";
  await loop.poll();
  await loop.poll();
  assert.deepEqual(f.sent.map((s) => s.message.id), [`${f.review().id}:1`]);
});

test("findings for a Claude builder handing back wait in the outbox, typing nothing, and go under their request ID once the fence lifts", async (t) => {
  const typed: string[] = [];
  const probe = { async command(_: PylonId, command: PylonCommand): Promise<CommandResult> { typed.push(command.kind === "send-worker" ? command.requestId! : command.kind); return { kind: "send-worker", outcome: "sent", terminal: "t1", resumed: false }; } };
  const f = fixture(t, {
    inbox: (registry, fake) => {
      const real = agentInbox({ log: assert.fail, registry, harness: { async send() { throw new Error("a Claude builder's message never reaches the harness"); } }, probes: new Map([[node, probe]]), wake() {} });
      return (target, message) => target.id === "th-builder" ? real(target, message) : fake(target, message);
    },
  });
  workerAt(f.registry, f.builder, "started", { session: "s1" });
  observeNode(f.registry, { node, pylons: [runningPylon(f.registry.threads.thread(f.builder)!.pylonId)] });
  assert.ok(f.registry.threads.fenceWorker(f.builder, Date.now() + 60_000));
  const loop = await changesAsked(f);
  await loop.poll();
  const outbox = f.review().outbox;
  assert.equal(outbox?.to, "builder", "the findings wait for the builder");
  assert.deepEqual(typed, [], "nothing is typed while the builder hands back");
  assert.ok(f.registry.threads.liftFence(f.builder));
  await loop.poll();
  assert.deepEqual(typed, [outbox!.id]);
  assert.equal(f.review().outbox, null);
});

test("a reply that came while a delivered message was not yet cleared is still read after a crash", async (t) => {
  const f = fixture(t);
  const loop = f.loop();
  f.delivery = "later";
  await loop.start(f.builder, { land: null });
  await loop.poll();
  const attempted = f.review().outbox!.attempted!;
  assert.ok(attempted > 0, "the first send's start is saved before it");
  // The send went through, the reviewer answered, and the crash came before the outbox was cleared.
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  f.delivery = "delivered";
  await loop.poll();
  assert.equal(f.review().since, attempted);
  assert.notEqual(f.review().phase.kind, "reviewing", "the reply that came meanwhile was read");
});

test("a message a pass was about to send when the person cancelled the review is never sent", async (t) => {
  const f = fixture(t);
  const loop = await reviewing(f);
  f.reply(f.review().reviewer, verdict(f.review(), { verdict: "changes", findings: [serious] }));
  // The pass reads GitHub once, after the send's attempt is saved and right before the send.
  const held = f.holdPolls(0);
  const pass = loop.poll();
  await held.entered;
  assert.notEqual(f.review().outbox?.attempted ?? null, null, "the findings' send is under way while the pass reads GitHub");
  loop.cancel(f.builder, "nPHONE");
  held.release();
  await pass;
  await loop.poll();
  assert.equal(f.review().phase.kind, "cancelled");
  assert.deepEqual(f.sent.map((s) => s.to), [f.review().reviewer], "the builder never got the findings");
});

test("a message that waits to be delivered is not sent once the PR merged, and a PR closed before the landing merges ends closed", async (t) => {
  const f = fixture(t);
  const loop = await reviewing(f);
  f.delivery = "later";
  f.reply(f.review().reviewer, verdict(f.review(), { verdict: "changes", findings: [serious] }));
  await loop.poll();
  assert.equal(f.review().outbox?.to, "builder");
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, state: "merged" }, detail: { ...f.snapshot.detail, mergeCommit: merged } };
  f.delivery = "delivered";
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "merged" });
  assert.equal(f.sent.length, 1, "the builder never gets the findings");

  const g = fixture(t);
  g.check = { kind: "running" };
  await approved(g, "nLAPTOP");
  g.snapshot = { ...g.snapshot, pr: { ...g.snapshot.pr, state: "closed" } };
  g.watched("closed");
  g.check = { kind: "done", passed: true, output: "ok" };
  await g.loop().poll();
  assert.deepEqual(g.review().phase, { kind: "closed" });
  assert.deepEqual(g.merges, []);
  assert.ok(!g.attention().includes("decision"));
});

test("a harness, a Claude worker and a bare thread each give the replies and take the messages of their kind", async (t) => {
  const f = fixture(t, { workerBuilder: false });
  const fake = fakeHarness();
  const harness = f.registry.threads.thread(f.builder)!;
  await fake.harness.startThread({ threadId: harness.id, pylonId: harness.pylonId });
  fake.transcript(harness.id).messages.push(
    { role: "user", content: "fix it", timestamp: 1 },
    { role: "assistant", content: [{ type: "text", text: "Fixed" }, { type: "thinking", thinking: "no" }, { type: "text", text: " it." }], timestamp: 2 } as never,
  );
  const claude = f.registry.threads.thread(f.add("th-claude", true))!;
  workerAt(f.registry, claude.id, "started", { session: "s1" });
  f.registry.threads.appendWorkerRead(claude.id, { session: "s1", from: transcriptStart, entries: [{ kind: "prompt", at: 1, text: "fix it", from: "person" }, { kind: "reply", at: 2, text: "Done." }], cursor: { ...transcriptStart, offset: 1 }, reset: false, readAt: 3 });
  const bare = f.registry.threads.thread(f.add("th-check-bare", false, checkCaller, true))!;

  const replies = agentReader(f.registry, fake.harness, storedTranscripts).replies;
  assert.deepEqual(await replies(harness), ["Fixed it."]);
  assert.deepEqual(await replies(claude), ["Done."], "a Claude worker's replies are its transcript's, and never reach the harness");
  await assert.rejects(replies(bare), "a bare thread has no replies to read");
  assert.ok(!fake.calls.some(([, id]) => id === claude.id), "nothing of a Claude worker's reaches the harness");

  const woken: ThreadId[] = [];
  const inbox = agentInbox({ log: assert.fail, registry: f.registry, harness: fake.harness, probes: new Map(), wake: (th) => { woken.push(th.id); } });
  const message = { id: "rv-1:1", text: "Review this", sender: "review" as const };
  assert.equal(await inbox(harness, message), "delivered");
  assert.deepEqual(fake.calls.at(-1), ["send", harness.id, "Review this", "rv-1:1", "followUp", "review"]);
  assert.equal(await inbox(claude, message), "later", "a Claude worker whose pylon does not run takes it later");
  await assert.rejects(inbox(bare, message), "a bare thread takes no message");
  assert.deepEqual(woken, [harness.id, claude.id], "a message a bare thread refused wakes nothing");
  assert.ok(f.registry.threads.thread(claude.id)!.lastAgentActivityAt > 0);
});

test("a model failure is a harness turn's last message that stopped on an error, or a Claude worker's API error with nothing after it", async (t) => {
  const f = fixture(t, { workerBuilder: false });
  const fake = fakeHarness();
  const harness = f.registry.threads.thread(f.builder)!;
  await fake.harness.startThread({ threadId: harness.id, pylonId: harness.pylonId });
  const read = agentReader(f.registry, fake.harness, storedTranscripts).conversation;
  const failure = async (th: Thread) => (await read(th)).failure;
  fake.transcript(harness.id).messages.push({ role: "user", content: "review it", timestamp: 1 });
  for (let i = 0; i < 4; i++) fake.transcript(harness.id).messages.push({ role: "assistant", content: [], stopReason: "error", errorMessage: "Request timed out.", timestamp: 2 + i } as never);
  fake.commit(harness.id);
  assert.equal(await failure(harness), "Request timed out.");
  fake.transcript(harness.id).messages.push({ role: "assistant", content: [{ type: "text", text: "Done." }], stopReason: "stop", timestamp: 9 } as never);
  fake.commit(harness.id);
  assert.equal(await failure(harness), null, "a turn the model finished did not fail");

  const claude = f.registry.threads.thread(f.add("th-claude", true))!;
  workerAt(f.registry, claude.id, "started", { session: "s1" });
  const [overloaded] = (await readFile(new URL("../fixtures/claude-api-errors.jsonl", import.meta.url), "utf8")).split("\n").filter((line) => line !== "").slice(3).map(parseRecord);
  const append = (entries: WorkerEntry[], offset: number) => f.registry.threads.appendWorkerRead(claude.id, { session: "s1", from: { ...transcriptStart, offset: offset - 1 }, entries, cursor: { ...transcriptStart, offset }, reset: false, readAt: 3 });
  append([{ kind: "prompt", at: 1, text: "fix it", from: "person" }, ...overloaded!, { kind: "turn", at: 5, durationMs: 100 }], 1);
  assert.match((await failure(claude))!, /^API Error: 529 Overloaded\./);
  append([{ kind: "prompt", at: 6, text: "fix it", from: "other" }, { kind: "reply", at: 7, text: "Done." }], 2);
  assert.equal(await failure(claude), null);
});

test("a conversation's harness watch is stopped when its projection throws", async (t) => {
  const f = fixture(t, { workerBuilder: false });
  const fake = fakeHarness();
  const harness = f.registry.threads.thread(f.builder)!;
  await fake.harness.startThread({ threadId: harness.id, pylonId: harness.pylonId });
  fake.transcript(harness.id).messages.push({ role: "assistant", content: "not a list of parts", timestamp: 1 } as never);
  fake.commit(harness.id);
  await assert.rejects(agentReader(f.registry, fake.harness, storedTranscripts).replies(harness));
  assert.equal(fake.watching(harness.id), 0);
});

/** A fake harness behind the loop's real agent reads, whose reads of Claude transcripts `entries` counts. */
function realReads(t: import("node:test").TestContext) {
  const fake = fakeHarness();
  const counted = { entries: 0 };
  const f = fixture(t, { agentState: (registry) => agentReader({ ...registry, threads: { ...registry.threads, workerEntries: (...args) => { counted.entries++; return registry.threads.workerEntries(...args); } } }, fake.harness, storedTranscripts).state });
  /** A harness thread's turn that ended with `text`. */
  const say = (id: ThreadId, text: string) => {
    fake.transcript(id).messages.push({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: 1 } as never);
    fake.commit(id);
    f.reply(id, text);
  };
  return { f, fake, counted, say };
}

test("a step reads a waiting Claude builder's transcript once", async (t) => {
  const { f, fake, counted, say } = realReads(t);
  const loop = f.loop();
  await loop.start(f.builder, { land: null });
  await fake.harness.startThread({ threadId: f.review().reviewer, pylonId: `pylon-${f.review().reviewer}` as PylonId });
  await loop.poll();
  say(f.review().reviewer, verdict(f.review(), { verdict: "changes", findings: [serious] }));
  await loop.poll();
  assert.equal(f.review().phase.kind, "fixing");
  f.tick(1_000);
  workerRead(f, [{ kind: "reply", at: f.now, text: answers(f.review(), [{ id: "F1", action: "fixed", reason: "Added a TTL." }]) }, { kind: "turn", at: f.now, durationMs: 1_000 }], []);
  f.tick(1_000);
  counted.entries = 0;
  await loop.poll();
  assert.equal(f.review().phase.kind, "fixing", "the loop waits for the push the builder says it made");
  assert.equal(counted.entries, 1);
});

test("a Claude builder's answer that only its transcript holds is heard, though the read its session's event started came before it", async (t) => {
  const fake = fakeHarness();
  const projects = await tempDir("nexus-review-projects-");
  const file = join(projects, "-home-user-workspace-repo", "s1.jsonl");
  await mkdir(join(projects, "-home-user-workspace-repo"));
  const record = JSON.parse((await readFile(new URL("../fixtures/claude-transcript.jsonl", import.meta.url), "utf8")).split("\n")[40]!);
  const line = (text: string) => `${JSON.stringify({ ...record, uuid: randomUUID(), message: { ...record.message, id: randomUUID(), content: [{ type: "text", text }] } })}\n`;
  const probe: Pick<ProbeClient, "stream"> = {
    stream: async (_, argv) => argv[0] === claudeHook ? processStream("printf", ["[]\n"], () => {})
      : processStream(argv[0]!, argv.slice(1).map((arg) => arg === claudeProjects ? projects : arg), () => {}),
  };
  const f = fixture(t, {
    agentState(registry) {
      const claude = workerConversations({ registry, probes: new Map([[node, probe]]), log: assert.fail });
      t.after(() => claude.close());
      return agentReader(registry, fake.harness, claude).state;
    },
  });
  workerAt(f.registry, f.builder, "started", { session: "s1" });
  observeNode(f.registry, { node, pylons: [runningPylon("pylon-th-builder" as PylonId)] });
  const loop = await reviewing(f);
  const reviewer = f.review().reviewer;
  await fake.harness.startThread({ threadId: reviewer, pylonId: `pylon-${reviewer}` as PylonId });
  fake.transcript(reviewer).messages.push({ role: "assistant", content: [{ type: "text", text: verdict(f.review(), { verdict: "changes", findings: [serious] }) }], stopReason: "stop", timestamp: 1 } as never);
  fake.commit(reviewer);
  f.reply(reviewer, "");
  await loop.poll();
  assert.equal(f.review().phase.kind, "fixing");

  await writeFile(file, line("Looking at the finding."));
  f.registry.threads.reportSession(node, { sequence: (f.registry.threads.eventReceipt(node) ?? 0) + 1, time: f.now, pylon: "pylon-th-builder" as PylonId, event: { kind: "session.turn-started", session: "s1", at: f.now } });
  await until("the session's event read the transcript", () => f.registry.threads.workerEntries(f.builder).length === 1);
  await appendFile(file, line(answers(f.review(), [{ id: "F1", action: "rejected", reason: "The cache lives for one request." }])));
  const sent = f.sent.length;
  f.reply(f.builder, "");
  await loop.poll();
  assert.equal(f.review().phase.kind, "reviewing", "the answer went to the reviewer");
  assert.equal(f.sent.length, sent + 1);
  assert.equal(f.sent.at(-1)!.to, reviewer, "the builder got no reminder");
});

test("a builder that sends its answers again with only some of them keeps the others it sent", async (t) => {
  const f = fixture(t);
  const loop = await reviewing(f);
  const reviewer = f.review().reviewer;
  f.reply(reviewer, verdict(f.review(), { verdict: "changes", findings: [serious, { ...serious, id: "F2", summary: "The cache has no bound" }] }));
  await loop.poll();
  f.reply(f.builder, answers(f.review(), [{ id: "F1", action: "fixed", reason: "Added a TTL." }, { id: "F2", action: "rejected", reason: "It holds one key." }]));
  f.reply(f.builder, answers(f.review(), [{ id: "F1", action: "fixed", reason: "Added a 5-minute TTL." }]));
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, head: head2 } };
  await loop.poll();
  assert.equal(f.review().phase.kind, "reviewing");
  assert.deepEqual(f.review().rounds[0]!.answers, [{ id: "F1", action: "fixed", reason: "Added a 5-minute TTL." }, { id: "F2", action: "rejected", reason: "It holds one key." }]);
});

test("a harness reviewer that ended no turn since the request is not read", async (t) => {
  const { f, fake, say } = realReads(t);
  const loop = await reviewing(f);
  const reviewer = f.review().reviewer;
  await fake.harness.startThread({ threadId: reviewer, pylonId: `pylon-${reviewer}` as PylonId });
  for (let i = 0; i < 3; i++) {
    await loop.poll();
    f.tick(15_000);
  }
  const watches = () => fake.calls.filter(([kind, id]) => kind === "watch" && id === reviewer).length;
  assert.equal(watches(), 0);
  say(reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.equal(watches(), 1, "the turn that ended is read");
  assert.deepEqual(f.review().phase, { kind: "approved" });
});

test("a message a step queued after it read the PR is stamped and sent with no other read in that pass", async (t) => {
  const f = fixture(t);
  const loop = await changesAsked(f);
  f.reply(f.builder, answers(f.review(), [{ id: "F1", action: "fixed", reason: "Added a TTL." }]));
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, head: head2 } };
  const before = f.polls;
  await loop.poll();
  assert.equal(f.sent.at(-1)!.to, f.review().reviewer, "the next round went to the reviewer");
  assert.equal(f.review().outbox, null);
  assert.equal(f.polls - before, 1);
});

test("a conflict answered as fixed with no push gets a reminder to push once the push grace ends, not the person", async (t) => {
  const f = fixture(t);
  conflicting(f);
  const loop = await approved(f, "nLAPTOP");
  f.reply(f.builder, answers(f.review(), [{ id: "CONFLICT", action: "fixed", reason: "Rebased onto main." }]));
  f.tick(10 * 60_000);
  await loop.poll();
  assert.equal(f.review().phase.kind, "fixing");
  assert.match(f.sent.at(-1)!.message.text, new RegExp(`the pull request's head is still ${head1}\\. Push the fixes\\.`));
});

test("a reviewer asked to quote is reminded of the nexus-quote block, and a pull request closed meanwhile ends the review", async (t) => {
  const f = fixture(t, { repo: "acme/app" });
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, body: "Adds a cache." } };
  const loop = await reviewing(f, { land: "nLAPTOP" });
  f.reply(f.review().reviewer, verdict(f.review(), { notCheckedLive: null }));
  await loop.poll();
  f.reply(f.builder, declined(f.review()));
  await loop.poll();
  loop.land(f.builder, "nLAPTOP", head1);
  await loop.poll();
  f.reply(f.review().reviewer, "Nothing to quote.");
  await loop.poll();
  assert.equal(f.review().phase.kind, "quoting");
  assert.match(f.sent.at(-1)!.message.text, /no nexus-quote block with the token/, "the reminder names the block the request asked for");
  f.watched("closed");
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "closed" });
  assert.deepEqual(f.merges, []);
});

test("both reviewers get the builder's brief, cut at 8,000 characters, so a change that leaves out what it asked for can be found", async (t) => {
  const f = fixture(t, { secondReview: { always: true }, secrets: claudeToken });
  await reviewing(f);
  const first = f.sent.find((s) => s.to === f.review().reviewer)!.message.text;
  assert.match(first, /The brief the builder was given, which says what the change must do\. .*\n<brief>\nfix it\n<\/brief>/);
  assert.match(f.started[1]!.request.claude!, /<brief>\nfix it\n<\/brief>/, "the second reviewer gets the same brief");

  const g = fixture(t, { workerBuilder: false, secrets: claudeToken });
  g.briefs.set(g.builder, "x".repeat(9_000));
  await reviewing(g);
  assert.equal(g.review().brief, "x".repeat(8_000), "a harness builder's first message, cut at 8,000 characters");
  assert.match(g.started[0]!.request.claude!, new RegExp(`<brief>\\n${"x".repeat(8_000)}\\n</brief>`));
});

test("a builder's brief is its Claude worker's prompt or its harness conversation's first message, and a bare thread has none", async (t) => {
  const f = fixture(t, { workerBuilder: false });
  const fake = fakeHarness();
  const harness = f.registry.threads.thread(f.builder)!;
  await fake.harness.startThread({ threadId: harness.id, pylonId: harness.pylonId });
  fake.transcript(harness.id).messages.push({ role: "user", content: "Add the cache", timestamp: 1 }, { role: "user", content: "and a TTL", timestamp: 2 });
  const brief = agentReader(f.registry, fake.harness, storedTranscripts).brief;
  assert.equal(await brief(harness), "Add the cache");
  assert.equal(await brief(f.registry.threads.thread(f.add("th-claude", true))!), "fix it");
  assert.equal(await brief(f.registry.threads.thread(f.add("th-check-bare", false, checkCaller, true))!), null);
});

/**
 * A review on a shared install whose reviewer was made beside its builder on a node with `committed` of 16 GiB taken,
 * which holds it in the node's line when the reviewer's 4 GiB do not fit, and whose pylon nothing boots until a test does.
 */
async function sharedReviewer(t: import("node:test").TestContext, committed: number) {
  const login = tailnet.alice.UserProfile!.LoginName as Person;
  const people = peopleOf({ [login]: "admin" });
  const s = await testApi(t, { people });
  s.callAs(alice);
  assert.equal((await s.call("POST", "/v1/projects", sharedProject)).status, 201);
  assert.equal((await s.call("POST", "/v1/images", apiImage)).status, 201);
  s.registry.images.setCurrentImage(apiImage.id as ImageId);
  observeApiNode(s, "rj-firebat", { total: 16, committed: 4 });
  const builder = (await s.call("POST", "/v1/threads", { project: "acme", claude: "Alice's work" })).body as Thread;
  observeApiNode(s, "rj-firebat", { total: 16, committed }, { pylons: [runningPylon(builder.pylonId)] });
  const pr = testPr({ repo: "acme/repo", number: 7, title: "Add the cache" });
  s.registry.prWatches.savePrWatch(builder.id, { links: [{ pr, seen: [], failed: false }], commentWakes: 0, pending: null, error: null });
  const snapshot: PrSnapshot = { pr, detail: { head: head1, branch: "feature", base: "main", body: "Adds a cache.", mergeCommit: null }, failures: [], comments: [] };
  const files: ChangedFile[] = [{ path: "src/cache.ts", previous: null, patch: "@@ -0,0 +1 @@\n+export {};" }];
  const noRun = { start: async () => ({ refused: "no check in this test", room: false }), step: () => ({ kind: "void" as const }), result: () => null, discard: () => {} };
  let clock = Date.now();
  let hearing = () => {};
  const deps: ReviewDeps = {
    registry: s.registry, harnessModel: "gpt-6-astra", policy: installPolicy(people), lands: null, startThread: s.startThread, now: () => clock,
    github: { find: async () => [7], poll: async () => structuredClone(snapshot), files: async () => files, change: async () => files, behind: async () => false, has: async () => false, label: async () => ({ kind: "labelled" }) },
    inbox: async () => "delivered",
    agentState: async (target, since) => { hearing(); return { ...heard(target, s.registry.threads.workerEntries(target.id), since), replies: [], failure: null }; },
    personWrote: async () => false, brief: async () => null, runs: () => ({ checks: noRun, live: noRun }),
    release: { self: undefined, repo: "ramtinJ95/nexus", branch: "main" }, wake: () => {}, log: () => {},
  };
  let loop = reviewLoop(deps);
  t.after(() => loop.close());
  await loop.start(builder.id, { land: null });
  await loop.poll();
  const reviewer = s.registry.threads.thread(s.registry.reviews.review(builder.id)!.reviewer)!;
  const pylon = s.registry.threads.pylon(reviewer.pylonId)!;
  assert.equal(pylon.bootedAt, undefined, "nothing boots the reviewer's pylon in this test");
  /** The planner's pass over the reviewer's pylon, which marks it in its node's line while the node has no room for it. */
  const plan = () => {
    const short = wakeShort(s.registry, pylon, s.registry.nodes.node(pylon.node)!.observation!, { cap: pylonCapOf(people, login) });
    s.registry.placement.holdFor(pylon.pylonId, pylon.node, short?.for ?? null);
    return short?.why ?? null;
  };
  plan();
  return {
    s, people, login, builder, reviewer, pylon,
    phase: () => s.registry.reviews.review(builder.id)!.phase,
    inLine: () => s.registry.placement.inLine(pylon.node).includes(pylon.pylonId),
    async after(ms: number) { clock += ms; await loop.poll(); },
    /** What a planner's tick does to a pylon it holds for a reason other than room, as loop.ts does. */
    holdFor(why: string) { s.registry.placement.holdFor(pylon.pylonId, pylon.node, null); s.registry.threads.holdBoot(pylon.pylonId, reviewer.id, why); },
    boot() { s.registry.placement.holdFor(pylon.pylonId, pylon.node, null); s.registry.threads.savePylon({ ...s.registry.threads.pylon(pylon.pylonId)!, bootedAt: clock }); },
    /** The planner gives up on the pylon in a tick that weighed room, which leaves its mark in the line. */
    fail(why: string) { s.registry.threads.savePylon({ ...s.registry.threads.pylon(pylon.pylonId)!, failed: why }); },
    /** A restart of the control plane, which loses the line's marks until the planner's first pass makes them again. */
    restart() { loop.close(); s.registry.placement.holdFor(pylon.pylonId, pylon.node, null); loop = reviewLoop(deps); },
    plan,
    /** Runs `then` while the next pass reads what the reviewer did. */
    whileHearing(then: () => void) { hearing = () => { hearing = () => {}; then(); }; },
  };
}

const gaveNoAnswer = { kind: "needs-person", reasons: ["The reviewer gave no answer Nexus could read within 3 hours in round 1."] };

test("on a shared install a reviewer no node has room for is made beside its builder and held in line, and its review is not handed to the person after 30 minutes there", async (t) => {
  const r = await sharedReviewer(t, 16);
  assert.equal(r.pylon.node, "rj-firebat", "the reviewer is made beside its builder");
  assert.equal(r.inLine(), true);
  assert.match(r.plan() ?? "",
    new RegExp(`^rj-firebat has 16 of 16 GiB of memory committed, and the pylon needs 2 GiB, so it waits for memory, 2 GiB short\\. The room is held by ${r.login}'s ${r.builder.id}`));
  await r.after(31 * 60_000);
  const review = r.s.registry.reviews.review(r.builder.id)!;
  assert.deepEqual([review.phase.kind, review.reviewerStarted], ["reviewing", true], "its 30 minutes do not run while it waits in line");
  await r.after(3 * 60 * 60_000);
  assert.equal(r.phase().kind, "reviewing", "nor its 3 hours to answer");
});

test("on a shared install a reviewer whose boot is held for a missing login and never joins the line sends its review to the person after 3 hours", async (t) => {
  const r = await sharedReviewer(t, 4);
  r.holdFor("alice has no Claude login");
  await r.after(60_000);
  assert.equal(r.inLine(), false);
  await r.after(3 * 60 * 60_000 - 2 * 60_000);
  assert.equal(r.phase().kind, "reviewing", "inside 3 hours of the request");
  await r.after(2 * 60_000);
  assert.deepEqual(shown(r.phase()), gaveNoAnswer);
});

test("on a shared install a reviewer that waits 4 hours in line and boots a minute after it leaves is not handed to the person", async (t) => {
  const r = await sharedReviewer(t, 16);
  assert.equal(r.inLine(), true);
  await r.after(4 * 60 * 60_000);
  r.holdFor("the spawn has yet to boot it");
  await r.after(30_000);
  assert.equal(r.phase().kind, "reviewing", "out of line and not booted yet, its hours count from when it left");
  await r.after(30_000);
  r.boot();
  await r.after(3 * 60 * 60_000 - 2 * 60_000);
  assert.equal(r.phase().kind, "reviewing", "booted, its hours still count from when it left the line");
  await r.after(2 * 60_000);
  assert.deepEqual(shown(r.phase()), gaveNoAnswer);
});

test("on a shared install a reviewer that leaves the line after 4 hours and is then held for another reason sends its review to the person 3 hours after it left", async (t) => {
  const r = await sharedReviewer(t, 16);
  await r.after(4 * 60 * 60_000);
  r.holdFor("alice has no Claude login");
  await r.after(0);
  await r.after(3 * 60 * 60_000);
  assert.equal(r.phase().kind, "reviewing", "3 hours after it left, not over them");
  await r.after(60_000);
  assert.deepEqual(shown(r.phase()), gaveNoAnswer);
});

test("on a shared install a reviewer whose pylon the planner gives up on after 4 hours in line sends its review to the person 3 hours after it left", async (t) => {
  const r = await sharedReviewer(t, 16);
  await r.after(4 * 60 * 60_000);
  r.fail("the pylon did not boot: the node refused it");
  assert.equal(r.inLine(), true, "the tick that failed it weighed room and left its mark");
  await r.after(0);
  await r.after(3 * 60 * 60_000);
  assert.equal(r.phase().kind, "reviewing", "3 hours after it left, not over them");
  await r.after(60_000);
  assert.deepEqual(shown(r.phase()), gaveNoAnswer);
});

test("on a shared install a reviewer whose next round's request waits 4 hours while its pylon's wake waits in line is not handed to the person once it is delivered", async (t) => {
  const f = fixture(t, sharedReview);
  const loop = await changesAsked(f);
  const pylon = f.registry.threads.pylon(f.registry.threads.thread(f.review().reviewer)!.pylonId)!;
  f.registry.placement.holdFor(pylon.pylonId, pylon.node, "memory");
  f.delivery = "later";
  f.reply(f.builder, answers(f.review(), [{ id: "F1", action: "fixed", reason: "Added a TTL." }]));
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, head: head2 } };
  await loop.poll();
  await loop.poll();
  assert.deepEqual([f.review().rounds.length, f.review().outbox?.to], [2, "reviewer"], "round 2's request waits for the reviewer's pylon");
  f.tick(4 * 60 * 60_000);
  await loop.poll();
  f.registry.placement.holdFor(pylon.pylonId, pylon.node, null);
  f.delivery = "delivered";
  await loop.poll();
  assert.equal(f.review().outbox, null, "the woken pylon took the request");
  f.tick(3 * 60 * 60_000);
  await loop.poll();
  assert.equal(f.review().phase.kind, "reviewing", "its hours count from when it left the line, not from the request");
  f.tick(60_000);
  await loop.poll();
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: ["The reviewer gave no answer Nexus could read within 3 hours in round 2."] });
});

test("on a shared install a reviewer held 4 hours for its owner's cap is not handed to the person when it leaves", async (t) => {
  const r = await sharedReviewer(t, 4);
  r.s.registry.placement.holdFor(r.pylon.pylonId, r.pylon.node, "cap");
  await r.after(4 * 60 * 60_000);
  r.holdFor("the spawn has yet to boot it");
  await r.after(0);
  await r.after(3 * 60 * 60_000);
  assert.equal(r.phase().kind, "reviewing", "time held for the cap counts no more than time in line for memory");
  await r.after(60_000);
  assert.deepEqual(shown(r.phase()), gaveNoAnswer);
});

test("on a shared install a reviewer the planner puts in line while a pass reads it is not handed to the person in that pass", async (t) => {
  const r = await sharedReviewer(t, 4);
  r.holdFor("alice has no Claude login");
  await r.after(0);
  observeApiNode(r.s, "rj-firebat", { total: 16, committed: 16 }, { pylons: [runningPylon(r.builder.pylonId)] });
  r.whileHearing(() => { r.plan(); });
  await r.after(3 * 60 * 60_000 + 60_000);
  assert.equal(r.inLine(), true);
  assert.equal(r.phase().kind, "reviewing", "its hours stop once it is in line, whenever in the pass the planner put it there");
});

test("on a shared install a restart that loses the line counts no time the reviewer waited in it, and gives it 3 hours from the restart", async (t) => {
  const r = await sharedReviewer(t, 16);
  await r.after(4 * 60 * 60_000);
  r.restart();
  await r.after(0);
  assert.equal(r.phase().kind, "reviewing", "a pass before the planner's first marks the line again");
  r.plan();
  assert.equal(r.inLine(), true, "the planner's first pass marks the line again");
  await r.after(60 * 60_000);
  assert.equal(r.phase().kind, "reviewing", "in line again after the restart");
  r.holdFor("alice has no Claude login");
  await r.after(0);
  await r.after(3 * 60 * 60_000);
  assert.equal(r.phase().kind, "reviewing", "3 hours after it left the line again");
  await r.after(60_000);
  assert.deepEqual(shown(r.phase()), gaveNoAnswer);
});

test("on an install without people the reviewer's 3 hours count from the request, across a restart too", async (t) => {
  const f = fixture(t);
  const first = await reviewing(f);
  f.tick(2 * 60 * 60_000);
  await first.poll();
  first.close();
  const loop = f.loop();
  t.after(() => loop.close());
  f.tick(60 * 60_000);
  await loop.poll();
  assert.equal(f.review().phase.kind, "reviewing", "3 hours after the request, not over them");
  f.tick(1);
  await loop.poll();
  assert.deepEqual(shown(f.review().phase), gaveNoAnswer);
});

test("on a shared install a reviewer that left the line 2 hours before a restart and is held for another reason goes to the person 1 hour after the restart", async (t) => {
  const r = await sharedReviewer(t, 16);
  await r.after(4 * 60 * 60_000);
  r.holdFor("alice has no Claude login");
  await r.after(0);
  await r.after(2 * 60 * 60_000);
  r.restart();
  await r.after(0);
  assert.equal(r.inLine(), false, "held for its login, the planner puts it in no line");
  await r.after(60 * 60_000);
  assert.equal(r.phase().kind, "reviewing", "3 hours after it left, not over them");
  await r.after(1);
  assert.deepEqual(shown(r.phase()), gaveNoAnswer, "its hours went on from when it left, not from the restart");
});

test("on a shared install a reviewer that left the line, waited in it again and stays there across a restart is not handed to the person", async (t) => {
  const r = await sharedReviewer(t, 16);
  await r.after(4 * 60 * 60_000);
  r.holdFor("alice has no Claude login");
  await r.after(0);
  await r.after(2 * 60 * 60_000);
  r.plan();
  assert.equal(r.inLine(), true);
  await r.after(0);
  await r.after(2 * 60 * 60_000);
  r.restart();
  await r.after(0);
  assert.equal(r.phase().kind, "reviewing", "a pass before the planner's first counts no time from when it first left");
  r.plan();
  await r.after(4 * 60 * 60_000);
  assert.equal(r.phase().kind, "reviewing", "nor any time in line after the restart");
});

test("on a shared install a review saved without the line's mark counts its reviewer's 3 hours from the restart, once", async (t) => {
  const r = await sharedReviewer(t, 4);
  r.holdFor("alice has no Claude login");
  await r.after(0);
  await r.after(2 * 60 * 60_000);
  const { lineLeft: _, ...unmarked } = r.s.registry.reviews.review(r.builder.id)!;
  r.s.registry.reviews.saveReview(unmarked);
  r.restart();
  await r.after(0);
  await r.after(2 * 60 * 60_000);
  assert.equal(r.phase().kind, "reviewing", "4 hours after the request, its hours count from the restart");
  r.restart();
  await r.after(60 * 60_000);
  assert.equal(r.phase().kind, "reviewing", "3 hours after the first restart, not over them");
  await r.after(1);
  assert.deepEqual(shown(r.phase()), gaveNoAnswer, "a second restart gives no more hours");
});

test("on a shared install a reviewer that waits in line again between passes and leaves while a pass reads it gets 3 hours from then", async (t) => {
  const r = await sharedReviewer(t, 16);
  await r.after(4 * 60 * 60_000);
  r.holdFor("alice has no Claude login");
  await r.after(0);
  await r.after(2 * 60 * 60_000);
  r.plan();
  assert.equal(r.inLine(), true);
  r.whileHearing(() => { r.holdFor("alice has no Claude login"); });
  await r.after(2 * 60 * 60_000);
  assert.equal(r.inLine(), false);
  assert.equal(r.phase().kind, "reviewing", "the pass saw it in line before it left, so its hours count from then");
});
