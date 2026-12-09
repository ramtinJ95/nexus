/**
 * What the dashboard and `nexus show` say of a thread: a row per kind of need, and each fact sentence they both print,
 * so a state reads one way wherever it shows. A sentence that names a limit or a period reads it from the constant
 * that enforces it.
 */
import type { ServerDetail, ThreadNeed } from "./wire.ts";
import { ownerLeftText } from "./people.ts";
import type { BootHold } from "../contract/attention.ts";
import type { Action } from "./actions.ts";
import { usageLimitText, type Thread, type ThreadDetail, type ThreadSaid } from "../contract/threads.ts";
import { diskHoldMs, keptPastHold } from "./reconcile.ts";
import { maxNudges } from "./nudge.ts";
import { commentCap, reviewedPr } from "./pr-watch-model.ts";
import { changesKeptMs, checkEveryMs, settleMs } from "./doctor-run.ts";
import { blocks, cannotLand, ended, gateRun, humanLabel, prRounds, reviewerApproved } from "./review-model.ts";
import type { Behind, ModelFailure, Review, Verdict } from "../contract/reviews.ts";
import type { HarnessDefinitions } from "../protocol/harnesses.ts";
import { workerDriverFor } from "./worker-driver.ts";

const spelled = (n: number) => ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"][n] ?? String(n);
const counted = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

/** A period as a sentence says it: "5 minutes", "24 hours", "30 days". */
export function duration(ms: number): string {
  const minutes = ms / 60_000;
  if (minutes < 60) return counted(minutes, "minute");
  const hours = minutes / 60;
  return hours <= 48 || hours % 24 !== 0 ? counted(hours, "hour") : counted(hours / 24, "day");
}

const firstLine = (text: string) => text.trim().split("\n").find((l) => l.trim() !== "")?.trim() ?? "";

export const limitText = (t: Pick<Thread, "usageLimit">, now: number) => usageLimitText(t.usageLimit ?? { resetsAt: null }, now);

export const stoppedShort = `Its turn ended without a pull request after ${spelled(maxNudges)} nudges`;
export const parkedText = (tasks: number) => `${counted(tasks, "task")} hit the restart limit and hold the run`;
export const dialogWaits = (t: Pick<Thread, "sessionWaitingMessage">) => `${t.sessionWaitingMessage ?? "A dialog waits for input"}, in the pylon's terminal`;
export const plannerGaveUp = (failed: string) => `The planner gave up on its pylon: ${firstLine(failed)}`;
/** Why a failed thread failed: the planner gave up on its pylon, or its worker failed. */
export const failedText = (d: Pick<ThreadDetail, "pylon" | "worker">, known: HarnessDefinitions) => d.pylon.failed !== null ? plannerGaveUp(d.pylon.failed)
  : `The ${workerDriverFor(d.worker?.harness, known).shortName} worker failed${d.worker?.message === undefined ? "" : `: ${firstLine(d.worker.message)}`}`;

/** Why the planner holds a pylon's boot or wake, as `nexus show`, `nexus wake`, `nexus send` and the inbox say it. */
export const bootHeldText = (held: BootHold) => `The planner holds its pylon's boot, as ${held.why}`;

/** An archived disk outlives its hold, which who started the thread sets. */
export const keptPast = (t: Pick<Thread, "startedBy">) => `kept past its ${duration(diskHoldMs(t.startedBy))}`;
/** Where an archive's disk is, whose token usage was not read: gone with its pylon, or going once its hold is up. */
export const diskGoes = (t: Pick<Thread, "startedBy">, absent: boolean) => absent ? "its disk went" : `its disk goes ${duration(diskHoldMs(t.startedBy))} after the archive`;

/** A paused session waits for its pylon to run again: the archive's unarchive, or else any wake. */
export const sessionPaused = (t: Pick<Thread, "status">) => `paused, resumes on ${t.status === "archived" ? "unarchive" : "wake"}`;

const pauseFails = (lost: string) => `If the guest does not answer the pause either, ${lost}, so push or copy what you can first`;
/** What gets a pylon whose guest stopped answering a fresh VM, and what is lost if the pause fails too: the dashboard's buttons, or `nexus`'s commands for `thread`. */
export const freshVm = (thread?: string) => thread === undefined
  ? `Archive and unarchive the thread to give it a fresh VM. ${pauseFails("the changes since its last saved disk are lost")}.`
  : `\`nexus archive ${thread}\` and \`nexus unarchive ${thread}\` give it a fresh VM. ${pauseFails(`the pylon breaks and \`nexus retry-pylon ${thread}\` resumes its last saved disk, losing the changes since`)}`;

export const prWatchText = (w: Pick<ThreadDetail["prWatch"], "enabled" | "stopped">) => !w.enabled ? "PR watch: off (no control-plane GitHub token configured)"
  : w.stopped ? `PR watch: stopped (${commentCap} comment-only wakes)` : "PR watch: on";

export const doctorSchedule = `every ${duration(checkEveryMs)} from ${duration(settleMs)} after a start`;
export const changesKept = duration(changesKeptMs);

/**
 * Why the latest round started, when it reviews a head pushed after the previous round's approval rather than the
 * builder's fixes, or carries that approval to the head.
 */
export function roundNote(r: Review): string | null {
  const [previous, round] = r.rounds.slice(-2);
  if (round?.carried !== undefined) return `${round.carried.held ? "hold" : "approval"} carried from ${round.carried.from.slice(0, 12)} to ${round.head.slice(0, 12)}: same change after a rebase`;
  if (round === undefined || previous!.answers !== null || !reviewerApproved(previous!)) return null;
  if (round.head === previous!.head && round.base !== previous!.base) return `a new round reviews ${round.head.slice(0, 12)} against ${round.base}, since the pull request's base changed from ${previous!.base} after its approval`;
  return `a new round reviews ${round.head.slice(0, 12)}, since the pull request's head moved from ${previous!.head.slice(0, 12)} after its approval`;
}
const labelStates = { adding: `, adding the label "${humanLabel}"`, added: `, labelled "${humanLabel}"`, failed: `, label "${humanLabel}" not added` } as const;
/** How a review's line in `nexus show` and the dashboard ends. A refused label's why is already one of the reasons. */
export const phaseNote = (r: Review) => r.phase.kind === "cancelled" ? r.phase.who === "person" ? `, cancelled by ${r.phase.by}` : `, the ${r.phase.who} thread ${r[r.phase.who]} was ${r.phase.status}`
  : r.phase.kind === "merging" && r.phase.waiting !== undefined ? `, waiting while ${r.phase.waiting}`
  : r.phase.kind === "merging" && r.phase.checks !== undefined ? `, waiting for the pull request's GitHub checks to pass since ${new Date(r.phase.checks).toISOString().slice(11, 16)} UTC`
  : r.phase.kind === "needs-person" && r.phase.label ? labelStates[r.phase.label.state]
  : r.phase.kind === "approved" && r.phase.onGitHub ? ", for an engineer to merge on GitHub, since Nexus never merges on a shared install"
  : `${(r.phase.kind === "reviewing" || r.phase.kind === "fixing" || r.phase.kind === "quoting") && r.phase.failing ? failingNote(r.phase.kind === "fixing" ? "builder" : "reviewer", r.phase.failing) : ""}${r.phase.kind === "reviewing" && r.second?.kind === "worker" && r.second.failing ? failingNote("second reviewer", r.second.failing) : ""}`;
const failingNote = (who: string, failing: ModelFailure) => `, the ${who}'s model is failing (${failing.count} in a row, last: ${failing.last}), retrying at ${new Date(failing.retryAt).toISOString().slice(11, 16)} UTC`;
const verdictWord = (v: Verdict | null | undefined) => v === undefined ? "did not review it" : v === null ? "has not answered" : v.verdict === "changes" ? `asks for changes (${v.findings.filter(blocks).map((f) => f.priority).join(", ")})` : "approves";
/**
 * Both reviewers of a review the project's rule gave a second one, and their verdicts at the latest round, as `nexus
 * show` and the dashboard say them, or null for a review with one reviewer.
 */
export function reviewersNote(r: Review): string | null {
  if (r.second === undefined) return null;
  const round = r.rounds.at(-1)!;
  const first = `round ${r.rounds.length}: the reviewer ${r.reviewer} on ${r.models.reviewer} ${verdictWord(round.verdict)}`;
  if (r.second.kind === "none") return `${first}. No second reviewer runs, though ${r.second.rule}: ${r.second.why}`;
  if (r.second.kind === "starting") return `${first}, and the second reviewer on ${r.second.model} is starting${r.second.why === null ? "" : `, after a start that failed: ${r.second.why}`}. It reviews since ${r.second.rule}`;
  return `${first}, and the second reviewer ${r.second.thread} on ${r.second.model} ${verdictWord(round.secondVerdict)}. It reviews since ${r.second.rule}`;
}
/**
 * Why a start waits behind another review's gate pylon, after `waits for <its builder>: `, as the queue says it of a
 * builder and a review of its reviewer, second reviewer, check or live check.
 */
export const behindGate = (b: Behind) => `PR #${b.pr}'s ${b.pylon} waits for a node to have room, which goes to it first`;
/** Which start of the review another review's waiting gate pylon holds, as its line says it, or "". */
export function heldNote(r: Review): string {
  if (ended(r)) return "";
  const run = gateRun(r.phase);
  const [start, b] = !r.reviewerStarted && r.behind !== undefined ? ["reviewer", r.behind]
    : r.second?.kind === "starting" && r.second.behind !== undefined ? ["second reviewer", r.second.behind]
    : run?.behind !== undefined ? [r.phase.kind === "verifying" ? "live check" : "check", run.behind] : [null, null];
  return b === null ? "" : `, its ${start} waits for ${b.builder}: ${behindGate(b)}`;
}
/** What a reviewing round's check does beside the reviewer, which a review's line adds to its phase note, so it says whether the round waits on one or both. */
export function checkBeside(r: Review): string {
  if (r.phase.kind !== "reviewing") return "";
  const { head, check } = r.rounds.at(-1)!;
  if (check !== null) return `, .nexus/check ${check.passed ? "passed" : "failed"} at ${head.slice(0, 12)}`;
  if (r.phase.check === undefined) return "";
  if (r.phase.check.unrunnable !== undefined) return `, .nexus/check could not run at ${head.slice(0, 12)}`;
  if (r.phase.check.room !== undefined) return `, .nexus/check waits to start: ${r.phase.check.refused}`;
  if (r.phase.check.refused !== undefined) return `, .nexus/check runs once the reviewer approves, since no node could take it: ${r.phase.check.refused}`;
  return r.phase.check.thread === null ? `, .nexus/check starting at ${head.slice(0, 12)}` : `, .nexus/check running at ${head.slice(0, 12)} in check thread ${r.phase.check.thread}`;
}
/** The latest round's live check, as `nexus show` and the dashboard say it, or null before its checks passed. */
export function liveNote(r: Review): string | null {
  const round = r.rounds.at(-1)!;
  const head = round.head.slice(0, 12);
  if (r.phase.kind === "verifying") {
    if (r.phase.thread !== null && r.phase.room === undefined) return `live check running .nexus/verify at ${head} in verify pylon ${r.phase.thread}`;
    return r.phase.refused === undefined ? `live check starting at ${head}` : `live check waiting to start its verify pylon: ${r.phase.refused}`;
  }
  if (round.live?.kind === "absent") return `no live check: ${head} has no .nexus/verify, so the landing reads the pull request's statement of what could not be checked live`;
  if (round.live?.kind === "ran") return `live check ${round.live.passed ? "passed" : "failed"} at ${head}`;
  if (round.check?.passed !== true) return null;
  return (r.phase.kind === "reviewing" || r.phase.kind === "fixing") && !reviewerApproved(round) ? `no live check yet: it runs at ${head} once the reviewer approves it` : `no live check ran at ${head}`;
}
export const roundOf = (r: Pick<Review, "rounds" | "maxRounds" | "earlierRounds">) => `round ${prRounds(r).spent} of ${prRounds(r).max}`;

/**
 * A review's lines as `nexus` prints them: its line, its reviewers', round's and live check's notes, a failed live
 * check's last 20 lines of output, what it needs from the person, and its waiver.
 */
export const reviewSaid = (r: Review): string[] => {
  const { lead, tail } = reviewLine(r);
  const { live } = r.rounds.at(-1)!;
  return [
    `${lead}${r.reviewer}${tail}`,
    ...[reviewersNote(r), roundNote(r), liveNote(r)].filter((line) => line !== null),
    ...live?.kind === "ran" && !live.passed ? live.output.split("\n").slice(-20).map((line) => `  ${line}`) : [],
    ...r.phase.kind === "needs-person" ? r.phase.holds.map((h) => `needs you: ${h.text}`) : [],
    ...r.waiver === null ? [] : [`waived by ${r.waiver.by}${r.waiver.yolo === undefined ? "" : `, by project ${r.waiver.yolo}'s yolo setting,`} at ${r.waiver.head}${r.waiver.from === undefined ? "" : ` (carried from ${r.waiver.from})`}, ${new Date(r.waiver.at).toISOString()}:`, ...r.waiver.holds.map((hold) => `  ${hold}`)],
  ];
};

export function threadSaid(d: Omit<ServerDetail, "said">): ThreadSaid {
  const { thread: t, pylon: p } = d;
  return {
    held: p.held === undefined ? null : bootHeldText(p.held),
    guest: p.notAnswering === undefined ? null : `as its last ${p.notAnswering.timeouts} guest commands got no answer, so messages, files and diffs fail. ${freshVm(t.id)}`,
    disk: d.keptPastHold == null ? null : `${keptPast(t)}, as ${d.keptPastHold}`,
    usage: t.status !== "archived" || t.usageUnread === undefined ? null : `unread, as ${t.usageUnread}, so ${diskGoes(t, p.actualState === "absent")} without it`,
    ownerLeft: t.ownerLeft === true ? ownerLeftText(t.owner) : null,
    paused: sessionPaused(t),
    prWatch: prWatchText(d.prWatch),
    review: d.review === null ? null : reviewSaid(d.review),
  };
}

/**
 * A review's line, around its reviewer, which the dashboard links and `nexus show` names: its ID and pull request, its
 * phase and round, the reviewer's model, whether it lands once approved, and its phase's note.
 */
export function reviewLine(r: Review): { lead: string; tail: string } {
  const phase = r.phase.kind === "landed" ? `landed as ${r.phase.commit}` : r.phase.kind === "deploying" ? `deploying ${r.phase.commit}` : r.phase.kind;
  return {
    lead: `review ${r.id} of PR #${r.pr.number}${r.auto ? ", started on its own" : ""}: ${phase}, ${roundOf(r)}, reviewer `,
    tail: ` on ${r.models.reviewer}${r.land === null ? "" : ", landing when approved"}${phaseNote(r)}${checkBeside(r)}${heldNote(r)}`,
  };
}

/** One kind of what waits on the person, as its card in the inbox and the timeline's hold name it. */
export type NeedKind = "held-review" | "approved-review" | "holds" | "ask" | "proposal" | "judgment" | "question" | "nudge" | "resume" | "unreviewed" | "disk" | "waiting" | "limited" | "boot-held" | "parked" | "failed";
type NeedOf<K extends NeedKind> = K extends "held-review" | "approved-review" ? Extract<ThreadNeed, { kind: "review" }>
  : K extends "holds" | "ask" | "proposal" | "judgment" | "question" ? Extract<ThreadNeed, { kind: "question" }>
  : K extends "nudge" | "resume" | "unreviewed" | "disk" ? Extract<ThreadNeed, { kind: K }>
  : Extract<ThreadNeed, { kind: "thread" }>;

/** What gets a stopped thread past the stop: a button its card presses, or its terminal, where a dialog waits. */
export type NeedAction = { kind: "button"; action: Action; label: string; confirm?: string; danger?: true } | { kind: "terminal" };
/** A card that says in full what stopped its thread, with the one action that gets past it. */
export interface NeedFix { body: string; action: NeedAction }

interface NeedRow<K extends NeedKind> {
  label: string;
  /** In a line, which the card the need opens to says in full. Empty where that card says it. */
  why(n: NeedOf<K>, now: number, known: HarnessDefinitions): string;
  fix?(n: NeedOf<K>, now: number, known: HarnessDefinitions): NeedFix | null;
}

const asked = ({ question: q }: NeedOf<"question">) => firstLine(q.kind === "ask" ? q.ask.questions[0]!.question : q.kind === "proposal" ? q.proposal.title : q.text);
const button = (action: Action, label: string, confirm?: string): NeedAction => ({ kind: "button", action, label, ...confirm === undefined ? {} : { confirm } });

/** A thread stopped where only the person moves it has no card of its own on its page, so its row must give the inbox one. */
type StoppedKind = Extract<ThreadNeed, { kind: "thread" }>["attention"];
const heldSaid = (d: Pick<ThreadDetail, "said">) => d.said.held ?? "The planner holds its pylon's boot";

const needRows: { [K in NeedKind]: K extends StoppedKind ? Required<NeedRow<K>> : NeedRow<K> } = {
  "held-review": { label: "Review needs you", why: () => "" },
  "approved-review": { label: "Approved, yours to land", why: () => "" },
  holds: { label: "Holds to waive", why: asked },
  ask: { label: "Claude asks", why: asked },
  proposal: { label: "Proposed item", why: asked },
  judgment: { label: "Judgment", why: asked },
  question: { label: "Needs your decision", why: asked },
  nudge: { label: "Stopped short of a pull request", why: () => stoppedShort },
  resume: { label: "Its turn died", why: (n) => n.why },
  unreviewed: {
    label: "Pull request with no review",
    why: (n) => `#${n.pr} is open, and ${n.why}`,
    fix: (n) => n.d.thread.status === "archived" ? { body: `Pull request #${n.pr} is open, and ${n.why}.`, action: button("unarchive", "Unarchive") } : null,
  },
  disk: {
    label: "Disk kept for its usage",
    why: (n, now) => firstLine(keptPastHold(n.d.thread, now) ?? "Its disk is kept for its token usage"),
    fix: (n, now) => ({
      body: `Its disk is ${keptPast(n.d.thread)}, as ${keptPastHold(n.d.thread, now)}. Nexus tries the read again on its own, or delete the thread, which deletes the disk with the token usage on it unread.`,
      action: { ...button("delete", "Delete", `Delete "${n.d.thread.title}"? Its disk goes with the token usage on it unread.`), danger: true },
    }),
  },
  waiting: { label: "Dialog in its terminal", why: (n) => dialogWaits(n.d.thread), fix: (n) => ({ body: `${dialogWaits(n.d.thread)}.`, action: { kind: "terminal" } }) },
  limited: {
    label: "Usage limit",
    why: (n, now) => `It ${limitText(n.d.thread, now)}`,
    fix: (n, now) => ({ body: `It ${limitText(n.d.thread, now)}. Nexus has it continue once the limit resets, or archive it to stop it.`, action: button("archive", "Archive") }),
  },
  "boot-held": {
    label: "Pylon held",
    why: (n) => firstLine(heldSaid(n.d)),
    fix: (n) => ({ body: `${heldSaid(n.d)}. Nexus boots it once that ends, or archive it to stop it waiting.`, action: button("archive", "Archive") }),
  },
  parked: { label: "Stuck on the restart limit", why: (n) => parkedText(n.d.agent?.parkedTasks ?? 0), fix: (n) => ({ body: `${parkedText(n.d.agent?.parkedTasks ?? 0)}.`, action: button("retry", "Retry") }) },
  failed: {
    label: "Failed",
    why: (n, _now, known) => failedText(n.d, known),
    fix: ({ d }, _now, known) => d.pylon.failed !== null && d.pylon.retryRefused === null ? { body: failedText(d, known), action: button("retry-pylon", "Retry") }
      : { body: d.pylon.retryRefused === null ? failedText(d, known) : `${failedText(d, known)} ${d.pylon.retryRefused}.`, action: button("archive", "Archive") },
  },
};

/** The pull request a review is of, as the PR watch last read it. */
export const reviewPr = (d: Pick<ServerDetail, "pullRequests" | "review" | "prWatch">) => d.review === null ? undefined : reviewedPr(d.review, d.pullRequests, d.prWatch.stopped);

/** A review waits on the person to land it once approved, and for anything else once it is held or cannot land. */
export function needKind(n: ThreadNeed): NeedKind {
  switch (n.kind) {
    case "review": {
      const r = n.d.review!;
      return r.phase.kind === "needs-person" || cannotLand(r, n.d.thread, reviewPr(n.d)) !== null ? "held-review" : "approved-review";
    }
    case "question": {
      const q = n.question;
      return q.kind !== "judgment" ? q.kind : n.d.judgments.some((j) => j.question === q.id) ? "judgment" : "question";
    }
    case "thread": return n.attention;
    default: return n.kind;
  }
}

export const needLabels = Object.fromEntries(Object.entries(needRows).map(([kind, row]) => [kind, row.label])) as Record<NeedKind, string>;

/** A need's kind and its row's words for it. `fix` is the card of a stop no other card acts on. */
export function needWording(n: ThreadNeed, now: number, known: HarnessDefinitions): { kind: NeedKind; label: string; why: string; fix: NeedFix | null } {
  const kind = needKind(n);
  const row = needRows[kind] as NeedRow<NeedKind>;
  return { kind, label: row.label, why: row.why(n as never, now, known), fix: row.fix?.(n as never, now, known) ?? null };
}
