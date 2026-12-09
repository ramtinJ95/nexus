/**
 * Review landing preflight, merge, rebase/retarget, pushed-head carry, and every call into `landing.ts`
 * (deploy and rollback steps, turn arbitration, and release-repo classification).
 */
import type { Hold } from "../contract/reserved.ts";
import type { HoldCause, Phase, Review } from "../contract/reviews.ts";
import type { GitHub, GitHubLanding, PrSnapshot } from "./github.ts";
import { remedyOf } from "./holds.ts";
import { landing, type LandingDeps } from "./landing.ts";
import { landingOff } from "./people.ts";
import { carryWaiver, holdsAt, staleQuote, unwaived } from "./policy.ts";
import { prWatchMs, reviewedPr, watchedPrs, watchStopped } from "./pr-watch-model.ts";
import { isOpenStatus } from "./reconcile.ts";
import type { Registry } from "./registry.ts";
import {
  changedPaths, heldForGate, landable, personPhase, pushedHead, reviewerApproved, roundsSpent, seatsOf,
  verdictsFor, type EndedKind,
} from "./review-model.ts";
import { changeAt } from "./review-holds.ts";
import { checkedAt, throttle, toBuilder, withRound } from "./review-talk.ts";
import type { Thread } from "../contract/threads.ts";

/** How long GitHub may take to push the update of a branch it accepted before the loop asks for it again. */
const updateGraceMs = 60_000;
/** How long a landing that nothing else holds waits for GitHub checks that are pending to pass, before it asks the person. */
export const githubChecksMs = 60 * 60_000;

export interface ReviewMergeDeps {
  registry: LandingDeps["registry"] & Pick<Registry, "threads" | "prWatches">;
  release: LandingDeps["release"];
  github: Pick<GitHub, "change" | "behind">;
  lands: { github: GitHubLanding; mayLand(caller: string): boolean } | null;
  now: () => number;
  readPr(r: { pr: Pick<Review["pr"], "repo" | "number"> }): Promise<PrSnapshot>;
  invalidatePr(r: Review): void;
  recordHolds(r: Review): Promise<Review | null>;
  toReviewers(r: Review, head: string, base: string): Promise<Review>;
  checking(): Phase;
  outside(r: Review, state: PrSnapshot["pr"]["state"] | undefined): Review | null;
  end(r: Review, phase: Extract<Phase, { kind: EndedKind }>): Review;
  toPerson(r: Review, cause: HoldCause, ...items: (Hold | string)[]): Review;
}

export function reviewMerge({
  registry, release, github, lands, now, readPr, invalidatePr, recordHolds, toReviewers, checking, outside, end, toPerson,
}: ReviewMergeDeps) {
  const landings = landing({ registry, release, mayLand: (caller) => lands?.mayLand(caller) ?? false, now, toPerson });
  const { deploys, ofReleaseRepo } = landings;
  /** When the loop last read the PR of each landing that waits for its GitHub checks. A restart reads it again. */
  const checkReads = throttle(prWatchMs, now);
  /** When the loop last read each capped held review's PR itself, in place of the PR watch. A restart reads it again. */
  const cappedReads = throttle(prWatchMs, now);
  /** When the loop last read the holds of each approved review's head that had none recorded. */
  const holdReads = throttle(prWatchMs, now);
  const prKey = (r: { pr: Pick<Review["pr"], "repo" | "number"> }) => `${r.pr.repo}:${r.pr.number}`;
  const watchedPr = (r: Review) => {
    const watch = registry.prWatches.prWatch(r.builder);
    return reviewedPr(r, watchedPrs(watch), watchStopped(watch));
  };

  /**
   * The builder rebases a branch that conflicts with its base, even after the last round: a rebase that keeps the
   * approved change needs no round, and one that changes it runs out of rounds when the builder pushes it.
   */
  const rebase = (r: Review, base: string): Review => toBuilder(withRound(r, { conflict: { base } }));

  /**
   * `r` with the latest round's verdict carried to `head`, pushed after it, when the change at both is the same on the
   * same base, or null when the change differs or cannot be compared, and `head` needs a round of its own.
   */
  async function carryRound(r: Review, head: string, base: string, held?: true): Promise<Review | null> {
    const round = r.rounds.at(-1)!;
    if (round.base !== base) return null;
    const [before, after] = [await changeAt(github, r, base, round.head), await changeAt(github, r, base, head)];
    if (before.kind !== "known" || after.kind !== "known" || changedPaths(before, after).length) return null;
    return { ...r, rounds: [...r.rounds, { head, base, ...verdictsFor(seatsOf(round), round), check: checkedAt(r, head), answers: null, carried: { from: round.head, ...held && { held } } }] };
  }

  /**
   * The reviewer's approval of the latest round carried to `head`, so the checks run at `head` with no reviewer round.
   * Null when the reviewer did not approve it, or the change differs.
   */
  async function carryApproval(r: Review, head: string, base: string): Promise<Review | null> {
    if (!reviewerApproved(r.rounds.at(-1)!)) return null;
    const carried = await carryRound(r, head, base);
    return carried === null ? null : { ...carried, phase: checking(), outbox: null, nudges: 0 };
  }

  /**
   * The next round reviews `head`, a head the reviewer has not seen, or the person gets it once no round is left. The
   * same change as the approved head's only runs the checks again.
   */
  async function newHead(r: Review, head: string, base: string, why: string): Promise<Review> {
    const carried = await carryApproval(r, head, base);
    if (carried !== null) return carried;
    const n = roundsSpent(r);
    if (n >= r.maxRounds) return end(r, { ...personPhase("rounds", `${why} after round ${n}, the last this review allows, so ${head} is unreviewed.`), label: { state: "adding" }, unreviewed: head });
    return await toReviewers(r, head, base);
  }

  /**
   * A head pushed after the review approved its last round or held it for the person. A review that would land gets a
   * new round, as a landing does, and so does one held only for a failed check, live check or conflict after an
   * approval, which the push may answer. One the loop gave up on otherwise stays the person's, and its reasons name the
   * new head, unless its rounds ran out and the push keeps the change they judged, which keeps the hold at that head.
   */
  async function pushedAfter(r: Review, snapshot: PrSnapshot): Promise<Review | null> {
    const head = pushedHead(r, { ...snapshot.pr, head: snapshot.detail.head });
    if (head === null) return null;
    const phase = r.phase;
    if (phase.kind !== "needs-person" || landable(r) || heldForGate(r)) return await newHead(r, head, snapshot.detail.base, `The pull request's head moved to ${head}`);
    // Its reviewer is archived, so the carried round goes to no one, and its reasons stay true of the same change.
    const carried = phase.cause === "rounds" && phase.unreviewed === undefined ? await carryRound(r, head, snapshot.detail.base, true) : null;
    if (carried !== null) return carried;
    const stale: Hold = { code: "stale-head", text: `The pull request's head moved to ${head} after this review was held, so none of its rounds reviewed that commit. Run nexus review ${r.builder} to review it.` };
    return { ...r, phase: { ...phase, ...personPhase(phase.cause, ...phase.holds.filter((h) => h.code !== "stale-head"), stale), unreviewed: head } };
  }

  /** One try at a landing's merge: the policy checked again with what GitHub says now, then the merge it authorized. */
  async function merge(r: Review, phase: Extract<Phase, { kind: "merging" }>, builder: Thread): Promise<Review> {
    const head = r.rounds.at(-1)!.head;
    // The policy is checked again with what GitHub says now, before every attempt, so the step that merges does not
    // act on the read of the step that authorized it.
    invalidatePr(r);
    const snapshot = await readPr(r);
    if (snapshot.pr.state === "closed") return end(r, { kind: "closed" });
    // The change the person pressed Land for is read at once, so a rebase after it can still be compared with it.
    if (r.waiver !== null && r.waiver.change === null && r.waiver.head === head) return { ...r, waiver: { ...r.waiver, change: await changeAt(github, r, snapshot.detail.base, head) } };
    // A landing that has authorized its merge holds the turn, which every other waits for, and the release it
    // took the turn at, which a failed deploy of its merge rolls back to.
    let previous = phase.previous;
    if (phase.authorized !== head) {
      const waiting = landings.ahead(r);
      // Its turn comes before its checks: a wait for them ends here, and begins anew if they still run when the turn comes.
      const { checks: _, previous: __, ...turn } = phase;
      if (waiting !== null) return phase.waiting === waiting && phase.checks === undefined ? r : { ...r, phase: { ...turn, waiting } };
      // Read before anything yields, so it is the release `ahead` found healthy.
      previous = landings.rollbackTarget(r);
    }
    // `left` is what the person's waiver does not get past, once carried to this head if its change is the one they
    // waived, and `why` why it did not carry. A landing that holds goes to the person with every hold, those it
    // waived too, so the person's next confirmation can name them all.
    const holds = async () => {
      if (snapshot.checksUnread) throw new Error("GitHub's checks for the head could not be read");
      // A landing that began before Nexus recorded what holds its head, or whose PR was retargeted since, reads them here.
      const held = await recordHolds(r);
      if (held === null) throw new Error("the pull request's head moved while its files were read");
      const all = [...landings.unauthorized(held, builder), ...holdsAt(held, { pr: snapshot })];
      const left = unwaived(held, all);
      const { review, why } = left.length && held.waiver !== null && held.waiver.head !== head ? carryWaiver(held, await changeAt(github, held, snapshot.detail.base, head), all) : { review: held, why: null };
      return { all, left: unwaived(review, all), review, why: why === null ? [] : [why] };
    };
    let commit: string;
    let toLand = r;
    // A retargeted PR merges another change at the same head than the one the reviewer read against its round's base.
    const { base } = r.rounds.at(-1)!;
    const retargeted = base !== undefined && snapshot.detail.base !== base;
    if (snapshot.detail.mergeCommit !== null) {
      if (snapshot.detail.head !== head) return toPerson(r, "outside", { code: "not-approved-head", text: `Pull request #${r.pr.number} merged at ${snapshot.detail.head}, not the approved ${head}, so it is not deployed.` });
      // A merge authorized into the old base does not authorize one into the new.
      if (retargeted) return toPerson(r, "outside", `Pull request #${r.pr.number} was merged outside this review into ${snapshot.detail.base}, not ${base}, the base its approval was of, so it is not deployed.`);
      // A merge this review did not authorize is someone else's, so it deploys only if the policy would have let this review merge it.
      if (phase.authorized !== head) {
        const { all, left, review, why } = await holds();
        if (left.length) return toPerson(review, "outside", `Pull request #${r.pr.number} was merged outside this review, so it is not deployed.`, ...why, ...all);
        toLand = review;
      }
      commit = snapshot.detail.mergeCommit;
    } else {
      // A landing asked for before the install became shared stops here, short of its merge.
      if (lands === null) return toPerson(r, "policy", { code: "loop", text: `${landingOff().message}.` });
      // A head pushed after the approval, such as a rebase on the PR watch's news of a conflict, gets its own round.
      if (snapshot.detail.head !== head) return await newHead(r, snapshot.detail.head, snapshot.detail.base, `The pull request's head moved to ${snapshot.detail.head}`);
      if (retargeted) return await newHead(r, head, snapshot.detail.base, `The pull request's base changed from ${base} to ${snapshot.detail.base}`);
      // Every attempt checks the whole policy again with what GitHub says now, since checks and the PR can change
      // between attempts and branch protection may not enforce them.
      const { all, left, review, why } = await holds();
      const remedy = left.length === 1 ? remedyOf(left[0]!.code) : null;
      if (remedy === "rebase") return rebase(review, snapshot.detail.base);
      // A quote the description lost since the reviewer gave it is asked for again, once per description.
      if (remedy === "quote" && staleQuote(r.rounds.at(-1)!, snapshot.detail.body)) return { ...review, phase: { kind: "quoting", asked: null } };
      // Checks still running are no one's to act on: the landing waits for them, and lands when they pass. Failed
      // ones, any other hold beside them, or an hour of waiting go to the person.
      if (left.length && snapshot.pr.checks === "pending" && left.every((h) => h.code === "github-checks")) {
        const since = phase.checks ?? now();
        if (now() - since < githubChecksMs) {
          checkReads.mark(r.id);
          // Nothing is authorized while it waits, so no other landing waits behind it.
          return phase.checks === since && phase.authorized === null ? review : { ...review, phase: { kind: "merging", authorized: null, checks: since } };
        }
        return toPerson(review, "policy", ...why, ...all.map((h) => h.code === "github-checks" ? { ...h, text: `The pull request's GitHub checks are still pending, ${Math.round((now() - since) / 60_000)} minutes after its landing began to wait for them.` } : h));
      }
      if (left.length) return toPerson(review, "policy", ...why, ...all);
      // A squash merge lands `head` on the base as it is now, so a base that moved since `head`'s check lands a
      // combination no check ran. GitHub pushes the updated head a little later, and it gets a round of its own,
      // which runs the check. An update GitHub took but never pushed is asked for again after a minute. Until then
      // nothing is authorized, so a merge of the stale head outside this review is judged as someone else's.
      if (await github.behind(r.pr.repo, snapshot.detail.base, head)) {
        if (phase.updated !== undefined && now() - phase.updated < updateGraceMs) return r;
        if (!(await lands.github.update(r.pr.repo, r.pr.number, head))) return rebase(review, snapshot.detail.base);
        invalidatePr(r);
        return { ...review, phase: { kind: "merging", authorized: null, updated: now() } };
      }
      if (phase.authorized !== head) return { ...review, phase: { kind: "merging", authorized: head, ...previous !== undefined && { previous } } };
      // A release requested since the turn was taken has not run yet, so the turn goes back until it is healthy.
      if (landings.turnLost(r, previous)) return { ...review, phase: { kind: "merging", authorized: null } };
      const merged = await lands.github.merge(r.pr.repo, r.pr.number, head);
      invalidatePr(r);
      if (merged.kind !== "merged") {
        // GitHub may learn of a conflict only when asked to merge.
        if (merged.kind === "refused" && (await readPr(r)).pr.conflict === true) return rebase(r, snapshot.detail.base);
        return toPerson(review, "policy", merged.kind === "denied"
          ? `The control plane's GitHub token cannot merge (${merged.message}). Merging needs a token with write access to ${r.pr.repo}'s contents and pull requests, which only the person can grant.`
          : `GitHub refused the merge: ${merged.message}`);
      }
      commit = merged.commit;
    }
    return landings.merged(toLand, commit, previous);
  }

  /**
   * Steps an approved or held-unmerged review against PR state changes (closed/merged outside, builder archived,
   * pushed head, or unrecorded head holds). Returns the updated review or null when nothing changed.
   */
  async function stepWaitingPr(r: Review): Promise<Review | null> {
    // A review held for the person ends once its PR closes or merges or its builder is archived, before it is labelled, and
    // never deploys a merge it did not make. A landing's hold over that very merge, which it would not deploy, stays the
    // person's, and so does a hold saved before Nexus recorded its cause. One stopped at approval ends as a running one
    // does. One held after its own merge waits on its deploy, which none of these ends.
    const held = r.phase.kind === "needs-person" && r.merged === null;
    const heldOverMerge = r.phase.kind === "needs-person" && (r.phase.cause === "outside" || r.phase.cause === "unrecorded");
    if (!held && r.phase.kind !== "approved") return null;
    const status = registry.threads.thread(r.builder)?.status;
    if (status !== undefined && !isOpenStatus(status)) return end(r, { kind: "cancelled", who: "builder", status });
    // A watch stopped by its comment cap reads GitHub no more, so the loop asks GitHub itself whether the PR is still
    // open, as often as the watch would, and about a held review's head. One that stopped at approval leaves its head
    // to the landing, which reads GitHub before it merges.
    const capped = watchStopped(registry.prWatches.prWatch(r.builder));
    const fresh = capped && cappedReads.due(r.id) ? await readPr(r) : null;
    if (fresh !== null) cappedReads.mark(r.id);
    const watched = watchedPr(r);
    const state = fresh?.pr.state ?? (capped ? undefined : watched?.state);
    const gone = r.phase.kind === "approved" ? outside(r, state) : state === "closed" || (state === "merged" && !heldOverMerge) ? end(r, { kind: state }) : null;
    if (gone !== null) return gone;
    const pr = fresh !== null && held ? { ...fresh.pr, head: fresh.detail.head } : watched;
    // The PR watch reads GitHub only every two minutes, so the loop acts on what GitHub says now.
    const moved = pushedHead(r, pr) === null ? null : await pushedAfter(r, fresh ?? await readPr(r));
    if (moved !== null) return moved;
    // A review approved before Nexus recorded what holds its head reads them, as its checks passing would. A head
    // GitHub shows moved meanwhile is a push after the approval, whatever the PR watch read.
    if (r.phase.kind === "approved" && r.rounds.at(-1)!.heldAt === undefined && holdReads.due(r.id)) {
      holdReads.mark(r.id);
      const recorded = await recordHolds(r);
      if (recorded !== null) return recorded;
      const snapshot = await readPr(r);
      const after = outside(r, snapshot.pr.state) ?? await pushedAfter(r, snapshot);
      if (after !== null) return after;
    }
    return null;
  }

  /**
   * Whether a builder whose review landed still has work open: another pull request the PR watch linked that GitHub says
   * is open now, whose review runs after this one or waits on its builder, and whose landing archives the builder in
   * turn. GitHub is asked, since the watch may not have read a merge yet, and the links are read again after each
   * answer, since the watch may link another meanwhile. A read that fails throws, so the pass tries the step again.
   * Its turn is `finished`'s to judge.
   */
  async function keepsWork(r: Review): Promise<boolean> {
    const asked = new Set([prKey(r)]);
    for (;;) {
      const pr = watchedPrs(registry.prWatches.prWatch(r.builder)).find((pr) => pr.state === "open" && !asked.has(prKey({ pr })));
      if (pr === undefined) return false;
      asked.add(prKey({ pr }));
      if ((await readPr({ pr })).pr.state === "open") return true;
    }
  }

  return {
    deploys,
    ofReleaseRepo,
    watchedPr,
    carryApproval,
    newHead,
    pushedAfter,
    stepWaitingPr,
    keepsWork,
    steps: {
      async merging(r: Review, phase: Extract<Phase, { kind: "merging" }>, builder: Thread): Promise<Review> {
        if (phase.checks === undefined) return await merge(r, phase, builder);
        // GitHub's checks take minutes, so a landing that waits for them asks about them as often as the PR watch does,
        // whatever the last try came to. A try that fails is made again, as any failed step is, but not past the wait.
        if (!checkReads.due(r.id)) return r;
        checkReads.mark(r.id);
        try {
          return await merge(r, phase, builder);
        } catch (err) {
          if (now() - phase.checks < githubChecksMs) throw err;
          // The try may have failed at any step, a read of the checks or the branch's update after they passed, so the reason names the try.
          return toPerson(r, "policy", `The landing waited ${Math.round((now() - phase.checks) / 60_000)} minutes for the pull request's GitHub checks, and its last try failed (${(err as Error).name}). Land it again once GitHub answers.`);
        }
      },
      ...landings.steps,
    },
  };
}
