/**
 * The review loop's conversation plumbing: per-party conversation slots, fenced-JSON request/answer handling
 * (reviewing verdicts, fixing answers, live-check quotes), outbox delivery, reminders, model-failure retry backoffs,
 * fair-share line marks, and pass throttle maps.
 *
 * The agents answer in fenced JSON blocks that echo the token of the request they answer, which this module parses
 * from their replies. Each request gets a fresh random token that only its recipient is told, so an old answer, or
 * the other agent, cannot answer it.
 * A reply that lacks the block gets a reminder, at most twice in a row, before the loop asks the person. A turn that
 * ended because the agent's model failed gets the same request again, after a wait that grows with each failure in a row.
 */
import type { Hold } from "../contract/reserved.ts";
import type { HoldCause, ModelFailure, Phase, Review, Round, Talk } from "../contract/reviews.ts";
import type { PullRequest } from "../contract/threads.ts";
import type { ThreadId } from "../foundation/ids.ts";
import type { AgentState } from "./agent-conversation.ts";
import { mint, tokenBlocks } from "./agent-protocol.ts";
import type { PrSnapshot } from "./github.ts";
import { deliverDurable, type Inbox } from "./inbox.ts";
import type { InstallPolicy } from "./install-policy.ts";
import { lineWait } from "./placement-model.ts";
import { builderFindings, fencedAnswers, nextRound, quoteRequest, reminder, type FencedAnswer } from "./prompts.ts";
import type { Registry } from "./registry.ts";
import {
  answered, approves, blocks, descriptionDigest, ended, findingsOf, gateFailure, roundsSpent, seatsFor, seatsOf,
  verdictAt, verdictsFor, type Seat,
} from "./review-model.ts";
import type { Thread } from "./thread-store.ts";

/** How long a turn's end may run ahead of its transcript before a reply without the block counts as missing it. */
const replyGraceMs = 60_000;
/** How long an agent may take to answer, or the builder to push what it says it fixed, before the loop asks the person. */
const answerMs = 3 * 60 * 60_000;
const pushGraceMs = 10 * 60_000;
/** How long GitHub may show a turn's description edit before the push that turn made, so the edit alone is not yet taken for the fix. */
const descriptionGraceMs = 2 * 60_000;
const maxNudges = 2;
/** How long the loop waits before it sends a request again after each model failure in a row. The next failure goes to the person. */
const retryMs = [2, 5, 10, 20].map((minutes) => minutes * 60_000);

/**
 * Whom the loop awaits answers from, each in its conversation: the builder and the reviewer in the review's own, and
 * the second reviewer, once its thread runs, in its own.
 */
export type Party = "builder" | "reviewer" | "second";
/** The party each reviewer seat's verdict comes from. */
export const partyAt = { first: "reviewer", second: "second" } as const satisfies Record<Seat, Party>;
export const talking = (r: Review, party: Party) => party !== "second" || r.second?.kind === "worker";
export type Awaiting = Extract<Phase, { kind: keyof typeof fencedAnswers }>;
export const awaits = (phase: Phase): phase is Awaiting => phase.kind in fencedAnswers;
export type Conversing = Talk & { failing: ModelFailure | undefined };
export interface Conversation { who: string; thread: ThreadId; talk: Conversing; with(talk: Conversing): Review }

/**
 * `party`'s conversation in `r`, and `r` with it changed. The builder's and the reviewer's model failures are kept on
 * the phase that awaits their answer, and the review's one outbox is the message for whichever its `to` names.
 */
export function conversation(r: Review, party: Party): Conversation {
  if (party === "second") {
    if (r.second?.kind !== "worker") throw new Error(`review ${r.id} has no second reviewer's conversation`);
    const { failing: _, ...second } = r.second;
    return {
      who: "second reviewer", thread: second.thread, talk: { ...second, failing: r.second.failing },
      with: ({ expect, asked, since, nudges, outbox, failing }) => ({ ...r, second: { ...second, expect, asked, since, nudges, outbox, ...failing && { failing } } }),
    };
  }
  const { phase } = r;
  const awaited = awaits(phase) && (phase.kind === "fixing" ? "builder" : "reviewer") === party ? phase : null;
  return {
    who: party, thread: r[party],
    talk: { expect: r.expect, asked: r.asked, since: r.since, nudges: r.nudges, outbox: r.outbox?.to === party ? r.outbox : null, failing: awaited?.failing },
    with({ expect, asked, since, nudges, outbox, failing }) {
      const next: Review = { ...r, expect, asked, since, nudges, outbox: outbox !== null ? { to: party, id: outbox.id, text: outbox.text, attempted: outbox.attempted } : r.outbox?.to === party ? null : r.outbox };
      if (awaited === null || awaited.failing === failing) return next;
      const { failing: _, ...kept } = awaited;
      return { ...next, phase: { ...kept, ...failing && { failing } } };
    },
  };
}

/** `r` with fields merged into its latest round. */
export const withRound = (r: Review, round: Partial<Round>): Review =>
  ({ ...r, rounds: [...r.rounds.slice(0, -1), { ...r.rounds.at(-1)!, ...round }] });

/** The check's result at `head` from any round of `r`, which every round there keeps, since the check clones that commit alone. */
export const checkedAt = (r: Review, head: string) =>
  r.rounds.findLast((round) => round.head === head && round.check !== null)?.check ?? null;

/** `r` with a round for the reviewer at `head`. The person's waiver was of the change against the latest round's base. */
const reviewRound = (r: Review, head: string, base: string): Review =>
  ({ ...r, rounds: [...r.rounds, { head, base, ...verdictsFor(seatsFor(r)), check: checkedAt(r, head), answers: null }], waiver: r.rounds.at(-1)!.base === base ? r.waiver : null });

/** The last message to `party` again, under the review's next request ID, so it keeps its token. */
export const resend = (r: Review, party: Party): Review => {
  const c = conversation(r, party);
  return { ...c.with({ ...c.talk, outbox: { id: `${r.id}:${r.sent + 1}`, text: c.talk.asked, attempted: null } }), sent: r.sent + 1 };
};

const say = (r: Review, party: Party, expect: string, nudges: number, text: (token: string) => string): Review => {
  const c = conversation(r, party);
  return resend(c.with({ ...c.talk, expect, nudges, asked: text(expect), failing: undefined }), party);
};

/** A new request to `party`, with a new token and no reminders yet. */
export const send = (r: Review, party: Party, text: (token: string) => string): Review => say(r, party, mint(r.id), 0, text);

/** A reminder to `party`, which keeps the token its answer must echo. */
export const remind = (r: Review, party: Party, text: (token: string) => string): Review => {
  const { expect, nudges } = conversation(r, party).talk;
  return say(r, party, expect, nudges + 1, text);
};

/** The round's findings go to the builder, who owes an answer to each. */
export const toBuilder = (r: Review): Review => send({ ...r, phase: { kind: "fixing" } }, "builder", (token) => builderFindings(r, token));

// The builder's or the first reviewer's message goes before the second reviewer's.
/** The next party with a queued outbox message (builder or first reviewer before second reviewer), or undefined. */
export const outboxParty = (r: Review): Party | undefined =>
  (["builder", "reviewer", "second"] as const).find((party) => talking(r, party) && conversation(r, party).talk.outbox != null);

/** Tracks when each key was last acted on, so repeated passes act at most once per `intervalMs`. */
export function throttle(intervalMs: number, now: () => number) {
  const last = new Map<string, number>();
  return {
    due: (key: string) => now() - (last.get(key) ?? -Infinity) >= intervalMs,
    mark: (key: string) => { last.set(key, now()); },
    clear: (key: string) => { last.delete(key); },
  };
}

export interface ReviewTalkDeps {
  threads: Pick<Registry["threads"], "thread" | "pylon" | "bootHold">;
  placement: Pick<Registry["placement"], "heldFor">;
  reviews: Pick<Registry["reviews"], "isCurrentReview">;
  inbox: Inbox;
  agentState(t: Thread, since: number): Promise<AgentState>;
  policy: Pick<InstallPolicy, "fairShare">;
  startedAt: number;
  now: () => number;
  readPr(r: Review): Promise<PrSnapshot>;
  outside(r: Review, state: PullRequest["state"] | undefined): Review | null;
  endedOnGitHub(r: Review): Promise<Review | null>;
  toPerson(r: Review, cause: HoldCause, ...items: (Hold | string)[]): Review;
  ranOut(r: Review, ...items: (Hold | string)[]): Review;
  checking(): Phase;
  carryApproval(r: Review, head: string, base: string): Promise<Review | null>;
  joinSecond(r: Review): Promise<Review>;
}

export function reviewTalk({
  threads, placement, reviews, inbox, agentState, policy, startedAt, now, readPr, outside, endedOnGitHub, toPerson, ranOut, checking, carryApproval, joinSecond,
}: ReviewTalkDeps) {
  const lineRegistry = { threads, placement };

  /**
   * Null while the reviewer's pylon waits in its node's line, for memory or for its owner's cap, even while the request
   * to it waits to be delivered, and otherwise when it left, as `r` marks it or as of now if `r` marks it in line. A
   * pylon the planner gave up on waits in no line, whatever mark it kept. The line forms again on the planner's first
   * pass after a restart, so a review first seen outside it counts from this control plane's start, and saves that.
   */
  function lineLeft(r: Review): number | null {
    const t = threads.thread(r.reviewer);
    const pylon = t === undefined ? undefined : threads.pylon(t.pylonId);
    if (pylon !== undefined && lineWait(lineRegistry, pylon) !== null) return null;
    return r.lineLeft === undefined ? startedAt : r.lineLeft ?? now();
  }

  /** `r` with the line's mark a step saves: on a shared install's review until it ends, and on no other. */
  function marked(r: Review): Review {
    const { lineLeft: kept, ...rest } = r;
    const mark = policy.fairShare && !ended(r) ? lineLeft(r) : undefined;
    if (mark === kept) return r;
    return mark === undefined ? rest : { ...rest, lineLeft: mark };
  }

  /**
   * When the wait for `party`'s answer counts from, or null while it does not count. On a shared install no time counts
   * while the reviewer's pylon waits in its node's line, and outside it the wait counts, booted or not, from the later
   * of the request and when the pylon left the line.
   */
  function answerFrom(r: Review, party: Party, since: number): number | null {
    if (party !== "reviewer" || !policy.fairShare) return since;
    // Read again, as the planner may have marked the line while the step awaited.
    const left = lineLeft(r);
    return left === null ? null : Math.max(since, left);
  }

  /** What `party` did since the loop's last message to it, and its `answer` blocks with its token merged, or null. */
  async function hear<T extends { token: string }>(r: Review, party: Party, answer: FencedAnswer<T>) {
    const c = conversation(r, party);
    const state = await agentState(threads.thread(c.thread)!, c.talk.since);
    const blocks = state.mayAnswer ? tokenBlocks(state.replies, answer.fence, answer.schema, c.talk.expect) : [];
    return { state, answer: blocks.length === 0 ? null : answer.merge(blocks) };
  }

  /**
   * Waits on `party`. Once a turn of it ended after the loop's last message without the answer the loop needs, it gets
   * a reminder saying what is `missing`, or that the block is, and after the last reminder, or hours of silence, the
   * loop asks the person. A turn that ended because its model failed is no reminder: the same message goes again once
   * the failure's wait is over, and after the last wait the loop asks the person.
   */
  function wait(r: Review, phase: Awaiting, party: Party, state: AgentState, missing: string | null): Review {
    const c = conversation(r, party);
    const { since, nudges, failing } = c.talk;
    const from = answerFrom(r, party, since);
    if (from !== null && now() - from > answerMs) return toPerson(r, "agent", `The ${c.who} gave no answer Nexus could read within ${answerMs / 3_600_000} hours in round ${r.rounds.length}.`);
    // Until the request goes again, `since` is before `retryAt`, and the turn that ended is the failure already counted,
    // whose end a Claude worker's transcript and its hook may each report at another time.
    if (failing !== undefined && since < failing.retryAt) return now() < failing.retryAt ? r : resend(r, party);
    const { over, failure: failed } = state;
    if (over === null || now() - over <= replyGraceMs) return r;
    if (failed !== null) {
      const count = (failing?.count ?? 0) + 1;
      if (count > retryMs.length) return toPerson(r, "agent", `The ${c.who}'s model failed ${count} times in a row (last: ${failed}), in round ${r.rounds.length}. Run nexus review again once the provider recovers.`);
      return c.with({ ...c.talk, failing: { count, last: failed, retryAt: now() + retryMs[count - 1]! } });
    }
    if (nudges >= maxNudges) return toPerson(r, "agent", `The ${c.who} ended ${maxNudges + 1} turns in a row without an answer Nexus could read, in round ${r.rounds.length}.`);
    return remind(r, party, (token) => reminder(phase.kind, missing, token));
  }

  /**
   * One reusable turn of the fenced-JSON request/answer loop for `party`: reads what `party` did since the request,
   * returns its parsed answer if present, or runs deadline / model-retry / reminder handling via `wait`.
   */
  async function awaitAnswer<T extends { token: string }>(
    r: Review,
    phase: Awaiting,
    party: Party,
    fenced: FencedAnswer<T>,
  ): Promise<{ kind: "answered"; state: AgentState; answer: T } | { kind: "waited"; review: Review; state: AgentState }> {
    const { state, answer } = await hear(r, party, fenced);
    if (answer !== null) return { kind: "answered", state, answer };
    return { kind: "waited", review: wait(r, phase, party, state, null), state };
  }

  /** Collects any new verdicts from active reviewer seats for the latest round, recording each as it arrives. */
  async function hearReviewers(r: Review): Promise<{ next: Review; heard: { seat: Seat; state: AgentState }[] }> {
    const reading = r.rounds.at(-1)!;
    // Each reviewer's verdict is recorded as it comes, and the round goes on once both are in.
    const heard: { seat: Seat; state: AgentState }[] = [];
    let next = r;
    for (const seat of seatsOf(reading).filter((seat) => verdictAt(reading, seat) === null && talking(r, partyAt[seat]))) {
      const { state, answer } = await hear(r, partyAt[seat], fencedAnswers.reviewing);
      heard.push({ seat, state });
      if (answer === null) continue;
      const c = conversation(next, partyAt[seat]);
      next = withRound(c.with({ ...c.talk, nudges: 0, failing: undefined }), seat === "first" ? { verdict: answer } : { secondVerdict: answer });
    }
    return { next, heard };
  }

  /** Applies deadline, retry, and reminder waits across each reviewer seat that has not yet answered. */
  function waitReviewers(r: Review, phase: Extract<Phase, { kind: "reviewing" }>, heard: readonly { seat: Seat; state: AgentState }[]): Review {
    for (const { seat, state } of heard) {
      const waited = wait(r, phase, partyAt[seat], state, null);
      if (waited !== r) return waited;
    }
    return r;
  }

  /**
   * Delivers the next queued outbox message (builder or first reviewer before second reviewer): stamps `attempted` on
   * its first step, confirms the PR is still open and the review is still current, then delivers durably.
   */
  async function flushOutbox(r: Review, to: Party, live: boolean): Promise<Review> {
    const c = conversation(r, to);
    const { id, text, attempted } = c.talk.outbox!;
    if (attempted === null) return c.with({ ...c.talk, outbox: { id, text, attempted: now() } });
    const gone = live ? await endedOnGitHub(r) : null;
    if (gone !== null) return gone;
    // The save would refuse a step over a land or cancel made while GitHub answered, but the message would be gone.
    if (!reviews.isCurrentReview(r)) return r;
    return await deliverDurable({ id, text }, (m) => inbox(threads.thread(c.thread)!, { ...m, sender: "review" }), () => c.with({ ...c.talk, outbox: null, since: attempted })) ?? r;
  }

  /**
   * The next round's request to each reviewer, which hears only of its own findings' answers. A second reviewer that
   * joins at this round, or starts again after the loop archived it at an approval, gets its first request instead.
   */
  async function toReviewers(r: Review, head: string, base: string): Promise<Review> {
    const previous = r.rounds.at(-1)!;
    const { detail } = await readPr(r);
    const slot = withRound(reviewRound(await joinSecond(r), head, base), { describedFrom: descriptionDigest(detail.body) });
    return seatsFor(slot).filter((seat) => talking(slot, partyAt[seat]))
      .reduce((next, seat) => send(next, partyAt[seat], (token) => nextRound(slot, previous, token, base, seat, detail.body)), { ...slot, phase: { kind: "reviewing" } } as Review);
  }

  /** The `fixing` step: awaits the builder's fenced-JSON answers, validates push/description updates, and hands back to reviewers. */
  async function fixing(r: Review, phase: Extract<Phase, { kind: "fixing" }>): Promise<Review> {
    const n = roundsSpent(r);
    const round = r.rounds.at(-1)!;
    const gate = gateFailure(round);
    const reply = await awaitAnswer(r, phase, "builder", fencedAnswers.fixing);
    if (reply.kind === "waited") return reply.review;
    const { state, answer: found } = reply;
    // A turn after the request went again that did not fail ends the model's failures in a row, though the loop may
    // still wait for the push its answer promises. An answer from before, or from the failed turn itself, does not.
    if (phase.failing !== undefined && r.since >= phase.failing.retryAt && state.ended !== null && state.failure === null) return { ...r, phase: { kind: "fixing" } };
    // Merged blocks keep an answer to an ID the builder corrected since, which answers no finding of the round.
    const answers = found.answers.filter((a) => findingsOf(round).some((f) => f.id === a.id));
    const unanswered = findingsOf(round).filter(blocks).filter((f) => !answered(f, answers));
    if (unanswered.length) return wait(r, phase, "builder", state, `Your answers leave ${unanswered.map((f) => f.id).join(", ")} without a fix or a reason to reject. Every finding needs an answer.`);
    const withAnswers = withRound(r, { answers });
    const fixed = answers.some((a) => a.action === "fixed");
    const snapshot = await readPr(r);
    if (snapshot.pr.state !== "open") return outside(withAnswers, snapshot.pr.state) ?? toPerson(withAnswers, "outside", `Pull request #${r.pr.number} was ${snapshot.pr.state} during the review.`);
    if (fixed && snapshot.detail.head === round.head) {
      // A push can land on GitHub a little after the turn that made it ends.
      if (state.over === null) return wait(r, phase, "builder", state, null);
      // A description fix needs no commit, but still needs the reviewer's judgment. It cannot clear a failed gate.
      // The statement of what could not be checked live is a description fix too, read against the description the
      // reviewer last quoted from. A round that recorded none takes the builder's word that it changed.
      const readDigest = gate?.kind === "statement" ? round.quotedFrom ?? round.describedFrom : round.describedFrom;
      const descriptionOnly = gate?.kind === "statement" ? readDigest !== descriptionDigest(snapshot.detail.body)
        : gate === null && readDigest !== undefined && readDigest !== descriptionDigest(snapshot.detail.body);
      if (now() - state.over < (descriptionOnly ? descriptionGraceMs : pushGraceMs)) return r;
      if (!descriptionOnly && gate?.kind === "statement") return wait(r, phase, "builder", state, "You answered that you fixed STATEMENT, but the pull request's description is as the reviewer read it. Edit the description on GitHub.");
      if (!descriptionOnly && (gate === null || gate.kind === "conflict")) return wait(r, phase, "builder", state, `You answered that you fixed findings, but the pull request's head is still ${round.head}. Push the fixes.`);
      // The reviewer quotes the statement from the new description at the same head, with no new round.
      if (gate?.kind === "statement") return { ...withRound(withAnswers, { unstated: "answered" }), phase: { kind: "quoting", asked: null }, nudges: 0 };
    }
    // The reviewer cannot change a gate's result, so a failed gate at an unmoved head is the person's.
    if (gate !== null && snapshot.detail.head === round.head) {
      const answer = answers.find((a) => a.id === gate.finding.id);
      return toPerson(withAnswers, "gate", { code: gate.code, text: `${gate.pushedNothing}${answer === undefined ? "." : `: ${answer.reason}`}` }, ...gate.output === null ? [] : [gate.output]);
    }
    // Commits pushed with answers that fixed nothing are still unreviewed, so only an unmoved head skips a round.
    if (snapshot.detail.head === round.head && approves(round)) return { ...withAnswers, phase: checking(), nudges: 0 };
    // A rebase for a conflict or a failed gate that left the approved change as it was needs no reviewer.
    if (snapshot.detail.head !== round.head) {
      const carried = await carryApproval(withAnswers, snapshot.detail.head, snapshot.detail.base);
      if (carried !== null) return carried;
    }
    if (n >= r.maxRounds) return ranOut(withAnswers, `The builder ${snapshot.detail.head === round.head ? "changed the description" : "pushed fixes"} after round ${n}, the last this review allows, so they are unreviewed.`);
    return await toReviewers(withAnswers, snapshot.detail.head, snapshot.detail.base);
  }

  /** The `quoting` step: sends a live-check quote request and awaits the reviewer's fenced-JSON quote. */
  async function quoting(r: Review, phase: Extract<Phase, { kind: "quoting" }>): Promise<Review> {
    if (phase.asked === null) {
      const { detail } = await readPr(r);
      return send({ ...r, phase: { kind: "quoting", asked: descriptionDigest(detail.body) } }, "reviewer", (token) => quoteRequest(r, detail, token));
    }
    const reply = await awaitAnswer(r, phase, "reviewer", fencedAnswers.quoting);
    if (reply.kind === "waited") return reply.review;
    const { verdict } = r.rounds.at(-1)!;
    return { ...withRound(r, { verdict: { ...verdict!, notCheckedLive: reply.answer.notCheckedLive }, quotedFrom: phase.asked }), phase: checking(), nudges: 0 };
  }

  return { marked, answerFrom, hear, wait, awaitAnswer, hearReviewers, waitReviewers, flushOutbox, toReviewers, steps: { fixing, quoting } };
}
