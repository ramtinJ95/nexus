import { peopleOf, solo } from "./people.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import type { SecondReview } from "../contract/projects.ts";
import { alice } from "../test-support/api-kit.ts";
import type { RolesLayer } from "../protocol/roles.ts";
import { harnessDefinitionsSchema } from "../protocol/agent-kinds.ts";
import type { ChangedFile } from "./github.ts";
import { holdRule } from "./holds.ts";
import { secondReviewRule } from "./policy.ts";
import { landing } from "./dashboard/cards.ts";
import { phaseNote } from "./wording.ts";
import { ended, findingsOf, landable, roundsSpent } from "./review-model.ts";
import type { Review } from "../contract/reviews.ts";
import { reviewerFor, secondReviewerFor } from "./review-seats.ts";
import { soloPolicy } from "./install-policy.ts";
import { defaultSecondReview } from "../contract/projects.ts";
import { reviewerCaller, senders } from "./agent-protocol.ts";
import { reviewSaidText, node, head1, head2, merged, previous, fixture, shown, saveOlder, verdict, answers, serious, released, reviewing, approved, pushed, silent, claudeToken, secondOf, secondVerdict } from "./review-kit.ts";

/** Workers control.json defines: the fake agent with no family, and two of the families the Nexus agent and Claude Code run. */
const fakeHarnesses = harnessDefinitionsSchema.parse(Object.fromEntries([["fake-acp", undefined], ["as-claude", "anthropic"], ["as-gpt", "openai"]].map(([id, family]) => [id, {
  label: id, session: { command: "node" }, install: { kind: "none" }, worker: { driver: "acp", argv: ["node", "fake-acp-agent.mjs"] }, ...family === undefined ? {} : { models: { family } },
}])));

test("a harness builder gets a Claude reviewer only where the project grants a Claude token, and its prompt runs as given", async (t) => {
  const f = fixture(t, { claudeBuilder: false });
  await assert.rejects(f.loop().start(f.builder, { land: null }), /no reviewer on another model can run/);
  const g = fixture(t, { claudeBuilder: false, secrets: [{ name: "CLAUDE_CODE_OAUTH_TOKEN", hosts: ["api.anthropic.com"] }] });
  const gLoop = g.loop();
  const review = await gLoop.start(g.builder, { land: null });
  assert.deepEqual(review.models, { builder: "gpt-6-astra", reviewer: "claude-opus-5-5" });
  await gLoop.poll();
  assert.equal(g.started[0]!.role, "reviewer", "no /poteto-mode in front of the reviewer's request");
  assert.ok(g.started[0]!.request.claude!.startsWith(senders.review.prefix));
  assert.equal(review.outbox, null, "a Claude reviewer's request is its first prompt");
});

test("a project's seats set its reviewers' effort, and a seat that names none starts at high", async (t) => {
  const projectRoles: RolesLayer = { secondReviewer: { agent: "claude-code", effort: "xhigh" } };
  const f = fixture(t, { secondReview: { always: true }, secrets: claudeToken, roles: { reviewer: { agent: "claude-code" } }, projectRoles });
  const loop = f.loop();
  await loop.start(f.builder, { land: "nLAPTOP" });
  await loop.poll();
  await loop.poll();
  assert.deepEqual(f.started.map((s) => [s.request.title.split(" ")[0], s.effort]), [["Review", "high"], ["Second", "xhigh"]]);
});

test("the first reviewer starts in a 2 GiB pylon, and the second in its project's size", async (t) => {
  const f = fixture(t, { secondReview: { always: true }, secrets: claudeToken });
  const loop = f.loop();
  await loop.start(f.builder, { land: "nLAPTOP" });
  await loop.poll();
  await loop.poll();
  assert.deepEqual(f.started.map((s) => [s.request.title.split(" ")[0], s.request.resources]), [["Review", { memoryGiB: 2 }], ["Second", undefined]]);
});

test("a project sized under 2 GiB keeps its memory for its first reviewer", async (t) => {
  const f = fixture(t);
  f.registry.projects.editProject(f.registry.threads.thread(f.builder)!.project, (p) => ({ ...p, resources: { ...p.resources, memoryGiB: 1 } }));
  const loop = f.loop();
  await loop.start(f.builder, { land: "nLAPTOP" });
  await loop.poll();
  assert.deepEqual(f.started.map((s) => s.request.resources), [{ memoryGiB: 1 }]);
});

test("a review's reviewers start at the effort their seats name even when the project's Claude grant went away after the review began", async (t) => {
  const f = fixture(t, { secondReview: { always: true }, secrets: claudeToken });
  const loop = f.loop();
  const starting = Promise.withResolvers<void>();
  f.onStart = () => starting.promise;
  await loop.start(f.builder, { land: "nLAPTOP" });
  f.registry.projects.editProject(f.registry.threads.thread(f.builder)!.project, (p) => ({ ...p, secrets: [] }));
  starting.resolve();
  await loop.poll();
  await loop.poll();
  assert.deepEqual(f.started.map((s) => [s.request.title.split(" ")[0], s.effort]), [["Review", "high"], ["Second", "high"]]);
});

const secondOn: SecondReview = { always: false, lines: 150, reserved: true };

/** A change of `lines` added lines to each of `paths`. */
const sized = (lines: number, ...paths: string[]): ChangedFile[] => paths.map((path) => ({ path, previous: null, patch: `@@ -0,0 +1,${lines} @@\n${Array.from({ length: lines }, (_, i) => `+const line${i} = ${i};`).join("\n")}` }));

test("a project without a second reviewer's setting, or a change its rule does not name, gets one reviewer as before", async (t) => {
  const f = fixture(t);
  f.files = sized(400, "src/cache.ts");
  const loop = f.loop();
  const review = await loop.start(f.builder, { land: null });
  await loop.poll();
  assert.equal(review.second, undefined);
  assert.equal(f.started.length, 1);
  assert.equal(review.rounds[0]!.secondVerdict, undefined);
  const g = fixture(t, { secondReview: secondOn, secrets: claudeToken });
  g.files = sized(20, "src/cache.ts");
  assert.equal((await g.loop().start(g.builder, { land: null })).second, undefined, "20 lines and no reserved path");
});

test("the second reviewer's rule names a change by its lines, tests and docs included, by a hold on its paths, or every change", () => {
  const rule = { always: false, lines: 150, reserved: false } as const;
  assert.equal(secondReviewRule(rule, sized(149, "src/a.ts"), true), null);
  assert.equal(secondReviewRule(rule, [...sized(100, "src/a.ts"), ...sized(50, "docs/a.md")], true), "the change has 150 changed lines, at least the 150 the project sets");
  assert.equal(secondReviewRule(rule, [{ path: "src/a.ts", previous: null, patch: "@@ -1,3 +1,3 @@\n-a\n+b\n c" }], true), null, "context lines do not count");
  assert.match(secondReviewRule(rule, [{ path: "logo.png", previous: null, patch: "" }], true)!, /GitHub shows no patch for logo.png/);
  const reserved = { always: false, lines: null, reserved: true } as const;
  assert.equal(secondReviewRule(reserved, sized(1, "src/control/policy.ts"), true), "the change has holds for the person on its paths: reserved-path:auth");
  assert.equal(secondReviewRule(reserved, sized(1, "src/control/policy.ts"), false), null, "another repository's paths are not Nexus's");
  assert.match(secondReviewRule(reserved, sized(1, ".nexus/check"), false)!, /check-changed/);
  assert.equal(secondReviewRule(reserved, sized(400, "src/a.ts"), true), null);
  assert.equal(secondReviewRule({ always: true }, sized(1, "src/a.ts"), true), "the project gives every pull request one");
});

test("each builder model gets the same first and second reviewer", () => {
  const table: [builder: { claude: boolean; model: string }, first: string, second: string][] = [
    [{ claude: true, model: "claude-opus-5-5" }, "gpt-6-astra", "claude-opus-5-5"],
    [{ claude: true, model: "claude-opus-5-5[1m]" }, "gpt-6-astra", "claude-opus-5-5"],
    [{ claude: true, model: "opus" }, "gpt-6-astra", "claude-opus-5-5"],
    [{ claude: true, model: "claude-fable-5-1" }, "gpt-6-astra", "claude-opus-5-5"],
    [{ claude: true, model: "claude-sonnet-5-5" }, "gpt-6-astra", "claude-opus-5-5"],
    [{ claude: true, model: "claude-haiku-5-5" }, "gpt-6-astra", "claude-opus-5-5"],
    [{ claude: false, model: "gpt-6-astra" }, "claude-opus-5-5", "claude-opus-5-5"],
    [{ claude: false, model: "gpt-6-astra-mini" }, "claude-opus-5-5", "claude-opus-5-5"],
  ];
  for (const [builder, first, second] of table) {
    const reviewer = reviewerFor({ agent: builder.claude ? "claude-code" : "nexus", model: builder.model }, claudeToken, "gpt-6-astra", soloPolicy);
    assert.deepEqual(reviewer, { agent: builder.claude ? "nexus" : "claude-code", model: first }, builder.model);
    assert.deepEqual(secondReviewerFor([builder.model, first], claudeToken, soloPolicy), { model: second }, builder.model);
  }
});

test("a reviewer seat can name Codex, whose worker runs on the seat's model, and a Codex builder gets a reviewer of another family", () => {
  assert.deepEqual(reviewerFor({ agent: "claude-code", model: "claude-opus-5-5" }, claudeToken, "gpt-6-astra", soloPolicy, [{ reviewer: { agent: "codex", model: "gpt-6-astra" } }]), { agent: "codex", model: "gpt-6-astra" });
  assert.deepEqual(reviewerFor({ agent: "codex", model: "gpt-6-astra" }, claudeToken, "gpt-6-astra", soloPolicy), { agent: "claude-code", model: "claude-opus-5-5" });
});

test("the second reviewer always runs Opus, even when another participant does, or refuses without a token", () => {
  assert.deepEqual(secondReviewerFor(["claude-opus-5-5", "gpt-6-astra"], claudeToken, soloPolicy), { model: "claude-opus-5-5" });
  assert.deepEqual(secondReviewerFor(["claude-fable-5-1", "gpt-6-astra"], claudeToken, soloPolicy), { model: "claude-opus-5-5" });
  assert.deepEqual(secondReviewerFor(["opus", "gpt-6-astra"], claudeToken, soloPolicy), { model: "claude-opus-5-5" }, "a builder alias does not exclude Opus");
  assert.deepEqual(secondReviewerFor(["claude-opus-5-5[1m]", "gpt-6-astra"], claudeToken, soloPolicy), { model: "claude-opus-5-5" });
  assert.match((secondReviewerFor(["claude-opus-5-5", "gpt-6-astra"], [], soloPolicy) as { why: string }).why, /harness runs only claude-opus-5-5 and gpt-6-astra, and the project grants no Claude token/);
  assert.deepEqual(secondReviewerFor(["claude-opus-5-5", "claude-opus-5-5"], claudeToken, soloPolicy), { model: "claude-opus-5-5" });
});

test("a second reviewer reads the same change beside the first, unaware of it, and the round approves only once both approve", async (t) => {
  const f = fixture(t, { secondReview: secondOn, secrets: claudeToken });
  f.files = sized(160, "src/cache.ts");
  const loop = f.loop();
  const started = await loop.start(f.builder, { land: null });
  assert.deepEqual(started.models, { builder: "claude-opus-5-5", reviewer: "gpt-6-astra" });
  await loop.poll();
  const second = secondOf(f.review());
  assert.equal(second.model, "claude-opus-5-5");
  assert.equal(second.rule, "the change has 160 changed lines, at least the 150 the project sets");
  assert.deepEqual([f.started[1]!.request.claude !== undefined, f.started[1]!.request.model, f.started[1]!.role], [true, "claude-opus-5-5", "reviewer"]);
  assert.equal(f.registry.reviews.isReviewer(second.thread), true);
  const reviewer = f.review().reviewer;
  const first = f.sent.find((s) => s.to === reviewer)!.message.text;
  assert.equal(f.started[1]!.request.claude, first.replace("you run on gpt-6-astra", "you run on claude-opus-5-5").replace(f.review().expect, second.expect), "the second gets the first's request, on its own model and token");

  f.reply(reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.equal(f.review().phase.kind, "reviewing", "one approval is not the round's");
  assert.equal(f.review().rounds[0]!.verdict?.verdict, "approve");
  assert.equal(f.review().rounds[0]!.secondVerdict, null);
  assert.ok(reviewSaidText(f.review()).includes(`the reviewer ${reviewer} on gpt-6-astra approves, and the second reviewer ${second.thread} on claude-opus-5-5 has not answered`));
  assert.equal(f.sent.filter((s) => s.to === f.builder).length, 0);

  f.reply(second.thread, secondVerdict(f.review(), { verdict: "changes", findings: [serious] }));
  await loop.poll();
  assert.equal(f.review().phase.kind, "fixing");
  const fix = f.sent.at(-1)!;
  assert.equal(fix.to, f.builder);
  assert.match(fix.message.text, /by a reviewer on gpt-6-astra and a second reviewer on claude-opus-5-5: changes requested/);
  assert.match(fix.message.text, /From the second reviewer on claude-opus-5-5:\n\n2\.F1 \(P1\) src\/cache.ts:1: The cache never expires/);
  assert.ok(reviewSaidText(f.review()).includes(`${reviewer} on gpt-6-astra approves, and the second reviewer ${second.thread} on claude-opus-5-5 asks for changes (P1)`));

  f.reply(f.builder, answers(f.review(), [{ id: "F1", action: "fixed", reason: "Wrong ID." }]));
  await loop.poll();
  assert.match(f.sent.at(-1)!.message.text, /leave 2\.F1 without a fix/, "the builder answers the second reviewer's finding by its own ID");
  f.reply(f.builder, answers(f.review(), [{ id: "2.F1", action: "fixed", reason: "Added a 5-minute TTL." }]));
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, head: head2 } };
  f.tick(10 * 60_000);
  await loop.poll();
  assert.equal(f.review().rounds.length, 2);
  assert.equal(f.review().rounds[1]!.secondVerdict, null);
  const toFirst = f.sent.filter((s) => s.to === reviewer).at(-1)!.message.text;
  const toSecond = f.sent.filter((s) => s.to === second.thread).at(-1)!.message.text;
  assert.doesNotMatch(toFirst, /TTL|2\.F1/, "the first reviewer never hears the second's findings");
  assert.match(toFirst, /The builder pushed new commits after the round you reviewed/);
  assert.match(toSecond, /The builder answered your findings:\nF1: fixed\. Added a 5-minute TTL\./);
  assert.match(toSecond, new RegExp(`git diff ${head1}..${head2}`));

  f.reply(secondOf(f.review()).thread, secondVerdict(f.review(), {}));
  await loop.poll();
  assert.equal(f.review().phase.kind, "reviewing");
  f.reply(reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "approved" });
  assert.equal(roundsSpent(f.review()), 2, "one round runs both reviewers");
  assert.ok(reviewSaidText(f.review()).includes(`round 2: the reviewer ${reviewer} on gpt-6-astra approves, and the second reviewer ${second.thread} on claude-opus-5-5 approves`));
  assert.deepEqual(f.registry.threads.events("0", { kinds: ["review.changed"] }).map((e) => e.payload.second), [undefined, ...Array(4).fill(second.thread)], "the review's events name the second reviewer once it started");
});

test("a second reviewer that never answers, answers without the block or whose model keeps failing holds the review for the person, never approving it", async (t) => {
  const silent = fixture(t, { secondReview: { always: true }, secrets: claudeToken });
  let loop = silent.loop();
  await loop.start(silent.builder, { land: null });
  await loop.poll();
  silent.reply(silent.review().reviewer, verdict(silent.review(), {}));
  await loop.poll();
  silent.tick(4 * 3_600_000);
  await loop.poll();
  assert.deepEqual(shown(silent.review().phase), { kind: "needs-person", reasons: ["The second reviewer gave no answer Nexus could read within 3 hours in round 1."] });
  assert.equal(landable(silent.review()), false);

  const garbled = fixture(t, { secondReview: { always: true }, secrets: claudeToken });
  loop = garbled.loop();
  await loop.start(garbled.builder, { land: null });
  await loop.poll();
  garbled.reply(garbled.review().reviewer, verdict(garbled.review(), {}));
  for (let i = 0; i < 3; i++) {
    garbled.reply(secondOf(garbled.review()).thread, "```nexus-review\n{\"verdict\": \"approve\"}\n```");
    await loop.poll();
  }
  assert.equal(garbled.sent.filter((s) => s.to === secondOf(garbled.review()).thread).length, 2, "two reminders, under its own token");
  assert.ok(garbled.sent.filter((s) => s.to === secondOf(garbled.review()).thread).every((s) => s.message.text.includes(secondOf(garbled.review()).expect)));
  assert.deepEqual(shown(garbled.review().phase), { kind: "needs-person", reasons: ["The second reviewer ended 3 turns in a row without an answer Nexus could read, in round 1."] });

  const failing = fixture(t, { secondReview: { always: true }, secrets: claudeToken });
  loop = failing.loop();
  await loop.start(failing.builder, { land: null });
  await loop.poll();
  failing.failedTurn(secondOf(failing.review()).thread, "overloaded_error");
  await loop.poll();
  assert.match(phaseNote(failing.review()), /the second reviewer's model is failing \(1 in a row, last: overloaded_error\)/);
  for (const wait of [2, 5, 10, 20]) {
    failing.tick(wait * 60_000);
    await loop.poll();
    assert.equal(failing.sent.at(-1)!.to, secondOf(failing.review()).thread, "the same request goes again");
    failing.failedTurn(secondOf(failing.review()).thread, "overloaded_error");
    await loop.poll();
  }
  assert.equal(failing.review().phase.kind, "needs-person");
  assert.match((failing.review().phase as { reasons: string[] }).reasons[0]!, /The second reviewer's model failed 5 times in a row/);
});

test("a second reviewer whose thread the person archives stops the review for them, and both reviewers go once it lands or is cancelled", async (t) => {
  const f = fixture(t, { secondReview: { always: true }, secrets: claudeToken });
  const loop = await reviewing(f);
  f.registry.threads.setThreadStatus(secondOf(f.review()).thread, "archived");
  await loop.poll();
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [`The second reviewer thread ${secondOf(f.review()).thread} is archived, so the review stopped.`] });

  const g = fixture(t, { secondReview: { always: true }, secrets: claudeToken });
  const cancelling = await reviewing(g);
  cancelling.cancel(g.builder, "nLAPTOP");
  assert.deepEqual([g.review().reviewer, secondOf(g.review()).thread].map((id) => g.registry.threads.thread(id)!.status), ["archived", "archived"]);
  assert.equal(secondOf(g.review()).outbox, null);

  const h = fixture(t, { secondReview: { always: true }, secrets: claudeToken });
  const landing = await reviewing(h, { land: "nLAPTOP" });
  h.reply(h.review().reviewer, verdict(h.review(), {}));
  h.reply(secondOf(h.review()).thread, secondVerdict(h.review(), {}));
  await landing.poll();
  assert.deepEqual(h.merges, [head1]);
  released(h, merged);
  await landing.poll();
  assert.deepEqual(h.review().phase, { kind: "landed", commit: merged });
  assert.deepEqual([h.builder, h.review().reviewer, secondOf(h.review()).thread].map((id) => h.registry.threads.thread(id)!.status), ["archived", "archived", "archived"]);
});

test("a review whose rule asks for a second reviewer that no other model can run says so, and holds its landing for the person to waive", async (t) => {
  const f = fixture(t, { secondReview: { always: true } });
  const loop = f.loop();
  const review = await loop.start(f.builder, { land: "nLAPTOP" });
  await loop.poll();
  assert.equal(f.started.length, 1, "the same model is never started twice");
  assert.deepEqual(review.second, { kind: "none", rule: "the project gives every pull request one", why: "the harness runs only claude-opus-5-5 and gpt-6-astra, and the project grants no Claude token for a Claude worker. Grant CLAUDE_CODE_OAUTH_TOKEN for api.anthropic.com to the project (`nexus project edit`)" });
  assert.match(reviewSaidText(review), /No second reviewer runs, though the project gives every pull request one: the harness runs only/);
  await loop.poll();
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.merges, []);
  const hold = `The project asks for an independent second reviewer, since the project gives every pull request one, and none could run: ${review.second!.kind === "none" && review.second!.why}.`;
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [hold] });
  assert.deepEqual(holdRule("no-second-reviewer"), { holdsAgain: true, waivable: true, why: "Landing on one reviewer's approval where the project asks for two is yours to accept, and pressing Land here is you accepting it." });
  loop.land(f.builder, "nLAPTOP", head1, [hold]);
  await loop.poll();
  assert.deepEqual(f.merges, [head1], "the person's waiver lands it");
});

test("a stored round of a review with a second reviewer that lacks its verdict has none, so the first reviewer's approval alone does not approve it", async (t) => {
  const f = fixture(t, { secondReview: { always: true }, secrets: claudeToken });
  const loop = await reviewing(f);
  const { secondVerdict: _, ...lost } = f.review().rounds[0]!;
  saveOlder(f, { ...f.review(), rounds: [lost] });
  assert.equal(f.review().rounds[0]!.secondVerdict, null);
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.equal(f.review().phase.kind, "reviewing");
});

test("a second reviewer's finding IDs never meet the first's, and the builder can answer every finding of both", async (t) => {
  const f = fixture(t, { secondReview: { always: true }, secrets: claudeToken });
  const loop = await reviewing(f);
  const long = "F".repeat(40);
  const many = (prefix: string) => Array.from({ length: 50 }, (_, i) => ({ ...serious, id: i === 0 ? long : `${prefix}${i}` }));
  f.reply(f.review().reviewer, verdict(f.review(), { verdict: "changes", findings: [{ ...serious, id: "2-F1" }, ...many("A").slice(1)] }));
  f.reply(secondOf(f.review()).thread, secondVerdict(f.review(), { verdict: "changes", findings: [{ ...serious, id: "F1" }, ...many("B")].slice(0, 50) }));
  await loop.poll();
  const ids = findingsOf(f.review().rounds[0]!).map((finding) => finding.id);
  assert.equal(new Set(ids).size, 100, "no two findings share an ID");
  assert.ok(ids.includes("2-F1") && ids.includes("2.F1") && ids.includes(`2.${long}`));
  f.reply(f.builder, answers(f.review(), ids.map((id) => ({ id, action: "rejected", reason: "Not a bug." }))));
  f.tick(10 * 60_000);
  await loop.poll();
  assert.equal(f.review().rounds[0]!.answers?.length, 100, "every answer reads");
  assert.equal(f.review().rounds.length, 2);
  assert.match(f.sent.filter((s) => s.to === f.review().reviewer).at(-1)!.message.text, /2-F1: rejected/, "the first reviewer's own 2-F1 answer goes to it");
  assert.doesNotMatch(f.sent.filter((s) => s.to === secondOf(f.review()).thread).at(-1)!.message.text, /2-F1|A1:/);
});

/**
 * The pull requests of 2026-11-04 whose serious bug a diff read on a second model found after Nexus's reviewer passed
 * them or while it read them: their changed files at the head with the bug, and the finding, as the builder recorded it.
 */
const missed: readonly { pr: number; files: ChangedFile[]; finding: { id: string; priority: "P1"; where: string; summary: string; detail: string } }[] = [
  {
    pr: 442,
    files: [...sized(60, "src/deploy/worker.ts"), ...sized(40, "src/deploy/plan.ts"), ...sized(9, "src/deploy/install.ts"), ...sized(130, "src/deploy/worker.test.ts"), ...sized(10, "deploy/README.md")],
    finding: { id: "F1", priority: "P1", where: "src/deploy/worker.ts:215", summary: "A read error after the stop leaves the control plane stopped", detail: "rollbackRefused stops nexus-control, then reads the registry's schema. If that read throws, the start never runs, install.ts records failed, and the control plane stays down with no API." },
  },
  {
    pr: 444,
    files: [...sized(57, "src/control/policy.ts"), ...sized(70, "src/control/review.test.ts"), ...sized(31, "docs/merge-policy.md")],
    finding: { id: "F1", priority: "P1", where: "src/control/policy.ts:40", summary: "A line added beside a guard skips the reserved path hold", detail: "changes reads only added, deleted and hunk header lines, so `if (url.searchParams.has(\"debug\")) return backend.guest(id).stream([\"sh\"]);` above the probe's authorized() check holds nothing: an unauthenticated shell into a pylon." },
  },
  {
    pr: 445,
    files: [...sized(59, "src/control/review.ts"), ...sized(130, "src/control/review.test.ts"), ...sized(31, "docs/design.md")],
    finding: { id: "F1", priority: "P1", where: "src/control/review.ts:144", summary: "A retargeted PR's next round reviews only the new commits", detail: "rewritten ignores retargeted, so after fixes on a PR retargeted from a stacked branch to main the reviewer reads git diff old..new and never the change against the new base." },
  },
];

test("each pull request a second model caught on 2026-11-04 gets a second reviewer by default, and its finding stops the approval the first reviewer gave", async (t) => {
  for (const { pr, files, finding } of missed) {
    const f = fixture(t, { secondReview: defaultSecondReview, secrets: claudeToken });
    f.files = files;
    const loop = f.loop();
    const review = await loop.start(f.builder, { land: "nLAPTOP" });
    await loop.poll();
    assert.equal(f.review().second?.kind, "worker", `#${pr} gets a second reviewer: ${f.review().second?.rule}`);
    f.reply(review.reviewer, verdict(f.review(), {}));
    f.reply(secondOf(f.review()).thread, secondVerdict(f.review(), { verdict: "changes", findings: [finding] }));
    await loop.poll();
    assert.equal(f.review().phase.kind, "fixing", `#${pr} goes back to its builder`);
    assert.deepEqual(f.merges, [], `#${pr} does not land on the first reviewer's approval`);
    assert.equal(landable(f.review()), false);
    assert.match(f.sent.at(-1)!.message.text, new RegExp(`From the second reviewer on claude-opus-5-5:\\n\\n2\\.F1 \\(P1\\) ${finding.where}: ${finding.summary}`));
  }
  assert.match(secondReviewRule(defaultSecondReview, missed[1]!.files, true)!, /^the change has 158 changed lines/);
  assert.equal(secondReviewRule({ always: false, lines: null, reserved: true }, missed[2]!.files, true), "the change has holds for the person on its paths: reserved-path:auth", "#445 changed the review loop, which holds as the policy's own code");
});

test("a pull request that grows into the second reviewer's rule in a fix round, or in a push after approval, gets one from that round on", async (t) => {
  const f = fixture(t, { secondReview: { always: false, lines: 150, reserved: false }, secrets: claudeToken });
  f.files = sized(20, "src/cache.ts");
  const loop = await reviewing(f);
  assert.equal(f.review().second, undefined);
  f.reply(f.review().reviewer, verdict(f.review(), { verdict: "changes", findings: [serious] }));
  await loop.poll();
  f.reply(f.builder, answers(f.review(), [{ id: "F1", action: "fixed", reason: "Rewrote it." }]));
  f.files = sized(200, "src/cache.ts");
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, head: head2 } };
  f.tick(10 * 60_000);
  await loop.poll();
  const second = secondOf(f.review());
  assert.equal(second.rule, "the change has 200 changed lines, at least the 150 the project sets");
  assert.equal(f.review().rounds[0]!.secondVerdict, undefined, "the round before it had none");
  assert.equal(f.review().rounds[1]!.secondVerdict, null);
  assert.match(f.started.at(-1)!.request.claude!, new RegExp(`git checkout --detach ${head2}`), "it reads the whole change at the round's head");
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.equal(f.review().phase.kind, "reviewing", "the round waits for it");
  f.reply(second.thread, secondVerdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "approved" });

  const g = fixture(t, { secondReview: { always: false, lines: 150, reserved: false }, secrets: claudeToken });
  g.files = sized(20, "src/cache.ts");
  const pushed = await approved(g, null);
  assert.deepEqual(g.review().phase, { kind: "approved" });
  g.files = sized(200, "src/cache.ts");
  const head3 = "3".repeat(40);
  g.snapshot = { ...g.snapshot, detail: { ...g.snapshot.detail, head: head3 } };
  g.watched("open");
  g.registry.prWatches.savePrWatch(g.builder, { links: [{ pr: { ...g.pr, head: head3 }, seen: [], failed: false }], commentWakes: 0, pending: null, error: null });
  await pushed.poll();
  assert.equal(g.review().rounds.at(-1)!.head, head3);
  assert.equal(secondOf(g.review()).rule, "the change has 200 changed lines, at least the 150 the project sets");
});

test("a second reviewer a node's probe is too old to start goes to the person at once, not after 30 minutes", async (t) => {
  const f = fixture(t, { secondReview: { always: true }, secrets: claudeToken });
  const old = "rj-firebat's probe cannot start a Claude session with a first prompt of 30011 characters, over the 16384 its command line takes, so it needs this release of Nexus on its probe";
  f.refuseStart = (request) => request.model === "claude-opus-5-5" ? old : null;
  const loop = await reviewing(f);
  await loop.poll();
  assert.deepEqual(f.review().second, { kind: "none", rule: "the project gives every pull request one", why: `its thread cannot start: ${old}` });
});

test("a second reviewer whose start keeps failing other than by a refusal goes the way a refused one does", async (t) => {
  const f = fixture(t, { secondReview: { always: true }, secrets: claudeToken });
  f.failStart = (request) => request.model === "claude-opus-5-5" ? "the harness is unreachable" : null;
  const loop = await reviewing(f, { land: "nLAPTOP" });
  assert.deepEqual({ ...f.review().second, since: 0, tried: 0 }, { kind: "starting", rule: "the project gives every pull request one", model: "claude-opus-5-5", since: 0, tried: 0, why: "the harness is unreachable" });
  f.tick(31 * 60_000);
  await loop.poll();
  assert.deepEqual(f.review().second, { kind: "none", rule: "the project gives every pull request one", why: "its thread did not start within 30 minutes: the harness is unreachable" });
});

test("a second reviewer whose thread does not start yet is tried again each minute, and only after 30 minutes does the review go on without it", async (t) => {
  const f = fixture(t, { secondReview: { always: true }, secrets: claudeToken });
  f.refuseStart = (request) => request.model === "claude-opus-5-5" ? "no node has room for this pylon" : null;
  const loop = await reviewing(f, { land: "nLAPTOP" });
  assert.deepEqual({ ...f.review().second, since: 0, tried: 0 }, { kind: "starting", rule: "the project gives every pull request one", model: "claude-opus-5-5", since: 0, tried: 0, why: "no node has room for this pylon" });
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.equal(f.review().phase.kind, "reviewing", "a reviewer that has not started has not approved");
  assert.match(reviewSaidText(f.review()), /the second reviewer on claude-opus-5-5 is starting, after a start that failed: no node has room/);
  f.refuseStart = () => null;
  f.tick(60_000);
  await loop.poll();
  const second = secondOf(f.review());
  assert.equal(f.started.at(-1)!.request.model, "claude-opus-5-5");
  f.reply(second.thread, secondVerdict(f.review(), {}));
  await loop.poll();
  assert.notEqual(f.review().phase.kind, "reviewing");

  const g = fixture(t, { secondReview: { always: true }, secrets: claudeToken });
  g.refuseStart = (request) => request.model === "claude-opus-5-5" ? "no node has room for this pylon" : null;
  const refused = await reviewing(g, { land: "nLAPTOP" });
  g.reply(g.review().reviewer, verdict(g.review(), {}));
  // The first reviewer's reply took the clock a minute on.
  for (let minute = 0; minute < 28; minute++) {
    g.tick(60_000);
    await refused.poll();
    assert.equal(g.review().second?.kind, "starting");
  }
  g.tick(60_000);
  await refused.poll();
  await refused.poll();
  assert.deepEqual(g.review().second, { kind: "none", rule: "the project gives every pull request one", why: "its thread did not start within 30 minutes: no node has room for this pylon" });
  assert.deepEqual(g.merges, []);
  assert.deepEqual(shown(g.review().phase), { kind: "needs-person", reasons: ["The project asks for an independent second reviewer, since the project gives every pull request one, and none could run: its thread did not start within 30 minutes: no node has room for this pylon."] });
});

test("a second reviewer is archived once both approve and the review waits on the person, and a new round starts it again", async (t) => {
  const f = fixture(t, { secondReview: { always: true }, secrets: claudeToken });
  const loop = await reviewing(f);
  const first = secondOf(f.review()).thread;
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  f.reply(first, secondVerdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "approved" });
  await loop.poll();
  assert.equal(f.registry.threads.thread(first)!.status, "archived", "its pylon can pause");
  assert.equal(f.registry.threads.thread(f.review().reviewer)!.status, "active", "the first reviewer may be asked to quote");
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, head: head2 } };
  f.registry.prWatches.savePrWatch(f.builder, { links: [{ pr: { ...f.pr, head: head2 }, seen: [], failed: false }], commentWakes: 0, pending: null, error: null });
  await loop.poll();
  assert.equal(f.review().phase.kind, "reviewing");
  const again = secondOf(f.review());
  assert.notEqual(again.thread, first, "a fresh thread reads the new head");
  assert.match(f.started.at(-1)!.request.claude!, new RegExp(`git checkout --detach ${head2}`));
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  f.reply(again.thread, secondVerdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "approved" });
});

test("a harness builder's pull request that no reviewer on another model can review raises its attention with why", async (t) => {
  const f = fixture(t, { claudeBuilder: false, autoReview: { mode: "land", enabledBy: "nLAPTOP" } });
  const loop = f.loop();
  await loop.auto(f.registry.threads.thread(f.builder)!, f.pr);
  assert.equal(f.registry.reviews.review(f.builder), null);
  assert.equal(f.registry.threads.attention(f.builder), "decision");
  assert.deepEqual(f.registry.threads.needs(f.builder).map((n) => n.kind === "unreviewed" ? [n.pr, n.why] : n.kind),
    [[7, "no review of it can start: its builder runs in the harness, and its project grants no Claude token for a reviewer on another model. Grant CLAUDE_CODE_OAUTH_TOKEN for api.anthropic.com to the project (`nexus project edit`)"]]);
});

test("on a shared install the person's review runs one Claude worker on the default model, owned as the builder is, and no second reviewer joins at any round", async (t) => {
  const f = fixture(t, { people: peopleOf({ "alice@example.com": "engineer" }), shared: true, secondReview: { always: true }, secrets: claudeToken });
  const loop = await reviewing(f);
  assert.deepEqual([f.review().reviewerKind, f.review().models.reviewer, f.review().second], ["worker", "claude-opus-5-5", undefined]);
  assert.deepEqual(f.started.map((s) => [s.caller, s.owner, s.role, s.request.claude === undefined, s.request.model]), [[reviewerCaller, f.registry.threads.thread(f.builder)!.owner, "reviewer", false, "claude-opus-5-5"]], "one reviewer, a Claude worker the builder's owner owns");
  assert.deepEqual(f.sent.map((s) => s.to), [], "its first request is its first prompt, so nothing goes through a harness conversation");
  f.reply(f.review().reviewer, verdict(f.review(), { verdict: "changes", findings: [serious] }));
  await loop.poll();
  f.reply(f.builder, answers(f.review(), [{ id: "F1", action: "fixed", reason: "Added a TTL." }]));
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, head: head2 } };
  await loop.poll();
  await loop.poll();
  assert.deepEqual([f.review().rounds.length, f.review().second, f.started.length], [2, undefined, 1], "round 2 asks the same reviewer and starts no second");
});

test("a project that seats its reviewer on Claude Code reviews a Claude builder with a Claude worker on the seat's model, and refuses without a Claude token", async (t) => {
  const projectRoles: RolesLayer = { reviewer: { agent: "claude-code", model: "claude-sonnet-5-5" } };
  const f = fixture(t, { projectRoles, roles: { reviewer: { agent: "nexus" } }, secrets: claudeToken });
  await reviewing(f);
  assert.deepEqual([f.review().reviewerKind, f.review().models.reviewer], ["worker", "claude-sonnet-5-5"]);
  assert.deepEqual(f.started.map((s) => [s.role, s.request.claude === undefined, s.request.model]), [["reviewer", false, "claude-sonnet-5-5"]]);
  const g = fixture(t, { projectRoles });
  await assert.rejects(g.loop().start(g.builder, { land: null }), /the reviewer seat names Claude Code, and the project grants no Claude token. Grant CLAUDE_CODE_OAUTH_TOKEN/);
});

test("a reviewer seat may name any worker harness: the fake agent reviews on its seat's model, and its approval holds for the person", async (t) => {
  const f = fixture(t, { harnesses: fakeHarnesses, projectRoles: { reviewer: { agent: "fake-acp", model: "m-1" } } });
  const loop = await reviewing(f, { land: "nLAPTOP" });
  assert.deepEqual([f.review().reviewerKind, f.review().reviewerHarness, f.review().models.reviewer], ["worker", "fake-acp", "m-1"]);
  assert.deepEqual(f.started.map((s) => [s.role, s.request.agent, s.request.model, s.request.claude === f.review().asked]), [["reviewer", "fake-acp", "m-1", true]], "its first request is its first prompt");
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.equal(f.review().rounds.at(-1)!.verdict?.verdict, "approve");
  assert.deepEqual(f.merges, []);
  const phase = f.review().phase;
  assert.deepEqual(phase.kind === "needs-person" && phase.holds.map((h) => h.code), ["worker-approved"], "a verdict read in its pylon lands only by the person, as a Claude reviewer's");

  const unmodelled = fixture(t, { harnesses: fakeHarnesses, projectRoles: { reviewer: { agent: "fake-acp" } } });
  await assert.rejects(unmodelled.loop().start(unmodelled.builder, { land: null }), /names fake-acp and no model/);
  const unknown = fixture(t, { harnesses: fakeHarnesses, projectRoles: { reviewer: { agent: "nosuch", model: "m-1" } } });
  await assert.rejects(unknown.loop().start(unknown.builder, { land: null }), /nosuch agent cannot run/);
});

test("other-family reviews a worker builder by its definition's model family, and refuses one whose definition names none", async (t) => {
  const cases: [builder: string, kind: Review["reviewerKind"], model: string][] = [["as-claude", "harness", "gpt-6-astra"], ["as-gpt", "worker", "claude-opus-5-5"]];
  for (const [builderHarness, kind, model] of cases) {
    const f = fixture(t, { harnesses: fakeHarnesses, builderHarness, secrets: claudeToken });
    await reviewing(f);
    assert.deepEqual([f.review().reviewerKind, f.review().reviewerHarness, f.review().models.reviewer], [kind, undefined, model], builderHarness);
  }
  const g = fixture(t, { harnesses: fakeHarnesses, builderHarness: "fake-acp", secrets: claudeToken });
  await assert.rejects(g.loop().start(g.builder, { land: null }), /the builder's agent, fake-acp, names no model family/);
});

test("a worker builder on its agent's default model, which Nexus does not know, holds its landing as its own model would", async (t) => {
  const f = fixture(t, { harnesses: fakeHarnesses, builderHarness: "as-claude", builderModel: null });
  const loop = await reviewing(f, { land: "nLAPTOP" });
  assert.deepEqual([f.review().reviewerKind, f.review().models], ["harness", { builder: "as-claude's default model", reviewer: "gpt-6-astra" }]);
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.merges, []);
  const phase = f.review().phase;
  assert.deepEqual(phase.kind === "needs-person" && phase.holds.map((h) => [h.code, h.text]), [["same-model", "The builder ran as-claude's default model, which Nexus does not know, so the reviewer may have run the same model."]]);
});

test("an install whose seats name no second reviewer starts none for a project that asks for one", async (t) => {
  const f = fixture(t, { roles: { secondReviewer: null }, secondReview: { always: true }, secrets: claudeToken });
  await (await reviewing(f)).poll();
  assert.deepEqual([f.review().reviewerKind, f.review().second, f.started.length], ["harness", undefined, 1]);
});

test("a project's or the install's second seat starts the second reviewer on the seat's model", async (t) => {
  const seat: RolesLayer = { secondReviewer: { agent: "claude-code", model: "claude-sonnet-5-5" } };
  for (const options of [{ projectRoles: seat }, { roles: seat }]) {
    const f = fixture(t, { ...options, secondReview: { always: true }, secrets: claudeToken });
    await (await reviewing(f)).poll();
    assert.equal(secondOf(f.review()).model, "claude-sonnet-5-5", Object.keys(options).join());
    assert.deepEqual([f.started.length, f.started[1]!.request.claude !== undefined, f.started[1]!.request.model], [2, true, "claude-sonnet-5-5"], Object.keys(options).join());
  }
});

test("a project's second seat without a Claude token starts the review without it, and its landing holds for the person", async (t) => {
  const f = fixture(t, { projectRoles: { secondReviewer: { agent: "claude-code", model: "claude-sonnet-5-5" } }, secondReview: { always: true } });
  const loop = await reviewing(f, { land: "nLAPTOP" });
  assert.deepEqual([f.review().reviewerKind, f.review().second?.kind, f.started.length], ["harness", "none", 1]);
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.merges, []);
  const phase = f.review().phase;
  assert.deepEqual(phase.kind === "needs-person" && phase.holds.map((h) => h.code), ["no-second-reviewer"]);
});

test("a project's Nexus reviewer seat reviews a harness builder in the harness, and its approval holds as the builder's own model", async (t) => {
  const f = fixture(t, { claudeBuilder: false, projectRoles: { reviewer: { agent: "nexus" } } });
  const loop = await reviewing(f, { land: "nLAPTOP" });
  assert.deepEqual([f.review().reviewerKind, f.review().models, f.started[0]!.request.claude], ["harness", { builder: "gpt-6-astra", reviewer: "gpt-6-astra" }, undefined]);
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.merges, []);
  const phase = f.review().phase;
  assert.deepEqual(phase.kind === "needs-person" && phase.holds.map((h) => h.code), ["same-model"]);
});

test("a project's Nexus reviewer seat lets a harness builder's pull request start its review on its own with no Claude token", async (t) => {
  const f = fixture(t, { claudeBuilder: false, projectRoles: { reviewer: { agent: "nexus" } }, autoReview: { mode: "review", enabledBy: "nLAPTOP" } });
  assert.deepEqual(f.registry.threads.needs(f.builder), [], "no attention names a missing Claude token");
  await f.loop().poll();
  assert.deepEqual([f.review().auto, f.review().pr.number, f.review().reviewerKind, f.review().models.reviewer], [true, 7, "harness", "gpt-6-astra"]);
  assert.deepEqual(f.logged.filter((line) => /review/.test(line)), []);
});

test("a solo install with the same project still reviews a Claude builder in the harness, with a second reviewer", async (t) => {
  const f = fixture(t, { secondReview: { always: true }, secrets: claudeToken });
  const loop = await reviewing(f);
  await loop.poll();
  assert.deepEqual([f.review().reviewerKind, f.review().models.reviewer, f.review().second?.kind], ["harness", "gpt-6-astra", "worker"]);
});
