/**
 * A review's record and the pure rules over it. The review loop (review.ts) steps the record, the merge policy
 * (policy.ts) reads it, and the registry, the CLI and the dashboard store or show it.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { ChangedFile } from "./github.ts";
import { reservedCases, type Hold, type HoldCode } from "../contract/reserved.ts";
import {
  priorities,
  type Answer, type Behind, type Change, type Finding, type GateRun, type HoldCause, type Phase, type PhaseKind,
  type Review, type Round, type SecondReviewer, type Talk, type Verdict,
} from "../contract/reviews.ts";
import type { PullRequest, ThreadStatus } from "../contract/threads.ts";
import type { ThreadId } from "../foundation/ids.ts";
import type { HarnessId } from "../protocol/harnesses.ts";
import { compare } from "../util/compare.ts";

/**
 * The model a worker builder runs when it named none and Nexus knows no default of its harness's. No reviewer can be
 * shown to run another, so its landing holds as the builder's own model would.
 */
export const unknownModel = (harness: HarnessId) => `${harness}'s default model`;
export const isUnknownModel = (model: string) => /^[a-z][a-z0-9-]*'s default model$/.test(model);

export const humanLabel = "needs human review";

/** What a finding's severity, before priorities, reads as: a reviewer told the old shape, or a stored round, still answers with it. */
const legacyPriority: Record<string, typeof priorities[number]> = { serious: "P1", minor: "P3" };
export const findingSchema = z.preprocess((v) => typeof v === "object" && v !== null && "severity" in v && !("priority" in v) ? { ...v, priority: legacyPriority[String(v.severity)] } : v, z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/),
  priority: z.enum(priorities),
  where: z.string().max(300).nullish(),
  summary: z.string().min(1).max(2_000),
  detail: z.string().max(8_000).nullish(),
})) satisfies z.ZodType<Finding>;
/** P0 to P2 hold the loop and a merge until answered. A P3 is a note the builder may leave for a later pull request. */
export const blocks = (f: Finding) => f.priority !== "P3";
/**
 * The reviewer approves exactly when no P0 to P2 finding is open, so its findings decide the verdict, whatever word it
 * chose. A stored round's word is decided the same way once, by the record upgrade, so `verdict` is the approval.
 */
export const verdictSchema = z.object({
  token: z.string(),
  verdict: z.enum(["approve", "changes"]),
  findings: z.array(findingSchema).max(50),
  reserved: z.array(z.object({ case: z.enum(reservedCases), why: z.string().max(2_000) })).max(20),
  notCheckedLive: z.string().max(4_000).nullable(),
}).transform((v): Verdict => ({ ...v, verdict: v.findings.some(blocks) ? "changes" as const : "approve" as const }));
export const answersSchema = z.object({
  token: z.string(),
  answers: z.array(z.object({ id: z.string().max(42), action: z.enum(["fixed", "rejected"]), reason: z.string().max(4_000) })).max(110),
}) satisfies z.ZodType<{ token: string; answers: Answer[] }>;
/** The reviewer's quote, asked for by a Land press at an approved head, of what the description now says could not be checked live. */
export const quoteSchema = z.object({ token: z.string(), notCheckedLive: z.string().max(4_000).nullable() });

/** Whether the builder answered finding `f`: fixed it, or rejected it with a reason. */
export const answered = (f: Pick<Finding, "id">, answers: readonly Answer[]) => answers.some((a) => a.id === f.id && (a.action === "fixed" || a.reason.trim() !== ""));
/** The digest of a pull request's description, which a round's `quotedFrom` records. */
export const descriptionDigest = (body: string) => createHash("sha256").update(body).digest("hex");

export function changeOf(base: string, files: readonly ChangedFile[] | null): Change {
  if (files === null) return { kind: "unknown", why: "GitHub did not show the whole change" };
  const unshown = files.find((f) => f.patch === "");
  if (unshown !== undefined) return { kind: "unknown", why: `GitHub shows no patch for ${unshown.path}` };
  const id = (f: ChangedFile) => createHash("sha256").update(JSON.stringify([f.previous, f.path, f.modes ?? null, f.patch.split("\n").filter((line) => !line.startsWith("@@"))])).digest("hex");
  return { kind: "known", base, files: files.map((f) => ({ path: f.path, id: id(f) })).sort((a, b) => compare(a.path, b.path)) };
}
/** The paths whose patches differ between two changes, an empty list for the same change. */
export function changedPaths(a: Extract<Change, { kind: "known" }>, b: Extract<Change, { kind: "known" }>): string[] {
  const ids = (c: typeof a) => new Map(c.files.map((f) => [f.path, f.id]));
  const [before, after] = [ids(a), ids(b)];
  return [...new Set([...before.keys(), ...after.keys()])].filter((path) => before.get(path) !== after.get(path)).sort();
}

/** Whether the review has a second reviewer whose verdict each round it reviews needs. */
export const secondReads = (r: Pick<Review, "second">) => r.second !== undefined && r.second.kind !== "none";
/**
 * A reviewer's seat at a round. A round records the seats it needs once, as one verdict field each, null until that
 * reviewer answers: the first always, and the second on a round its review had a second reviewer for.
 */
export type Seat = "first" | "second";
const seatFields = { first: "verdict", second: "secondVerdict" } as const;
export const seatsOf = (round: Round): Seat[] => round.secondVerdict === undefined ? ["first"] : ["first", "second"];
export const seatsFor = (r: Pick<Review, "second">): Seat[] => secondReads(r) ? ["first", "second"] : ["first"];
export const verdictAt = (round: Round, seat: Seat): Verdict | null => round[seatFields[seat]] ?? null;
/** A round's verdict fields for `seats`, holding `from`'s verdicts, or none yet for a round no reviewer read. */
export const verdictsFor = (seats: readonly Seat[], from?: Round): Pick<Round, "verdict" | "secondVerdict"> =>
  ({ verdict: from?.verdict ?? null, ...seats.includes("second") && { secondVerdict: from?.secondVerdict ?? null } });

/**
 * What a phase is to the loop and the person. `ended`: the loop runs no step for it, though an approved review moves on
 * at the person's Land or a new head, and one held for the person at a new head, a land or a new review. `settled`:
 * ended with nothing more for a step to do once no message is left to send, so a pass skips it. `waitsOnPerson`: held
 * for them, or stopped at an approval that only their Land merges. `cancellable`: the person may cancel it, unless a
 * landing began its merge. `landing`: a landing's phase, which sees its deploy through whatever happens to the threads,
 * and what it does once it can no longer be stopped, or null before. `awaitsBuilder`: whether the phase keeps the
 * builder's pylon up, while its reviewer reads a round, which may end in findings for the builder, and until those
 * findings are delivered, but never while the reviewer's model fails. `track`: the step of its work's track the review
 * has taken its builder to, or null when a review that ended short of landing says nothing of where the work is.
 * `landingStep`: the step of a landing's own steps it is at, and whether it failed there, or null when no landing is on
 * its way. A landing held after its merge stopped at the deploy, which failed or rolled back. One held before its merge
 * is not on its way anywhere, and is landable again or not at all.
 */
interface PhaseRow<P extends Phase> {
  ended: boolean; settled: boolean; waitsOnPerson: boolean; cancellable: boolean;
  landing?: (phase: P) => "deploys" | "rolls back" | "merges" | null;
  awaitsBuilder?: (phase: P, r: Review) => boolean;
  track: TrackStep | null | ((phase: P, r: Review) => TrackStep);
  landingStep?: (phase: P, r: Review) => LandingAt | null;
}
export type TrackStep = "review" | "landing" | "deployed";
export const landingSteps = ["checking", "verifying", "merging", "deploying", "landed"] as const;
export type LandingStep = typeof landingSteps[number];
export interface LandingAt { step: LandingStep; failed: boolean }
const asked = (step: LandingStep) => (_: Phase, r: Review): LandingAt | null => r.land === null ? null : { step, failed: false };
const reached = (step: LandingStep, failed = false) => (): LandingAt => ({ step, failed });
const phases = {
  reviewing: { ended: false, settled: false, waitsOnPerson: false, cancellable: true, awaitsBuilder: (phase) => phase.failing === undefined, track: "review" },
  fixing: { ended: false, settled: false, waitsOnPerson: false, cancellable: true, awaitsBuilder: (_, r) => r.outbox?.to === "builder", track: "review" },
  // A review's checks run as the first steps of its landing once it was asked to land.
  checking: { ended: false, settled: false, waitsOnPerson: false, cancellable: true, track: (_, r) => r.land === null ? "review" : "landing", landingStep: asked("checking") },
  verifying: { ended: false, settled: false, waitsOnPerson: false, cancellable: true, track: (_, r) => r.land === null ? "review" : "landing", landingStep: asked("verifying") },
  // A quote is asked for by a Land press, and for a builder's statement in a review that may not have been asked to land.
  quoting: { ended: false, settled: false, waitsOnPerson: false, cancellable: true, track: (_, r) => r.land === null ? "review" : "landing", landingStep: asked("checking") },
  approved: { ended: true, settled: false, waitsOnPerson: true, cancellable: false, track: (_, r) => r.land === null ? "review" : "landing" },
  merging: { ended: false, settled: false, waitsOnPerson: false, cancellable: true, landing: (phase) => phase.authorized === null ? null : "merges", track: "landing", landingStep: reached("merging") },
  deploying: { ended: false, settled: false, waitsOnPerson: false, cancellable: false, landing: () => "deploys", track: "landing", landingStep: reached("deploying") },
  "rolling-back": { ended: false, settled: false, waitsOnPerson: false, cancellable: false, landing: () => "rolls back", track: "landing", landingStep: reached("deploying", true) },
  landed: { ended: true, settled: true, waitsOnPerson: false, cancellable: false, track: "deployed", landingStep: reached("landed") },
  "needs-person": {
    ended: true, settled: false, waitsOnPerson: true, cancellable: true, track: (_, r) => r.merged === null ? "review" : "landing",
    landingStep: (_, r) => r.merged !== null && r.land !== null ? { step: "deploying", failed: true } : null,
  },
  merged: { ended: true, settled: true, waitsOnPerson: false, cancellable: false, track: "deployed" },
  closed: { ended: true, settled: true, waitsOnPerson: false, cancellable: false, track: null },
  cancelled: { ended: true, settled: true, waitsOnPerson: false, cancellable: false, track: null },
} as const satisfies { [K in PhaseKind]: PhaseRow<Extract<Phase, { kind: K }>> };
export type EndedKind = { [K in PhaseKind]: typeof phases[K]["ended"] extends true ? K : never }[PhaseKind];
// Each row's functions take its own phase, which `phase.kind` picks, so the row of any phase reads it.
const rowAt = (kind: PhaseKind) => phases[kind] as unknown as PhaseRow<Phase>;
const rowOf = (phase: Phase) => rowAt(phase.kind);
type Flags = Record<"ended" | "settled" | "waitsOnPerson" | "cancellable" | "landing" | "awaitsBuilder", boolean>;
/** The phase kinds whose row's flags pass `has`, which the store's SQL filters read. */
export const kindsWhere = (has: (flags: Flags) => boolean) => (Object.keys(phases) as PhaseKind[]).filter((kind) => {
  const { ended, settled, waitsOnPerson, cancellable, landing, awaitsBuilder } = rowAt(kind);
  return has({ ended, settled, waitsOnPerson, cancellable, landing: landing !== undefined, awaitsBuilder: awaitsBuilder !== undefined });
});
export const ended = (r: Pick<Review, "phase">) => rowOf(r.phase).ended;
export const settled = (r: Pick<Review, "phase">) => rowOf(r.phase).settled;
export const waitsOnPerson = (r: Review | null) => r !== null && rowOf(r.phase).waitsOnPerson;
export const inLanding = (r: Pick<Review, "phase">) => rowOf(r.phase).landing !== undefined;
export const landingVerb = (r: Pick<Review, "phase">) => rowOf(r.phase).landing?.(r.phase) ?? null;
export const trackStep = (r: Review): TrackStep | null => {
  const { track } = rowOf(r.phase);
  return typeof track === "function" ? track(r.phase, r) : track;
};
export const landingAt = (r: Review) => rowOf(r.phase).landingStep?.(r.phase, r) ?? null;
/**
 * A landing under way is seen through, so the person cannot cancel it. A review that ended for the person can be, so
 * it stops waiting on them.
 */
export const cancellable = (r: Pick<Review, "phase">) => rowOf(r.phase).cancellable && landingVerb(r) === null;
/**
 * How long after its request reached the reviewer a round keeps the builder's pylon up, so findings find it awake rather
 * than paused for 25 seconds of waking, and a reviewer that never answers holds no memory for the hours until the person.
 */
const builderAwaitedMs = 30 * 60_000;
/** Until when `r` keeps its builder's pylon up, counted from the builder's last activity, which a delivery is. */
export const builderAwaited = (r: Review): { from: number; until: number } | null =>
  rowOf(r.phase).awaitsBuilder?.(r.phase, r) === true ? { from: r.since, until: r.since + builderAwaitedMs } : null;

/** A needs-person phase for `cause` whose holds are `items`. A string is a reason of the loop's own. */
export const personPhase = (cause: HoldCause, ...items: readonly (Hold | string)[]) => {
  const holds = items.map((h): Hold => typeof h === "string" ? { code: "loop", text: h } : h);
  return { kind: "needs-person" as const, cause, reasons: holds.map((h) => h.text), holds };
};

/**
 * A gate that stopped an approval: the P0 `finding` the builder answers, what `failed`, the `verdict` its findings
 * message gives, the hold's `code` and its text once the builder `pushedNothing` for it, and the gate's `output`.
 */
interface GateFailure { kind: "check" | "live" | "conflict" | "statement"; finding: Finding; failed: string; verdict: string; code: HoldCode; pushedNothing: string; output: string | null }
const gates = {
  check: (head: string, output: string): GateFailure => ({
    kind: "check", finding: { id: "CHECK", priority: "P0", where: ".nexus/check", summary: `.nexus/check failed at ${head}`, detail: output }, failed: ".nexus/check failed",
    verdict: "the repository's checks failed after the reviewer approved", code: "check-failed", pushedNothing: `.nexus/check failed at ${head}, and the builder pushed nothing for it`, output: checkOutput(output),
  }),
  live: (head: string, output: string): GateFailure => ({
    kind: "live", finding: { id: "LIVE", priority: "P0", where: ".nexus/verify", summary: `The live check failed at ${head}`, detail: output }, failed: "The live check failed",
    verdict: "the live check failed after the reviewer approved and the repository's checks passed", code: "live-failed", pushedNothing: `The live check failed at ${head}, and the builder pushed nothing for it`, output: liveOutput(output),
  }),
  conflict: (head: string, base: string): GateFailure => ({
    kind: "conflict", finding: {
      id: "CONFLICT", priority: "P0", where: `origin/${base}`, summary: `The branch conflicts with ${base}, so ${head} cannot merge`,
      detail: `Rebase the branch onto the current base: git fetch origin && git rebase origin/${base}. Resolve each conflict so that both sides' intent survives: keep what ${base} changed and what this pull request adds. Run the typecheck and the full test suite again, then push with git push --force-with-lease. A rebase that leaves the change as it was keeps the approval, and any other gets a new review round. If you cannot resolve a conflict, reject CONFLICT with the reason, and the person takes over.`,
    }, failed: `The branch conflicted with ${base}`,
    verdict: `the reviewer approved, but the branch conflicts with ${base}, so it cannot merge`, code: "loop", pushedNothing: `The branch conflicts with ${base}, and the builder did not rebase it`, output: null,
  }),
  statement: (head: string): GateFailure => ({
    kind: "statement", finding: {
      id: "STATEMENT", priority: "P0", where: "the pull request's description", summary: `No live check ran at ${head}, and the description does not say what could not be checked live`,
      detail: `The repository has no .nexus/verify at ${head}, so no live check ran, and the landing then needs the pull request's description to say what could not be checked live. The reviewer found no such passage in it. Add a section headed "Not checked live" to the description on GitHub. Name in it each part of this change that only a run on the real system would show works and that nothing here ran, or say that there is none and why. Claim nothing as checked live that was not run. Edit the description alone and push nothing: the reviewer then reads the section at this commit. If you cannot say, reject STATEMENT with the reason, and the person takes over.`,
    }, failed: "No live check ran, and the description did not say what could not be checked live",
    verdict: "the reviewer approved and the repository's checks passed, but no live check ran and the description does not say what could not be checked live", code: "not-checked-live",
    pushedNothing: `No live check ran at ${head}, and the builder did not add to the pull request's description what could not be checked live`, output: null,
  }),
};
/**
 * The gate that failed at `round`, or null. A round fails at most one: a failed check counts only once the reviewer
 * approves, the live check runs only after the check passes, the statement is asked for only where no live check
 * ran, and a conflict is recorded only when a merge after them is refused.
 */
export const gateFailure = (round: Round): GateFailure | null => round.check?.passed === false && reviewerApproved(round) ? gates.check(round.head, round.check.output)
  : round.live?.kind === "ran" && !round.live.passed ? gates.live(round.head, round.live.output)
  : round.conflict !== undefined ? gates.conflict(round.head, round.conflict.base)
  : round.unstated === "asked" ? gates.statement(round.head) : null;
/** A second reviewer's finding as the builder answers it. No finding's own ID has a dot, so it never meets one of the first reviewer's. */
export const secondId = (id: string) => `2.${id}`;
export const secondFindings = (round: Round): Finding[] => (round.secondVerdict?.findings ?? []).map((f) => ({ ...f, id: secondId(f.id) }));
export const reviewersFindings = (round: Round): Finding[] => [...round.verdict?.findings ?? [], ...secondFindings(round)];
/** What the builder must answer for a round: the reviewers' findings, and the finding of a gate that failed. */
export const findingsOf = (round: Round): Finding[] => {
  const gate = gateFailure(round);
  return [...reviewersFindings(round), ...gate === null ? [] : [gate.finding]];
};
/** The first of `seats` whose verdict at the round is no approval, or null when every one approved. */
export const unapprovedSeat = (round: Round, seats: readonly Seat[] = seatsOf(round)): Seat | null => seats.find((seat) => verdictAt(round, seat)?.verdict !== "approve") ?? null;
/** Every reviewer of the round approved it, whatever a gate after it found. */
export const reviewerApproved = (round: Round) => unapprovedSeat(round) === null;
/** An approval with no blocking finding open, the check included. */
export const approves = (round: Round) => reviewerApproved(round) && !findingsOf(round).some(blocks);
/**
 * Whether `nexus land` takes the review: approved, or held for the person after an approval whose check passed, at
 * the PR's head as far as the loop knows. A review that merged never lands again.
 */
export const landable = (r: Review) => r.merged === null && (r.phase.kind === "approved"
  || (r.phase.kind === "needs-person" && r.phase.unreviewed === undefined && r.rounds.at(-1)!.check?.passed === true && approves(r.rounds.at(-1)!)));
/**
 * Why `nexus land` refuses the review, or null when it takes it: its builder is not active, it merged, the PR watch
 * reads its PR as closed or merged outside it, or it is not landable. The dashboard offers Land by the same rule.
 */
export function cannotLand(r: Review, builder: { status: ThreadStatus }, pr?: Pick<PullRequest, "state">): string | null {
  if (builder.status !== "active") return `thread ${r.builder} is ${builder.status}`;
  if (r.merged !== null) return `review ${r.id} already merged pull request #${r.pr.number} as ${r.merged}, so it does not land again`;
  if (pr !== undefined && pr.state !== "open") return `pull request #${r.pr.number} is ${pr.state} on GitHub outside this review, so there is nothing to land`;
  if (!landable(r)) return `review ${r.id} of ${r.builder} is ${r.phase.kind}${r.phase.kind === "needs-person" ? `: ${r.phase.holds.map((h) => h.text).join(" ")}` : ""}, not approved with its checks passing`;
  return null;
}
/**
 * Whether the review is held for the person, for another cause than its rounds running out and with rounds left,
 * after an approval whose only blocking finding is a gate that failed, which a new head may answer. Changes the
 * reviewer requested stay the person's.
 */
export const heldForGate = (r: Review) => {
  const round = r.rounds.at(-1)!;
  return r.phase.kind === "needs-person" && r.phase.cause !== "rounds" && r.merged === null && roundsSpent(r) < r.maxRounds
    && reviewerApproved(round) && gateFailure(round) !== null;
};
/**
 * The rounds that count against the limit. One that approves again the head its previous round approved on the same
 * base reviewed nothing new, and an approval carried to the same change reviewed nothing at all.
 */
export const roundsSpent = (r: Pick<Review, "rounds">) => r.rounds.filter((round, i) => {
  const previous = r.rounds[i - 1];
  return round.carried === undefined && !(previous !== undefined && previous.head === round.head && previous.base === round.base && reviewerApproved(previous) && reviewerApproved(round));
}).length;
/** The rounds the PR's reviews spent and may spend, the earlier reviews' included, as the person reads them. */
export const prRounds = (r: Pick<Review, "rounds" | "maxRounds" | "earlierRounds">) => ({ spent: r.earlierRounds + roundsSpent(r), max: r.earlierRounds + r.maxRounds });
/**
 * The head `pr` was read at, when it is open there at another head than the latest round's and than the one its hold
 * named. A PR watch's read may be older than the round, so the loop confirms it with GitHub before it acts.
 */
export const pushedHead = (r: Review, pr: Pick<PullRequest, "state"> & { head?: string } | undefined): string | null =>
  pr?.state !== "open" || pr.head === undefined || r.rounds.at(-1)!.head === pr.head || (r.phase.kind === "needs-person" && r.phase.unreviewed === pr.head) ? null : pr.head;
/** Whether the review's gate pylon waits for a node to have room for it, which no queued builder thread takes first. */
export function waitsForRoom(phase: Phase): boolean {
  const run = phase.kind === "verifying" || phase.kind === "checking" ? phase : phase.kind === "reviewing" ? phase.check : undefined;
  return run?.thread === null && run.room === true;
}
/** The gate run `phase` steps: a reviewing round's check beside the reviewer, the check, or the live check. */
export const gateRun = (phase: Phase): GateRun | null => phase.kind === "checking" || phase.kind === "verifying" ? phase : phase.kind === "reviewing" ? phase.check ?? null : null;
/**
 * The review whose gate pylon gets the room that frees before a start of `r`'s, or null when none does: of the gates
 * in line, those that wait for room and those held behind such a wait before they tried, the one whose run began
 * first, unless that is `r`'s own. So waiting gates start oldest first, and a review's own wait never holds its own
 * steps. A held run keeps its `startedAt` until its start, so it keeps its place. With no `r`, the oldest wait, which
 * every queued builder waits behind.
 */
export function gateAhead(reviews: readonly Review[], r?: Pick<Review, "builder">): Review | null {
  const since = (w: Review) => gateRun(w.phase)!.startedAt;
  const inLine = (w: Review) => waitsForRoom(w.phase) || (gateRun(w.phase)?.thread === null && gateRun(w.phase)!.behind !== undefined);
  const oldest = reviews.filter(inLine).sort((a, b) => since(a) - since(b) || (a.builder < b.builder ? -1 : 1))[0];
  return oldest === undefined || oldest.builder === r?.builder ? null : oldest;
}
export const behindOf = (ahead: Review): Behind => ({ builder: ahead.builder, pr: ahead.pr.number, pylon: ahead.phase.kind === "verifying" ? "verify pylon" : "check thread" });
export const sameBehind = (a: Behind | undefined, b: Behind) => a?.builder === b.builder && a.pr === b.pr && a.pylon === b.pylon;
/**
 * Every thread the review names, with its part in it: its builder, its reviewers, the gate thread its phase runs, and
 * the verify pylon of each live check a round ran. One review may name a thread twice.
 */
export function reviewThreads(r: Review): (readonly [ThreadId, ReviewPart])[] {
  const gate = gateRun(r.phase)?.thread ?? null;
  return [
    [r.builder, "builder"], [r.reviewer, "reviewer"],
    ...r.second?.kind === "worker" ? [[r.second.thread, "second reviewer"] as const] : [],
    ...gate === null ? [] : [[gate, r.phase.kind === "verifying" ? "verify pylon" : "check thread"] as const],
    ...r.rounds.flatMap((round) => round.live?.kind === "ran" ? [[round.live.thread, "verify pylon"] as const] : []),
  ];
}
type ReviewPart = "builder" | "reviewer" | "second reviewer" | "check thread" | "verify pylon";
/** The check thread `phase` holds: a checking round's, or a reviewing round's, which runs beside the reviewer. */
export const checkThread = (phase: Phase): ThreadId | null => phase.kind === "verifying" ? null : gateRun(phase)?.thread ?? null;
export const checkOutput = (output: string) => `The check's output:\n${output}`;
export const liveOutput = (output: string) => `The live check's output:\n${output}`;
