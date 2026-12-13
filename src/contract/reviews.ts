/** It imports only route.ts at run time, so a browser can bundle it. */
import type { z } from "zod";
import type { ProjectId, TailnetNodeId, ThreadId } from "../foundation/ids.ts";
import type { HarnessId } from "../protocol/harnesses.ts";
import type { Hold, HoldCode, HoldRule, ReservedCase } from "./reserved.ts";
import type { answerSchema, landSchema, reviewSchema } from "./reviews-parse.ts";
import { route } from "./route.ts";

export const priorities = ["P0", "P1", "P2", "P3"] as const;
export interface Finding {
  id: string;
  priority: (typeof priorities)[number];
  where?: string | null | undefined;
  summary: string;
  detail?: string | null | undefined;
}
export interface Verdict {
  token: string;
  verdict: "approve" | "changes";
  findings: Finding[];
  reserved: { case: ReservedCase; why: string }[];
  notCheckedLive: string | null;
}
export interface Answer { id: string; action: "fixed" | "rejected"; reason: string }

/**
 * A round is one review of `head`. `verdict` is the reviewer's, and `secondVerdict` the second reviewer's on a round
 * with that seat (`seatsOf`), without either seeing the other's. `check` is the repository's checks at `head`, run
 * while the reviewer reads it. `live` is the live check at `head`, recorded once the checks pass, and unset until a live
 * check gave a verdict or found no `.nexus/verify`. `conflict` is the base that `head` conflicted with when the landing
 * tried to merge it, which the builder rebases onto.
 * `base` is the branch the round's head was reviewed against, absent from a round saved before Nexus recorded it, and
 * an approval carries only on the same base, since a new base adds its own commits to the change. `carried` marks a
 * round whose verdict is the reviewer's approval of head `from`, carried to `head` because the change at both is the
 * same, so no reviewer round ran for it and it counts against no limit. Its checks run as any round's do, since the
 * base under the change moved. With `held`, in a review whose rounds ran out, it carries whatever verdict it was held
 * with, and its hold, and runs nothing at the new head. `quotedFrom` is the digest of the description the reviewer
 * last quoted from when a landing asked it again, so a landing asks again only once the description changed since.
 * `describedFrom` is the digest supplied to this round's reviewers, so a description-only fix can return to them
 * without waiting for a new commit. Older rounds without it keep waiting for a push.
 * `unstated` is `asked` from when the loop asks the builder, once a round, to add to the description what could not
 * be checked live, at a head with no `.nexus/verify` whose reviewer quoted no such passage, and `answered` once the
 * builder answered or the review ended, so the person who adds it can land.
 * `heldAt` holds those `head` alone decides (policy.ts's `headHolds`) against the PR's `base`, whose files they read,
 * recorded once its checks pass, so the person's Land and the landing read the same ones. A landing reads them again
 * when the PR's base changed since. A round that passed its checks before Nexus recorded them gets them on the
 * loop's next pass while it waits at approval, and from its landing otherwise.
 */
export interface Round { head: string; base?: string; verdict: Verdict | null; secondVerdict?: Verdict | null; check: { passed: boolean; output: string } | null; live?: LiveCheck; answers: Answer[] | null; conflict?: { base: string }; carried?: { from: string; held?: true }; quotedFrom?: string; describedFrom?: string; unstated?: "asked" | "answered"; heldAt?: HeldAt }
/** The holds a round's head alone decides, read from the PR's files against `base`. */
export interface HeldAt { base: string; holds: Hold[] }
/**
 * `absent` when `head` has no `.nexus/verify`, so the landing reads the PR's statement of what it could not check live
 * instead. `ran` when the script gave its verdict in verify pylon `thread`.
 */
type LiveCheck = { kind: "absent" } | { kind: "ran"; thread: ThreadId; passed: boolean; output: string };

/**
 * The agent's last `count` turns in a row ended because its model failed, the latest with the error `last`. The loop
 * sends its request again at `retryAt`.
 */
export interface ModelFailure { count: number; last: string; retryAt: number }

/**
 * A run of a gate at a round's head, in `thread` once it started, the check thread or verify pylon. `behind` while
 * another review's gate pylon that waits for room holds its start (`gateAhead`).
 */
export interface GateRun { startedAt: number; thread: ThreadId | null; behind?: Behind }
/**
 * The review whose gate pylon waits for room ahead of a held start: its builder, its PR, and the pylon it waits to
 * start, which the person reads as what the start waits for.
 */
export interface Behind { builder: ThreadId; pr: number; pylon: "check thread" | "verify pylon" }
/**
 * Why no node took the run's pylon at its last start, with `room` when a node refused it for room alone. Such a run
 * waits for room with no deadline, and its deadline counts from the start that room let through.
 */
export interface Refused { refused?: string; room?: true }

export type Phase =
  /**
   * The reviewer has the round's request and owes its verdict. `check` is the repository's checks at the round's head,
   * run beside it unless the round has their result already, as `checking`'s are. `unrunnable` is the output of a check
   * the pylon could not run, which goes to the person once the reviewer approves while the PR is still at the round's
   * head. A PR at another head by then gets a round of its own. `refused` is why no node had room for the check. One
   * room frees for starts while the reviewer reads, and any other runs in `checking` once it approves.
   */
  | { kind: "reviewing"; failing?: ModelFailure; check?: GateRun & { unrunnable?: string } & Refused }
  /** The builder has the round's findings and owes an answer to each, and a push for what it fixed. */
  | { kind: "fixing"; failing?: ModelFailure }
  /**
   * The repository's checks run at the approved head, in a check thread thrown away afterwards. `room` and `refused`
   * carry a check beside the reviewer that waited for room into the approval, so it keeps its place in line until its
   * start, which never waits for room.
   */
  | { kind: "checking" } & GateRun & Refused
  /**
   * The live check runs at the approved head, in a verify pylon archived afterwards. `refused` is why no node could take
   * the verify pylon yet, which the loop tries again.
   */
  | { kind: "verifying" } & GateRun & Refused
  /**
   * A landing at an approved head with no live check needs the reviewer's quote, from the description as it is now,
   * of what could not be checked live, as after the person's Land press. `asked` is the digest of the description the
   * request carries, once it is saved to send, and null before. The landing's checks follow.
   */
  | { kind: "quoting"; asked: string | null; failing?: ModelFailure }
  /** `onGitHub` on a shared install, where Nexus never merges, so an engineer merges the approved pull request on GitHub. */
  | { kind: "approved"; onGitHub?: true }
  /**
   * `authorized` is the head this review is about to merge, saved before the merge call, so after a restart a PR that
   * merged at it is this review's own merge, and any other merge is someone else's. `previous` is the release a failed
   * deploy of that merge rolls back to, saved with `authorized`: the desired release when the review took its turn,
   * which every service then reported healthy, or null when there was none. A release requested since, such as the
   * person's `nexus deploy`, is never the rollback target, and gives the turn back until it is healthy. It is absent
   * for a PR that does not deploy, and from a turn saved before Nexus recorded it. `waiting` is why a review that
   * deploys has not authorized its merge yet: another landing that deploys is under way, a deploy drains the control
   * plane, or the desired release is not healthy everywhere. `updated` is when the loop asked GitHub to bring the
   * branch up to date with a base that moved since its head's check, whose new head GitHub pushes later. `checks` is
   * since when the landing has waited for the pull request's GitHub checks, the one condition it has not met, to pass.
   */
  | { kind: "merging"; authorized: string | null; previous?: string | null; waiting?: string; updated?: number; checks?: number }
  /** `requested` once the desired release is set. `previous` is the release to roll back to, null if there was none. */
  | { kind: "deploying"; commit: string; previous: string | null; requested: boolean; deadline: number }
  /** The deploy of `commit` failed for `why`, and the fleet goes back to `previous`, the desired release once `requested`. */
  | { kind: "rolling-back"; commit: string; previous: string; why: string; requested: boolean; deadline: number }
  /**
   * `commit` is the merge commit, deployed when the PR is Nexus's own. `inTurn` is when it landed while its builder was
   * in a turn, as one answering the approval's notes, which leaves the builder open until that turn ends.
   */
  | { kind: "landed"; commit: string; inTurn?: number }
  /**
   * Ended, for the person to decide. `cause` is which part of the loop held it. `holds` say exactly which condition
   * failed or which reserved case applies, each with the code that decides its rule. `reasons` are their texts, which
   * nothing here reads: they stay on the record and in the API for older control planes and CLIs, which read them.
   * `unreviewed` is a head the PR moved to after the last round, which no round of this review reviews.
   */
  | { kind: "needs-person"; cause: HoldCause; reasons: string[]; holds: Hold[]; label?: Label; unreviewed?: string }
  /** The PR merged or closed outside a review that does not land it, so nothing was left to review. */
  | { kind: "merged" }
  | { kind: "closed" }
  /** The person archived or deleted one of the review's threads, or, as `by`, cancelled the review itself. */
  | { kind: "cancelled"; who: "builder" | "reviewer"; status: "archived" | "deleted" }
  | { kind: "cancelled"; who: "person"; by: string };
/**
 * Why a review is held: its `rounds` ran out; a `gate` failed where it failed before, or the builder answered it
 * without a push; the check or live check gave `no-verdict`; an `agent` gave no answer the loop could read; the merge
 * `policy` holds it, or GitHub would not merge; the PR closed or merged `outside` the review; a `thread` of it is not
 * active; or its `deploy` or rollback failed. A record saved before causes is `unrecorded`, unless its label says its
 * rounds ran out.
 */
export type HoldCause = "rounds" | "gate" | "no-verdict" | "agent" | "policy" | "outside" | "thread" | "deploy" | "unrecorded";
/** The "needs human review" label on the PR, which only a review whose rounds ran out gets. `why` is GitHub's answer. */
export type Label = { state: "adding" } | { state: "added" } | { state: "failed"; why: string };
export type PhaseKind = Phase["kind"];

/**
 * A pull request's change at a head against branch `base`, identified as `git patch-id --stable` would: one SHA-256 per
 * changed file, of its path, its path before a rename, its modes before and after, and its patch without the hunk
 * headers, so a rebase that only moves hunks keeps it, and any changed line, context lines included, or mode does not.
 * `unknown` when GitHub does not show the whole change, such as a binary file's, so nothing can say it is the same.
 */
export type Change = { kind: "known"; base: string; files: { path: string; id: string }[] } | { kind: "unknown"; why: string };

/**
 * The person's waiver of holds the policy reserves for them, for this review at `head`: `holds` as the person saw
 * them, and `codes`, which the landing matches. `change` is the change at the head they pressed Land at, null until
 * the landing reads it, and `from` that head once the waiver carried to a later head with the same change. It lasts
 * for the landing it started, and a later land replaces it. `yolo` is the project whose yolo setting gave it for `by`.
 */
export interface Waiver { head: string; holds: string[]; codes: HoldCode[]; by: string; at: number; change: Change | null; from?: string; yolo?: ProjectId }

/** A message saved before it is sent. `attempted` is when its first send began, saved before it. */
interface Outbox { id: string; text: string; attempted: number | null }
/**
 * The loop's side of a conversation with an agent it awaits answers from. `expect` is the token the awaited answer must
 * echo, and `asked` the text of the last message sent, which a turn that ended on a model failure gets again. `since`
 * is when the agent was last sent something, and `nudges` how many reminders in a row it has had. `outbox` is the next
 * message, and a send of it that went through before a crash still dates the wait from its `attempted`, and a reply
 * that came meanwhile is read.
 */
export interface Talk<O extends Outbox = Outbox> { expect: string; asked: string; since: number; nudges: number; outbox: O | null }

/**
 * The second reviewer the project's rule gave a review for `rule`'s reason: a Claude worker on Claude Opus 5.5, even when the
 * builder or the first reviewer also runs it, in `thread`, with its own conversation. `starting` until its thread starts,
 * tried since `since` and last at `tried`, which failed for `why`, and `behind` while another review's gate pylon
 * that waits for room holds its start. `none` when no such model could run or its thread
 * did not start in time, for `why`, which holds the landing for the person.
 */
export type SecondReviewer =
  | ({ kind: "worker"; rule: string; thread: ThreadId; model: string; failing?: ModelFailure } & Talk)
  | { kind: "starting"; rule: string; model: string; since: number; tried: number | null; why: string | null; behind?: Behind }
  | { kind: "none"; rule: string; why: string };

/**
 * A request to land a review's PR once approved: the person's; the project's setting's, which each landing reads again
 * and lands for whoever it names; or the person's Land answer to a question about holds while the review ran, which is
 * for the change at `head` against `base` alone. Each is saved as its fields alone, as older control planes read it.
 */
export type LandRequest =
  | { requestedBy: string; fromProject?: never; head?: never }
  | { requestedBy: string; fromProject: true; head?: never }
  | { requestedBy: string; head: string; base: string | null; fromProject?: never };

/**
 * The review's own conversation is with the builder and the first reviewer, since only one of them owes an answer at
 * a time, and its outbox names which one its message is for.
 */
export interface Review extends Talk<Outbox & { to: "builder" | "reviewer" }> {
  /** `rv-` and 8 hex, part of every token and request ID, so a later review of the same thread never matches an earlier one's. */
  id: string;
  /** How many messages the review has sent, which numbers their request IDs. */
  sent: number;
  builder: ThreadId;
  reviewer: ThreadId;
  /** False until the loop starts the reviewer's thread, under the ID the review was recorded with. */
  reviewerStarted: boolean;
  /** While the reviewer has not started, the review whose gate pylon that waits for room holds its start. */
  behind?: Behind;
  pr: { repo: string; number: number; url: string; title: string; branch: string };
  models: { builder: string; reviewer: string };
  /**
   * A harness reviewer's verdict comes from the control plane's agent loop. A Claude reviewer's is read from its
   * transcript in its pylon, where code it runs could write, so its approval never lands without the person.
   */
  reviewerKind: "harness" | "worker";
  /** The harness of a worker reviewer other than Claude Code, which a review recorded before reviewers could be any worker lacks. */
  reviewerHarness?: HarnessId;
  /** Absent when the project's rule gave the review no second reviewer. */
  second?: SecondReviewer;
  /** The builder's brief, its first message, cut as the description is, which each reviewer's first request carries. */
  brief?: string | null;
  /** 1 to 5, the rounds this review may spend. */
  maxRounds: number;
  /**
   * The rounds the PR's earlier reviews spent, whoever's record they were, which the person reads with this review's and
   * which a restart's 5 by default count against, so restarting a review does not give its PR more rounds.
   */
  earlierRounds: number;
  /** Who asked for the PR to land once approved, or null to stop at approval. */
  land: LandRequest | null;
  /** Started on its own when the PR watch first linked the PR, as the project asks. */
  auto: boolean;
  rounds: Round[];
  /** The merge commit once the PR merged, so a later land never merges or deploys it again. */
  merged: string | null;
  waiver: Waiver | null;
  phase: Phase;
  startedAt: number;
  /**
   * On a shared install, when the reviewer's pylon left its node's line, from which its hours count across a restart,
   * or null while it waits there. A review first seen outside the line, such as one saved before this mark, has the
   * moment the control plane that saw it started. Absent on an install without people and once the review ended.
   */
  lineLeft?: number | null;
}

/**
 * What the person's Land press does now, the one rule the land route and the dashboard both follow. It is `stuck` on
 * the holds that meet every landing of the approved head again and that the person may not waive, which no press gets
 * past. Otherwise it lands past the holds it `waives`, and `quotes` first when no live check ran and the landing needs
 * the reviewer's quote of what could not be checked live, which only a description the reviewer reads again can give.
 * `early` is what the head alone decides, read from its change before the loop recorded it, so the person can answer
 * while the reviewer and the check run.
 */
export type LandPress = { kind: "stuck"; holds: Hold[] } | { kind: "lands"; waives: Hold[]; quotes: boolean };

export interface ReviewView {
  id: string;
  /** The number of the pull request it reviews. */
  pr: number;
  /** The latest round's head, which a Land press names. */
  head: string;
  ended: boolean;
  /** The review's phase, and while it waits on the person, why. */
  phase: { kind: Exclude<PhaseKind, "needs-person"> } | { kind: "needs-person"; reasons: readonly string[] };
  /**
   * The rounds the PR's reviews spent against `maxRounds`, as `nexus show` counts them, so a carried or repeated approval
   * is not one, and a review that replaced an earlier one of the PR counts that one's.
   */
  round: number;
  maxRounds: number;
  reviewer: { thread: ThreadId; model: string };
  /** Whether it lands under the merge policy once approved, as `review --land` and `--auto-review land` ask. */
  landsWhenApproved: boolean;
  /** The holds on the review now, each with whether it meets every landing of the head again and whether the person may waive it. */
  holds: readonly (Hold & HoldRule)[];
  press: LandPress;
  /**
   * The review's open question about its holds, which the person answers Land to waive them, at the head it was asked
   * at. Between a push and the loop's next pass that head is older than `head`, and Land on it is refused.
   */
  question: { id: string; head: string; holds: readonly Hold[] } | null;
}

interface Asked<K extends string> {
  kind: K;
  /** Chosen by the asker, so asking again with one ID asks nothing new. */
  id: string;
  /** What is asked, in the markdown replies use. It may be several lines. */
  text: string;
  /**
   * Two or more distinct values, one of which the answer names, or none for a Claude worker's ask, which is answered
   * through `choices`. The dashboard's cards.ts gives each its label, so a label reworded answers the same.
   */
  options: readonly string[];
  /** A deployer question needs the right `nexus deploy` takes, since its answer may deploy. */
  answerer: "person" | "deployer";
  askedAt: number;
  /** An ask's answer holds a choice per asked question, and `option` sums them up in one line. */
  answer: { option: string; by: TailnetNodeId; at: number; choices?: readonly Choice[] } | null;
  /**
   * Set once the question closed unanswered, as an archive closes an open failure question or a planning thread's
   * proposal. It is kept, takes no answer after and holds no attention.
   */
  withdrawn?: { by: "archive"; at: number };
}

/** The merge policy reserves only what a holds question asks about. An older CLI's `nexus show` reads `reserved` on every question. */
interface Unreserved { reserved: null }

/** An item a planning thread proposed, which an answer to accept adds to the pipeline. */
export interface ProposalQuestion extends Asked<"proposal">, Unreserved { thread: ThreadId; proposal: Proposal }
/** A Claude worker's AskUserQuestion call. */
export interface ClaudeQuestion extends Asked<"ask">, Unreserved { thread: ThreadId; ask: ClaudeAsk }
/** The holds at the head of the thread's review that answering Land waives, as a Land press there does. Only a deployer answers it. */
export interface HoldsQuestion extends Asked<"holds"> {
  thread: ThreadId;
  holds: HeldQuestion;
  /** The merge policy's reserved case the holds are, or null for holds it does not reserve. */
  reserved: ReservedCase | null;
}
/** What to do about a failure of the thread's pylon, the thread.failed event `failure`. Archiving the thread withdraws it while it is open. */
export interface JudgmentQuestion extends Asked<"judgment">, Unreserved { thread: ThreadId; failure: number }

/** A question about a thread, whose attention it holds while it is open. */
export type Question = ProposalQuestion | ClaudeQuestion | HoldsQuestion | JudgmentQuestion;
export type QuestionKind = Question["kind"];
export type QuestionOf<K extends QuestionKind> = Extract<Question, { kind: K }>;
/** A question as its asker hands it over, before any answer. */
export type Unanswered<Q extends Question = Question> = Q extends unknown ? Omit<Q, "answer"> : never;

/** The review a holds question is about, the head and base it was asked at, and the holds it names, each of which the person may waive. */
export interface HeldQuestion { review: string; head: string; base: string | null; holds: readonly Hold[] }

/**
 * One item of a planning thread's block, as Question.proposal holds it. `block` is 12 hex characters, a hash of the
 * block's items, and `index` its place in the block, from 1. `after` holds keys of earlier items of the block, or
 * pipeline item IDs.
 */
export interface Proposal { block: string; index: number; key: string; title: string; brief: string; after: readonly string[] }

/** One question of a Claude worker's AskUserQuestion call, as the call's input holds it. A `preview` is a mockup or snippet to show beside its option. */
export interface AskedQuestion { question: string; header: string; multiSelect: boolean; options: readonly { label: string; description: string; preview?: string }[] }
/** A Claude worker's AskUserQuestion call, which the pylon's PermissionRequest hook holds open until it is answered. */
export interface ClaudeAsk { session: string; toolUseId: string; questions: readonly AskedQuestion[] }
/** An ask whose dialog the pylon's hook reported waiting, and when the hook started waiting. */
export interface WaitingAsk { ask: ClaudeAsk; at: number }
/**
 * The person's answer to one asked question: the labels of the options they picked, each once, an answer of their own,
 * and notes for Claude, each of the two trimmed and at most 4000 characters.
 */
export interface Choice { picked: readonly string[]; own?: string; notes?: string }

/** A holds question's options. Land on it is a Land press waiving the holds it names. */
export const landOption = "Land";
export const holdOptions = [landOption, "Leave it"] as const;

/** A review as its routes reply: the record, and its lines as `nexus` prints them. */
export type SaidReview = Review & { said: readonly string[] };

export const reviewRoutes = {
  start: route<SaidReview, z.input<typeof reviewSchema>>()("POST", "/v1/threads/{thread}/review"),
  cancel: route<SaidReview>()("POST", "/v1/threads/{thread}/review/cancel"),
  land: route<SaidReview, z.input<typeof landSchema>>()("POST", "/v1/threads/{thread}/land"),
} as const;

export const questionRoutes = {
  show: route<Question>()("GET", "/v1/questions/{question}"),
  answer: route<Question, z.input<typeof answerSchema>>()("POST", "/v1/questions/{question}/answer"),
} as const;
