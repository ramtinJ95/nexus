import { test } from "node:test";
import assert from "node:assert/strict";
import type { ThreadId } from "../foundation/ids.ts";
import type { Finding, Review, Round, Verdict } from "../contract/reviews.ts";
import { testReview } from "../test-support/registry-kit.ts";
import { builderFindings, builderNotes, nextRound, quoteRequest, reminder, reviewerRequest } from "./prompts.ts";

const [h1, h2] = ["1".repeat(40), "2".repeat(40)];
const f1: Finding = { id: "F1", priority: "P1", where: "src/a.ts:3", summary: "Off by one", detail: "The loop stops early.\nStart at 0." };
const f2: Finding = { id: "F2", priority: "P3", summary: "Rename x" };
const verdict = (findings: Finding[]): Verdict => ({ token: "rv-1:t", verdict: findings.some((f) => f.priority !== "P3") ? "changes" : "approve", findings, reserved: [], notCheckedLive: null });
const second: Review["second"] = { kind: "worker", rule: "always", thread: "th-second" as ThreadId, model: "claude-sonnet-5-5", expect: "rv-1:s", asked: "", since: 0, nudges: 0, outbox: null };
const detail = { head: h1, base: "main", body: "Adds a cache.\n\nNot checked live: the eviction under load." };
const at = (round: Partial<Round>, over: Partial<Review> = {}) => testReview({ rounds: [{ head: h1, verdict: null, check: null, answers: null, ...round }], ...over });
const twoRounds = (previous: Partial<Round>, head: string, over: Partial<Review> = {}) =>
  testReview({ rounds: [{ head: h1, base: "main", verdict: null, check: null, answers: null, ...previous }, { head, verdict: null, check: null, answers: null }], ...over });

test("reviewers are warned about template dependency freshness on initial and later checkouts", () => {
  const previous: Round = { head: h1, base: "main", verdict: verdict([f1]), check: null, answers: [{ id: "F1", action: "fixed", reason: "Done." }] };
  const review = twoRounds(previous, h2);
  for (const message of [
    reviewerRequest(review, detail, "rv-1:a", "gpt-6-astra", true),
    reviewerRequest(review, detail, "rv-1:a", "claude-opus-5-5", true),
    ...(["first", "second"] as const).map((seat) => nextRound(review, previous, "rv-1:b", "main", seat)),
  ]) {
    assert.match(message, /dependencies match this commit's lockfiles/);
    assert.match(message, /\.nexus\/resume/);
    assert.match(message, /10 seconds/);
    assert.match(message, /report the tests as blocked/);
  }
});

test("both reviewer seats and a landing quote receive the complete long PR description", () => {
  for (const length of [11_946, 65_536]) {
    const tail = "\n| heavy cavalry | win |\n\nNot checked live: combat under real multiplayer traffic.";
    const body = "Matchup evidence:\n".padEnd(length - tail.length, "x") + tail;
    const long = { ...detail, body };
    const review = testReview();
    const messages = [
      ...["gpt-6-astra", "claude-opus-5-5"].map((model) => reviewerRequest(review, long, "rv-1:a", model, true)),
      quoteRequest(review, { ...long, branch: "cache" } as never, "rv-1:q"),
    ];
    for (const message of messages) {
      const supplied = message.split("<description>\n")[1]!.split("\n</description>")[0];
      assert.equal(supplied, body, "evidence and the live-check statement at the tail must not be cut off");
    }
  }
});

test("every review prompt keeps its text", (t) => {
  const prompts: Record<string, string> = {
    "reviewer request": reviewerRequest(testReview(), detail, "rv-1:a", "gpt-6-astra", true),
    "reviewer request with a brief": reviewerRequest(testReview({ brief: "Cache the lookups." }), detail, "rv-1:a", "claude-sonnet-5-5", true),
    "reviewer request in another repository": reviewerRequest(testReview(), detail, "rv-1:a", "gpt-6-astra", false),
    "builder findings": builderFindings(at({ verdict: verdict([f1, f2]) }), "rv-1:b"),
    "builder findings from two reviewers": builderFindings(at({ verdict: verdict([f1]), secondVerdict: verdict([f1, f2]) }, { second }), "rv-1:b"),
    "builder findings of a failed check": builderFindings(at({ verdict: verdict([f2]), check: { passed: false, output: "1 failing" } }), "rv-1:b"),
    "builder findings beside a failed check": builderFindings(at({ verdict: verdict([f1]), check: { passed: false, output: "1 failing" } }), "rv-1:b"),
    "builder notes": builderNotes(at({ verdict: verdict([f2]) })),
    "builder notes from two reviewers": builderNotes(at({ verdict: verdict([f2]), secondVerdict: verdict([f2]) }, { second })),
    "next round after answers": nextRound(twoRounds({ verdict: verdict([f1]), answers: [{ id: "F1", action: "fixed", reason: "Started at 0." }] }, h2), { head: h1, base: "main", verdict: verdict([f1]), check: null, answers: [{ id: "F1", action: "fixed", reason: "Started at 0." }] }, "rv-1:c", "main", "first"),
    "next round to the second reviewer": nextRound(twoRounds({}, h2, { second }), { head: h1, base: "main", verdict: verdict([f1]), secondVerdict: verdict([f2, f1]), check: null, answers: [{ id: "F1", action: "fixed", reason: "Done." }, { id: "2.F1", action: "rejected", reason: "Not a bug." }] }, "rv-1:c", "main", "second"),
    "next round with none of yours answered": nextRound(twoRounds({}, h2, { second }), { head: h1, base: "main", verdict: verdict([f1]), secondVerdict: verdict([]), check: null, answers: [{ id: "F1", action: "fixed", reason: "Done." }] }, "rv-1:c", "main", "second"),
    "next round after a retarget": nextRound(twoRounds({}, h1), { head: h1, base: "main", verdict: verdict([]), check: null, answers: null }, "rv-1:c", "next", "first"),
    "next round after new commits": nextRound(twoRounds({}, h2), { head: h1, base: "main", verdict: verdict([]), check: null, answers: null }, "rv-1:c", "main", "first"),
    "next round after answers and a retarget": nextRound(twoRounds({}, h2), { head: h1, base: "main", verdict: verdict([f1]), check: null, answers: [{ id: "F1", action: "rejected", reason: "Fine as is." }] }, "rv-1:c", "next", "first"),
    "next round at an unmoved head": nextRound(twoRounds({}, h1), { head: h1, base: "main", verdict: verdict([f1]), check: null, answers: [{ id: "F1", action: "rejected", reason: "Fine as is." }] }, "rv-1:c", "main", "first"),
    "next round after a conflict": nextRound(twoRounds({}, h2), { head: h1, base: "main", verdict: verdict([]), check: null, answers: [], conflict: { base: "main" } }, "rv-1:c", "main", "first"),
    "builder findings of a missing statement": builderFindings(at({ verdict: verdict([f2]), check: { passed: true, output: "" }, live: { kind: "absent" }, unstated: "asked" }), "rv-1:b"),
    "quote request": quoteRequest(at({ verdict: verdict([]) }, { land: { requestedBy: "nLAPTOP" } }), { ...detail, branch: "cache" } as never, "rv-1:d"),
    "quote request with no landing asked for": quoteRequest(at({ verdict: verdict([]) }), { ...detail, branch: "cache" } as never, "rv-1:d"),
  };
  for (const phase of ["reviewing", "fixing", "quoting"] as const) {
    prompts[`reminder while ${phase}`] = reminder(phase, null, "rv-1:e");
    prompts[`reminder while ${phase}, with what is missing`] = reminder(phase, "Your answers leave F1 without a fix or a reason to reject.", "rv-1:e");
  }
  t.assert.snapshot(prompts);
});

test("a round carries every answer whole, and quotes the description while it fits beside them, or else names it on GitHub", async () => {
  const { maxMessageChars } = await import("../protocol/commands.ts");
  const one = { head: h1, base: "main", verdict: verdict([f1]), check: null, answers: [{ id: "F1", action: "fixed" as const, reason: "Done." }] };
  const long = nextRound(twoRounds({}, h2), one, "rv-1:c", "main", "first", "d".repeat(30_000));
  assert.match(long, new RegExp(`<description>\n${"d".repeat(30_000)}\n</description>`), "a long description beside one answer is quoted whole");
  // The most a reply may answer: 110 findings, each with a reason of 4000 characters, beside GitHub's longest description.
  const answers = Array.from({ length: 110 }, (_, i) => ({ id: `F${i + 1}`.padEnd(42, "x"), action: "rejected" as const, reason: `${i}`.padEnd(4_000, "r") }));
  const most = nextRound(twoRounds({}, h2), { ...one, answers }, "rv-1:c", "main", "first", "d".repeat(65_536));
  assert.ok(most.length <= maxMessageChars, `${most.length} characters`);
  for (const a of answers) assert.ok(most.includes(`${a.id}: rejected. ${a.reason}`), `${a.id} whole`);
  assert.match(most, /The current pull request description is 65536 characters, too long to quote here\..*gh pr view \d+ --json body --jq \.body/);
});

test("a round counts a tab as the two spaces it is typed as, so a description of tabs is named on GitHub sooner, and an answer's tabs are one space", async () => {
  const { maxMessageChars } = await import("../protocol/commands.ts");
  const { typeable } = await import("./inbox.ts");
  const one = { head: h1, base: "main", verdict: verdict([f1]), check: null, answers: [] };
  const answers = Array.from({ length: 100 }, (_, i) => ({ id: `F${i + 1}`, action: "rejected" as const, reason: "\t".repeat(4_000) }));
  const round = nextRound(twoRounds({}, h2), { ...one, answers }, "rv-1:c", "main", "first", "\t".repeat(65_536));
  assert.ok(typeable(round).length <= maxMessageChars, `${typeable(round).length} characters typed`);
  assert.match(round, /The current pull request description is 65536 characters, too long to quote here/);
  assert.ok(round.includes(`F1: rejected. ${" ".repeat(4_000)}`));
});

test("a quote request quotes GitHub's longest description whole, within what a message carries", async () => {
  const { maxMessageChars } = await import("../protocol/commands.ts");
  const body = "b".repeat(65_536);
  const asked = quoteRequest(at({ verdict: verdict([]) }), { ...detail, body, branch: "cache" } as never, "rv-1:d");
  assert.ok(asked.includes(`<description>\n${body}\n</description>`));
  assert.ok(asked.length <= maxMessageChars);
});
