/**
 * The review loop: once a builder thread's pull request is open, a reviewer thread on another model reviews it, the
 * builder fixes or rejects each finding and pushes, and the reviewer reviews the new commits, until it approves or the
 * rounds run out. The control plane runs the repository's checks at each round's head while the reviewer reads it, and
 * once both the approval and the checks are in, its live check when the head has a `.nexus/verify`, and, when the person
 * asked for it, lands the PR under the merge policy (policy.ts): merge, then deploy and roll back if the fleet is not
 * healthy (landing.ts, wired through review-merge.ts). On a shared install the reviewer is one Claude worker on the
 * asker's login, and nothing lands.
 *
 * Seat resolution lives in `review-seats.ts`, conversation plumbing in `review-talk.ts`, holds questions and Land
 * presses in `review-holds.ts`, and merge preflight / landing integration in `review-merge.ts`.
 */
import { randomBytes } from "node:crypto";
import type { Hold } from "../contract/reserved.ts";
import type { Project } from "../contract/projects.ts";
import type { Behind, GateRun, HoldCause, Phase, PhaseKind, Refused, Review, SecondReviewer } from "../contract/reviews.ts";
import { maxRounds } from "../contract/reviews-parse.ts";
import type { PullRequest } from "../contract/threads.ts";
import { newThreadId, type ThreadId } from "../foundation/ids.ts";
import { withBuiltIns, type HarnessDefinitions } from "../protocol/harnesses.ts";
import type { Agent, Effort } from "../protocol/roles.ts";
import { scopedFlight } from "../util/single-flight.ts";
import type { AgentState } from "./agent-conversation.ts";
import { checkCaller, mint, reviewerCaller, verifyCaller } from "./agent-protocol.ts";
import type { CheckRuns } from "./gate.ts";
import type { GitHub, GitHubLanding, PrSnapshot } from "./github.ts";
import type { Inbox } from "./inbox.ts";
import { installPolicy, type InstallPolicy } from "./install-policy.ts";
import { logOnce, type Log } from "./log-once.ts";
import type { Owed } from "./owed-review.ts";
import { landingOff, solo, type People } from "./people.ts";
import { unstated } from "./policy.ts";
import { prWatchMs } from "./pr-watch-model.ts";
import { landsOnItsOwn } from "./project.ts";
import { builderNotes, reviewerRequest } from "./prompts.ts";
import { isOpenStatus, openStatuses } from "./reconcile.ts";
import { NoRoom, Refusal } from "./refusal.ts";
import type { Registry } from "./registry.ts";
import { reviewHolds } from "./review-holds.ts";
import { githubChecksMs, reviewMerge } from "./review-merge.ts";
import {
  behindOf, cancellable, checkOutput, checkThread, descriptionDigest, ended, type EndedKind, gateAhead, gateFailure,
  gateRun, heldForGate, humanLabel, inLanding, landable, liveOutput, personPhase, reviewerApproved, reviewersFindings,
  roundsSpent, sameBehind, seatsFor, seatsOf, settled, verdictAt, verdictsFor, waitsOnPerson,
} from "./review-model.ts";
import {
  builderSeat, claudeReviewHarness, reviewerEfforts, reviewerFor, reviewerStart, secondReviewerFor, secondRuleFor,
  secondSeatFor, startingSecond,
} from "./review-seats.ts";
import { outboxParty, resend, reviewTalk, send, throttle, toBuilder, withRound } from "./review-talk.ts";
import type { Start, StartRequest } from "./start-request.ts";
import type { Thread } from "./thread-store.ts";
import { owedOf, servesReview, threadRole } from "./work-model.ts";
import { defaultWorkerHarness, resolveWorkerHarness } from "./worker-driver.ts";

export { githubChecksMs, reviewerFor, secondReviewerFor };

type ReviewRegistry = Pick<Registry, "threads" | "questions" | "releases" | "reviews" | "nodes" | "now" | "planning" | "prWatches" | "projects" | "roles" | "harnesses"> & { placement: Pick<Registry["placement"], "heldFor"> };

const checkMs = 60 * 60_000;
/** How long a second reviewer's start is tried, once a minute, before the review goes on without it. */
const secondStartMs = 30 * 60_000;
const secondRetryMs = 60_000;
/**
 * The harness reviewer reads the change and runs little, so its guest needed 0.33 GiB at 1% CPU, while the host held
 * 3.5 GiB for its project's pylon, since a guest never gives back memory it touched. A Claude Code reviewer needed
 * 0.54 GiB. A 2 GiB pylon has about 1.8 GiB available when idle, which leaves room, since a guest out of memory stalls
 * rather than having a process killed. A project sized under it keeps its own memory.
 */
const firstReviewerMemoryGiB = 2;

export interface ReviewDeps {
  registry: ReviewRegistry;
  github: GitHub;
  inbox: Inbox;
  /** What the agent did since the loop's last message to it, read once per step (agent-conversation.ts). */
  agentState(t: Thread, since: number): Promise<AgentState>;
  /** The builder's brief, its first message, or null when it has none (agent-conversation.ts). */
  brief(t: Thread): Promise<string | null>;
  /** Whether the person wrote to the thread after `since` (agent-conversation.ts). */
  personWrote(t: Thread, since: number): Promise<boolean>;
  /** The check runs, and the live check's in verify pylons. Each tells `ended` of a run that ended, so the review waiting on it steps at once. */
  runs(ended: (thread: ThreadId) => void): { checks: CheckRuns; live: CheckRuns };
  startThread(start: Start): Promise<Thread>;
  /** The model the harness runs every thread on. */
  harnessModel: string;
  /** control.json's harness definitions, whose workers a reviewer seat can name. */
  harnesses?: HarnessDefinitions | undefined;
  /** The control plane's own node, for the release view, the repository its releases come from, and the branch it releases from. */
  release: { self: string | undefined; repo: string; branch: string };
  /**
   * How a solo install lands: the writes of a merge, and whether `caller` may land, which takes the right to deploy and
   * is asked again before every merge. A shared install has none, so no review it runs can merge.
   */
  lands: { github: GitHubLanding; mayLand(caller: string): boolean } | null;
  /** A shared install's review runs one reviewer on the asker's login, and the install starts none on its own. */
  people?: People | undefined;
  /** Solo-vs-shared install policy; derived from `people` when omitted. */
  policy?: InstallPolicy | undefined;
  /** Tells the planner a thread's status changed, so an archived thread's pylon pauses at once. */
  wake(t: Thread): void;
  log: Log;
  now?: () => number;
}

export function reviewLoop(deps: ReviewDeps) {
  const { registry, github, inbox, agentState, release, lands, log, people = solo } = deps;
  const policy = deps.policy ?? installPolicy(people);
  const definitions = deps.harnesses === undefined ? registry.harnesses : withBuiltIns(deps.harnesses);
  const now = deps.now ?? Date.now;
  const startedAt = now();
  // The failures each pass retries. Never log transport errors' text: a fetch implementation may put authorization headers in them.
  const retried = logOnce(log);
  /** What `attempt` came to, or `r` when it failed, which is logged once under `key` and tried again on a later pass. */
  const orRetry = (r: Review, key: string, what: string, attempt: Promise<Review>): Promise<Review> => attempt.then((next) => {
    retried.ok(key);
    return next;
  }, (err: unknown) => {
    retried.failed(key, `review ${r.id} of ${r.builder}: ${what} and will be tried again (${(err as Error).name})`);
    return r;
  });
  const passes = scopedFlight(pass);
  let closed = false;
  // A check's stream can end after close, and its wake then finds the registry closed.
  const wake = (id: ThreadId) => closed ? Promise.resolve() : passes.wake(id);
  const { checks, live } = deps.runs((id) => void wake(id));
  const poll = passes.poll;

  /**
   * What holds a start of `r`'s new reviewer, second reviewer or gate pylon: another review's gate pylon that waits for
   * room and began before any wait of `r`'s own, so the room that frees goes to the oldest wait. A shared install holds
   * no start behind another: the planner's fair-share line orders every start there.
   */
  const heldBehind = (r: Review): Behind | null => {
    if (policy.fairShare) return null;
    const ahead = gateAhead(registry.reviews.reviewsToStep(), r);
    return ahead === null ? null : behindOf(ahead);
  };

  /** Each PR as GitHub said it in this pass, which a step reads rather than GitHub again. A landing reads it afresh. */
  let reads = new Map<string, Promise<PrSnapshot>>();
  const prKey = (r: { pr: Pick<Review["pr"], "repo" | "number"> }) => `${r.pr.repo}:${r.pr.number}`;
  const read = (r: { pr: Pick<Review["pr"], "repo" | "number"> }) => {
    if (!reads.has(prKey(r))) reads.set(prKey(r), github.poll(r.pr.repo, r.pr.number));
    return reads.get(prKey(r))!;
  };
  const invalidatePr = (r: { pr: Pick<Review["pr"], "repo" | "number"> }) => { reads.delete(prKey(r)); };
  const owedTries = throttle(prWatchMs, now);

  /** The check thread or verify pylon `phase` holds, and the runs it is one of. */
  const gateThread = (phase: Phase): { thread: ThreadId; runs: CheckRuns } | null => {
    const thread = gateRun(phase)?.thread ?? null;
    return thread === null ? null : { thread, runs: phase.kind === "verifying" ? live : checks };
  };
  const end = (r: Review, phase: Extract<Phase, { kind: EndedKind }>): Review => {
    const gate = gateThread(r.phase);
    if (gate !== null) gate.runs.discard(gate.thread);
    // A review that ends asks its builder nothing more, so the person who adds the statement of what could not be checked live can land it.
    if (r.rounds.at(-1)?.unstated === "asked") r = withRound(r, { unstated: "answered" });
    return { ...r, phase, outbox: null, ...r.second?.kind === "worker" && { second: { ...r.second, outbox: null } } };
  };
  const toPerson = (r: Review, cause: HoldCause, ...items: (Hold | string)[]): Review => end(r, personPhase(cause, ...items));
  const refuseLanding = () => { if (lands === null) throw landingOff(); };
  const projectLands = (setting: Project["autoReview"]) => lands !== null && landsOnItsOwn(setting);
  const outside = (r: Review, state: PullRequest["state"] | undefined): Review | null =>
    state === "closed" || (state === "merged" && r.land === null) ? end(r, { kind: state }) : null;
  const endedOnGitHub = async (r: Review) => outside(r, (await read(r)).pr.state);
  const ranOut = (r: Review, ...items: (Hold | string)[]): Review => end(r, { ...personPhase("rounds", ...items), label: { state: "adding" } });
  const checking = (): Phase => ({ kind: "checking", startedAt: now(), thread: null });

  const merges = reviewMerge({
    registry, release, github, lands, now, readPr: read, invalidatePr,
    recordHolds: (r) => holds.recordHolds(r),
    toReviewers: (r, head, base) => talk.toReviewers(r, head, base),
    checking, outside, end, toPerson,
  });
  const { deploys, ofReleaseRepo, watchedPr } = merges;
  const holds = reviewHolds({
    threads: registry.threads, questions: registry.questions, reviews: registry.reviews, projects: registry.projects,
    github, lands, refuseLanding, deploys, ofReleaseRepo, readPr: read, invalidatePr, watchedPr, checking, poll, log, now,
  });
  const secondRule = (project: Project, repo: string, number: number) =>
    secondRuleFor(project, policy, registry.roles, () => github.files(repo, number), ofReleaseRepo({ pr: { repo } }));
  const secondFor = (rule: string, models: Review["models"], project: Project): SecondReviewer =>
    secondSeatFor(rule, models, project, registry.roles, definitions, now());
  const joinSecond = async (r: Review): Promise<Review> => {
    const { second } = r;
    if (second?.kind === "none" || second?.kind === "starting") return r;
    if (second?.kind === "worker") return registry.threads.thread(second.thread)?.status === "active" ? r : { ...r, second: startingSecond(second.rule, second.model, now()) };
    const project = registry.projects.project(registry.threads.thread(r.builder)!.project)!;
    const rule = await secondRule(project, r.pr.repo, r.pr.number);
    return rule === null ? r : { ...r, second: secondFor(rule, r.models, project) };
  };
  const talk = reviewTalk({
    threads: registry.threads, placement: registry.placement, reviews: registry.reviews,
    inbox, agentState, policy, startedAt, now, readPr: read, outside, endedOnGitHub, toPerson, ranOut, checking,
    carryApproval: merges.carryApproval, joinSecond,
  });

  /** Past every check, a review records what holds its head, then stops at approval, or lands when asked to. */
  const checked = async (r: Review): Promise<Review> => {
    const next = await holds.recordHolds(r) ?? r;
    // A landing asked for before the install became shared is dropped, so a merge on GitHub ends the review as merged.
    if (lands === null) return { ...next, land: null, phase: { kind: "approved", onGitHub: true } };
    return { ...next, phase: r.land === null ? { kind: "approved" } : { kind: "merging", authorized: null } };
  };
  /** Past the check at the round's head: the live check runs where the head has a `.nexus/verify` and none ran there yet. */
  const checkPassed = async (r: Review, verifies: boolean): Promise<Review> => {
    if (verifies) return { ...r, phase: { kind: "verifying", startedAt: now(), thread: null } };
    const next = r.rounds.at(-1)!.live === undefined ? withRound(r, { live: { kind: "absent" } }) : r;
    const round = next.rounds.at(-1)!;
    if (unstated(round) && round.unstated === undefined) return toBuilder(withRound(await holds.recordHolds(next) ?? next, { unstated: "asked" }));
    return await checked(next);
  };
  /** The failed check or live check of `next`'s round goes back to the builder as a P0 finding, unless no round is left or it failed at that head before. */
  const gateFailed = (r: Review, next: Review): Review => {
    const head = r.rounds.at(-1)!.head;
    const gate = gateFailure(next.rounds.at(-1)!)!;
    const output = gate.output === null ? [] : [gate.output];
    const again = r.rounds.slice(0, -1).some((earlier) => earlier.head === head && gateFailure(earlier)?.kind === gate.kind) ? [{ code: gate.code, text: `${gate.failed} again at ${head}, where it failed before.` }] : [];
    if (roundsSpent(r) >= r.maxRounds) return ranOut(next, { code: gate.code, text: `${gate.failed} at ${head} after the last round this review allows.` }, ...again, ...output);
    if (again.length) return toPerson(next, "gate", ...again, ...output);
    return toBuilder(next);
  };
  /** The check or live check could not run at the round's head; a PR at another head by then gets a round of its own instead. */
  const unrunnable = async (r: Review, hold: Hold, output: string): Promise<Review> => {
    const { pr, detail } = await read(r);
    if (pr.state !== "open" || detail.head === r.rounds.at(-1)!.head) return outside(r, pr.state) ?? toPerson(r, "no-verdict", hold, output);
    const next = await merges.newHead(r, detail.head, detail.base, `The pull request's head moved to ${detail.head}`);
    const gate = gateThread(r.phase);
    if (gate !== null) gate.runs.discard(gate.thread);
    return next;
  };
  const checkUnrunnable = (r: Review, output: string) =>
    unrunnable(r, { code: "check-failed", text: `.nexus/check could not run at ${r.rounds.at(-1)!.head}.` }, checkOutput(output));

  /** The round's check beside its reviewer, started at the round's head unless the round has its result. */
  const checkWhileReading = async (r: Review, phase: Extract<Phase, { kind: "reviewing" }>, builder: Thread): Promise<Review> => {
    const check = phase.check ?? { startedAt: now(), thread: null };
    if (r.rounds.at(-1)!.check !== null || check.unrunnable !== undefined || (check.refused !== undefined && check.room === undefined)) return r;
    const step = await stepGate(r, "beside", check, builder);
    if (step.kind === "ended") return step.review;
    if (step.kind === "run") return step.run === check ? r : { ...r, phase: { ...phase, check: step.run } };
    checks.discard(step.thread);
    if (step.kind === "unrunnable") return { ...r, phase: { ...phase, check: { ...check, thread: null, unrunnable: step.output } } };
    const { check: _, ...reading } = phase;
    return withRound({ ...r, phase: reading }, { check: { passed: step.passed, output: step.output } });
  };
  /** One step of a gate run at the latest round's head: the run beside the reviewer, the check, or the live check. */
  const stepGate = async <Run extends GateRun & Refused>(r: Review, kind: "beside" | "check" | "live", run: Run, builder: Thread): Promise<
    { kind: "ended"; review: Review } | { kind: "run"; run: Run | GateRun } | { kind: "unrunnable"; thread: ThreadId; output: string } | { kind: "done"; thread: ThreadId; passed: boolean; output: string }
  > => {
    const runs = kind === "live" ? live : checks;
    const { head } = r.rounds.at(-1)!;
    if (run.thread === null) {
      const behind = heldBehind(r);
      if (behind !== null) return { kind: "run", run: sameBehind(run.behind, behind) ? run : { ...run, behind } };
      const gone = await endedOnGitHub(r);
      if (gone !== null) return { kind: "ended", review: gone };
      const held = run.behind !== undefined || run.room === true;
      let started: Awaited<ReturnType<CheckRuns["start"]>>;
      try {
        started = await runs.start(builder, r.pr.branch, head, kind === "beside" || undefined);
      } catch (err) {
        if (run.behind === undefined || run.room === true) throw err;
        log(`review ${r.id} of ${r.builder}: a ${kind === "live" ? "live check" : "check"} that waited in line did not start and will be tried again (${(err as Error).name})`);
        return { kind: "run", run: { startedAt: now(), thread: null } };
      }
      const startedAt = held && !("room" in started && started.room) ? now() : run.startedAt;
      if ("thread" in started) return { kind: "run", run: { startedAt, thread: started.thread } };
      if (kind === "check" && !started.room) {
        if (held) return { kind: "run", run: { startedAt, thread: null } };
        throw new Error(started.refused);
      }
      if (run.behind === undefined && run.refused === started.refused && (run.room === true) === started.room) return { kind: "run", run };
      const { room: _, behind: __, ...kept } = run;
      return { kind: "run", run: { ...kept, startedAt, refused: started.refused, ...started.room && { room: true as const } } };
    }
    const state = runs.step(run.thread, head);
    if (state.kind === "void") {
      runs.discard(run.thread);
      return { kind: "run", run: { startedAt: run.room === true ? now() : run.startedAt, thread: null } };
    }
    if (state.kind === "unrunnable" || state.kind === "done") return { ...state, thread: run.thread };
    if (state.kind === "waiting" && state.inLine !== undefined) {
      return { kind: "run", run: run.room === true && run.refused === state.inLine ? run : { ...run, refused: state.inLine, room: true as const } };
    }
    if (run.room === true) return { kind: "run", run: { startedAt: now(), thread: run.thread } };
    return { kind: "run", run };
  };

  const steps: { [K in Exclude<PhaseKind, EndedKind>]: (r: Review, phase: Extract<Phase, { kind: K }>, builder: Thread) => Promise<Review> } = {
    async reviewing(r, phase, builder) {
      const { next, heard } = await talk.hearReviewers(r);
      const round = next.rounds.at(-1)!;
      if (seatsOf(round).some((seat) => verdictAt(round, seat) === null)) {
        if (next !== r) return next;
        const checked = await orRetry(r, `${r.id} check`, "the check beside the reviewer did not start", checkWhileReading(r, phase, builder));
        if (checked !== r) return checked;
        return talk.waitReviewers(r, phase, heard);
      }
      const n = roundsSpent(next);
      if (reviewerApproved(round)) {
        if (phase.check?.unrunnable !== undefined) return await checkUnrunnable(next, phase.check.unrunnable);
        const { check } = phase;
        const after: Phase = check === undefined || (check.refused !== undefined && check.room === undefined) ? checking()
          : { kind: "checking", startedAt: check.startedAt, thread: check.thread, ...check.behind && { behind: check.behind }, ...check.room && { room: true, refused: check.refused! } };
        return reviewersFindings(round).length ? send({ ...next, phase: after }, "builder", () => builderNotes(next)) : { ...next, phase: after, nudges: 0 };
      }
      const asks = seatsOf(round).filter((seat) => verdictAt(round, seat)!.verdict === "changes");
      const asking = asks.length === 2 ? "Both reviewers still request" : asks[0] === "second" ? "The second reviewer still requests" : "The reviewer still requests";
      if (n >= r.maxRounds) return ranOut(next, `${asking} changes after ${n} rounds, the most this review allows.`);
      const check = checkThread(phase);
      const run = check === null ? null : checks.result(check);
      if (check !== null) checks.discard(check);
      return toBuilder(run !== null ? withRound(next, { check: { passed: run.passed, output: run.output } }) : next);
    },
    ...talk.steps,
    async checking(r, phase, builder) {
      const round = r.rounds.at(-1)!;
      if (phase.thread === null && round.check !== null) return round.check.passed ? await checkPassed(r, round.live === undefined && await github.has(r.pr.repo, round.head, ".nexus/verify")) : gateFailed(r, r);
      if (phase.room === undefined && phase.behind === undefined && now() - phase.startedAt > checkMs) return toPerson(r, "no-verdict", { code: "check-failed", text: `.nexus/check gave no verdict within ${checkMs / 60_000} minutes at ${round.head}.` });
      const step = await stepGate(r, "check", phase, builder);
      if (step.kind === "ended") return step.review;
      if (step.kind === "run") return step.run === phase ? r : { ...r, phase: { kind: "checking", ...step.run } };
      if (step.kind === "unrunnable") return await checkUnrunnable(r, step.output);
      const verifies = step.passed && round.live === undefined && await github.has(r.pr.repo, round.head, ".nexus/verify");
      const next = withRound({ ...r, phase: { ...phase, thread: null } }, { check: { passed: step.passed, output: step.output } });
      const after = step.passed ? await checkPassed(next, verifies) : gateFailed(r, next);
      checks.discard(step.thread);
      return after;
    },
    async verifying(r, phase, builder) {
      const round = r.rounds.at(-1)!;
      const refused = phase.refused === undefined ? [] : [`No node could take its verify pylon: ${phase.refused}`];
      if (phase.room === undefined && phase.behind === undefined && now() - phase.startedAt > checkMs) return toPerson(r, "no-verdict", { code: "live-failed", text: `The live check gave no verdict within ${checkMs / 60_000} minutes at ${round.head}.` }, ...refused);
      const step = await stepGate(r, "live", phase, builder);
      if (step.kind === "ended") return step.review;
      if (step.kind === "run") return step.run === phase ? r : { ...r, phase: { kind: "verifying", ...step.run } };
      if (step.kind === "unrunnable") return await unrunnable(r, { code: "live-failed", text: `The live check could not run at ${round.head}.` }, liveOutput(step.output));
      const next = withRound({ ...r, phase: { kind: "verifying", startedAt: phase.startedAt, thread: null } }, { live: { kind: "ran", thread: step.thread, passed: step.passed, output: step.output } });
      const after = step.passed ? await checked(next) : gateFailed(r, next);
      live.discard(step.thread);
      return after;
    },
    ...merges.steps,
  };

  async function step(r: Review): Promise<Review> {
    // Saved before the step awaits anything, so a pylon that leaves the line meanwhile counts from then.
    const seen = talk.marked(r);
    if (seen !== r) return seen;
    const ready = await orRetry(r, `${r.id} holds`, "its holds were not asked about", holds.askHolds(r));
    if (ready !== r) return ready;
    if (lands === null && r.phase.kind === "approved" && r.phase.onGitHub !== true) return { ...r, land: null, phase: { kind: "approved", onGitHub: true } };
    if ((r.phase.kind === "needs-person" && r.merged === null) || r.phase.kind === "approved") {
      const waitingPr = await merges.stepWaitingPr(r);
      if (waitingPr !== null) return waitingPr;
    }
    if (r.phase.kind === "needs-person" && r.phase.label?.state === "adding") {
      const result = await github.label(r.pr.repo, r.pr.number, humanLabel);
      if (result.kind === "labelled") return { ...r, phase: { ...r.phase, label: { state: "added" } } };
      return { ...r, phase: { ...r.phase, label: { state: "failed", why: result.message }, ...personPhase(r.phase.cause, ...r.phase.holds,
        `Nexus could not add the label "${humanLabel}" to pull request #${r.pr.number} (${result.message}). Labelling needs a token that may write issues or pull requests, which only the person can grant.`) } };
    }
    if (ended(r) && r.outbox === null) return r;
    const builder = registry.threads.thread(r.builder);
    const reviewer = registry.threads.thread(r.reviewer);
    const landing = inLanding(r);
    const livePhase = !landing && !ended(r);
    if (livePhase) {
      const gone = outside(r, watchedPr(r)?.state);
      if (gone !== null) return gone;
    }
    for (const [who, t] of [["builder", builder], ...r.reviewerStarted ? [["reviewer", reviewer] as const] : []] as const) {
      if (landing || t?.status === "active") continue;
      if (t !== undefined && !isOpenStatus(t.status)) return end(r, { kind: "cancelled", who, status: t.status });
      return toPerson(r, "thread", `The ${who} thread ${t?.id ?? ""} is ${t?.status ?? "gone"}, so the review stopped.`);
    }
    if (!r.reviewerStarted) return await startFirst(r, builder!);
    const second = r.second?.kind === "worker" ? r.second : null;
    const secondThread = second === null ? undefined : registry.threads.thread(second.thread);
    if (second !== null && r.phase.kind === "reviewing" && secondThread?.status !== "active") {
      return toPerson(r, "thread", `The second reviewer thread ${second.thread} is ${secondThread?.status ?? "gone"}, so the review stopped.`);
    }
    if (r.second?.kind === "starting" && r.phase.kind === "reviewing") {
      const startingSecondState = r.second;
      const behind = heldBehind(r);
      if (behind !== null) {
        if (!sameBehind(startingSecondState.behind, behind)) return { ...r, second: { ...startingSecondState, behind } };
      } else if (startingSecondState.behind !== undefined) {
        const { behind: _, ...freed } = startingSecondState;
        return { ...r, second: { ...freed, since: now(), tried: null } };
      } else if (startingSecondState.tried === null || now() - startingSecondState.tried >= secondRetryMs) {
        return await startSecond(r, (await read(r)).detail);
      }
    }
    const to = outboxParty(r);
    if (to !== undefined) return await talk.flushOutbox(r, to, livePhase);
    const phase = r.phase;
    if (ended(r)) return r;
    const next = await (steps[phase.kind as keyof typeof steps] as (r: Review, p: Phase, b: Thread) => Promise<Review>)(r, phase, builder!);
    return livePhase && ended(next) ? await endedOnGitHub(next) ?? next : next;
  }

  const finished = (...ids: ThreadId[]): Thread[] => ids.map((id) => registry.threads.thread(id))
    .filter((t): t is Thread => t !== undefined && !t.working && isOpenStatus(t.status));
  const usesReviewer = (r: Review) => !ended(r) || (r.merged === null && (landable(r) || heldForGate(r)));
  const reviewersOf = (r: Review): ThreadId[] => [r.reviewer, ...r.second?.kind === "worker" ? [r.second.thread] : []];

  /** A pass over the reviews whose builder, reviewer or gate thread `only` names, or over every review and the sweeps. */
  async function pass(only: ReadonlySet<ThreadId> | null) {
    reads = new Map();
    const reviews = registry.reviews.reviewsToStep();
    if (only !== null) return await stepEach(reviews.filter((r) => [r.builder, ...reviewersOf(r), gateThread(r.phase)?.thread].some((id) => id !== undefined && only.has(id))));
    const held = new Set(reviews.flatMap((r) => gateThread(r.phase)?.thread ?? []));
    for (const t of registry.threads.storedThreads({ status: ["active", "idle", "archived"], startedBy: checkCaller })) if (!held.has(t.id)) checks.discard(t.id);
    for (const t of registry.threads.storedThreads({ status: ["active"], startedBy: verifyCaller })) if (t.lastHumanActivityAt === t.createdAt && !held.has(t.id)) live.discard(t.id);
    const using = new Set(reviews.filter(usesReviewer).flatMap((r) => ended(r) ? [r.reviewer] : reviewersOf(r)));
    const left = registry.threads.storedThreads({ status: openStatuses, startedBy: reviewerCaller }).filter((t) => !using.has(t.id) && t.lastHumanActivityAt === t.createdAt);
    for (const t of finished(...left.map((t) => t.id))) {
      registry.threads.setThreadStatus(t.id, "archived");
      deps.wake(t);
    }
    for (const r of registry.reviews.landedInTurn()) {
      try {
        if (r.phase.kind !== "landed" || r.phase.inTurn === undefined) continue;
        const builder = registry.threads.thread(r.builder);
        if (builder?.working === true && isOpenStatus(builder.status)) continue;
        const { inTurn, ...phase } = r.phase;
        const transcript = registry.threads.claudeWorker(r.builder) === undefined ? null : registry.threads.claudeTranscript(r.builder);
        if (builder !== undefined && isOpenStatus(builder.status) && transcript !== null && (transcript?.readAt ?? -Infinity) < Math.max(inTurn, builder.lastReplyAt ?? -Infinity)) continue;
        const theirs = builder === undefined || !isOpenStatus(builder.status) || await deps.personWrote(builder, inTurn);
        const fresh = registry.threads.thread(r.builder);
        if (fresh?.working === true && isOpenStatus(fresh.status)) continue;
        const kept = !theirs && fresh !== undefined && isOpenStatus(fresh.status) && await merges.keepsWork(r);
        const latest = registry.threads.thread(r.builder);
        if (latest?.working === true && isOpenStatus(latest.status)) continue;
        const archive = !theirs && !kept && latest !== undefined && isOpenStatus(latest.status) ? [latest] : [];
        if (registry.reviews.saveReview({ ...r, phase }, archive.map((t) => t.id), r)) for (const t of archive) deps.wake(t);
        retried.ok(`${r.id} builder`);
      } catch (err) {
        retried.failed(`${r.id} builder`, `review ${r.id} of ${r.builder}: its landed builder was not archived and will be tried again (${(err as Error).name})`);
      }
    }
    await stepEach(reviews);
    await startOwed();
    const stepped = new Set(reviews.map((r) => r.builder));
    try {
      holds.dropUnstepped(stepped);
      retried.ok("drop questions");
    } catch (err) {
      retried.failed("drop questions", `the questions of reviews no pass steps were not dropped and will be tried again (${(err as Error).name})`);
    }
  }

  /** Starts each builder's owed review that is due (owed-review.ts), or asks GitHub about waiting ones. */
  async function startOwed() {
    if (policy.shared) return;
    let threads: ThreadId[];
    try {
      threads = registry.threads.storedThreads({ status: ["active"] }).map((t) => t.id);
      retried.ok("owed reviews");
    } catch (err) {
      retried.failed("owed reviews", `the owed reviews were not read and will be tried again (${(err as Error).name})`);
      return;
    }
    for (const id of threads) {
      let owed: Owed[];
      try {
        const t = registry.threads.thread(id);
        owed = t === undefined ? [] : owedOf(deps.harnesses === undefined ? registry : { ...registry, harnesses: definitions }, t);
      } catch (err) {
        retried.failed(`${id} owed`, `${id}: its owed reviews were not read and will be tried again (${(err as Error).name})`);
        continue;
      }
      const candidates = [...owed.filter((o) => o.kind === "due"), ...owed.filter((o) => o.kind === "waiting" && o.asks === true)];
      for (const { pr } of candidates) {
        const key = `${pr.repo}:${pr.number} owed`;
        if (!owedTries.due(key)) continue;
        owedTries.mark(key);
        try {
          const t = registry.threads.thread(id)!;
          const setting = registry.projects.project(t.project)!.autoReview!;
          await begin(t, pr, { land: projectLands(setting) ? { requestedBy: setting.enabledBy, fromProject: true } : null, auto: true, mergeable: true });
          owedTries.clear(key);
          retried.ok(key);
          break;
        } catch (err) {
          retried.failed(key, `${id}: its owed review of pull request #${pr.number} did not start and will be tried again (${err instanceof Refusal ? err.message : (err as Error).name})`);
        }
      }
    }
  }

  async function stepEach(reviews: readonly Review[]) {
    for (const stored of reviews) {
      let r = stored;
      try {
        // A step that sent a message, changed phase or moved the line's mark saves before the next one acts on it.
        for (let i = 0; i < 8; i++) {
          let next = talk.marked(await step(r));
          if (next === r) break;
          let archive: Thread[] = [];
          if (next.phase.kind === "landed" && r.phase.kind !== "landed") {
            const kept = await merges.keepsWork(next);
            archive = finished(...kept ? [] : [next.builder], ...reviewersOf(next));
            const builder = registry.threads.thread(next.builder);
            if (!kept && builder?.working === true && isOpenStatus(builder.status)) next = { ...next, phase: { ...next.phase, inTurn: now() } };
          }
          if (!registry.reviews.saveReview(next, archive.map((t) => t.id), r)) {
            const started = gateThread(next.phase);
            if (started !== null && started.thread !== gateThread(r.phase)?.thread) started.runs.discard(started.thread);
            break;
          }
          for (const t of archive) deps.wake(t);
          r = next;
        }
        holds.yolo(r);
        retried.ok(`${r.id} step`);
      } catch (err) {
        retried.failed(`${r.id} step`, `review ${r.id} of ${r.builder}: a step failed and will be retried (${(err as Error).name})`);
      }
    }
  }

  function refuseIfRunning(builder: ThreadId): void {
    const existing = registry.reviews.review(builder);
    if (existing !== null && !ended(existing)) throw new Refusal("conflict", `review ${existing.id} of ${builder} is ${existing.phase.kind}${cancellable(existing) ? `. Cancel it with nexus review --cancel ${builder} to start another` : ""}`);
  }
  function refuseIfReplaces(builder: ThreadId, pr: Pick<PullRequest, "repo" | "number">): void {
    const current = registry.reviews.review(builder);
    if (current === null || !waitsOnPerson(current) || current.merged !== null || (current.pr.repo === pr.repo && current.pr.number === pr.number)) return;
    const open = (registry.prWatches.prWatch(builder)?.links ?? []).some((l) => l.pr.state === "open" && l.pr.repo === current.pr.repo && l.pr.number === current.pr.number);
    if (!open) return;
    const how = current.phase.kind !== "approved" ? "is held for you" : lands === null ? "is approved for an engineer to merge on GitHub" : "is approved and lands once you land it";
    const ways = [...lands !== null && landable(current) ? [`land it first with nexus land ${builder}`] : [], ...cancellable(current) ? [`end it with nexus review --cancel ${builder}`] : [], "start this one with --replace to give it up"];
    const advice = `${ways.slice(0, -1).join(", ")}, or ${ways.at(-1)}`;
    throw new Refusal("conflict", `review ${current.id} of pull request #${current.pr.number} ${how}, and a review of #${pr.number} would take its place as ${builder}'s one review, so #${current.pr.number}'s ${landable(current) ? "approval" : "review"} would be given up. ${advice[0]!.toUpperCase()}${advice.slice(1)}`);
  }
  function refuseIfReviewed(builder: ThreadId, repo: string, number: number): void {
    const other = registry.reviews.reviews().find((r) => r.builder !== builder && r.pr.repo === repo && r.pr.number === number && !settled(r));
    if (other === undefined) return;
    const next = cancellable(other) ? `. Cancel it with nexus review --cancel ${other.builder} to start another`
      : other.phase.kind === "approved" ? `. ${lands === null ? "Merge it on GitHub" : `Land it with nexus land ${other.builder}`}, or start the review again from ${other.builder}`
      : ", and a merge or deploy that has begun is seen through. It ends landed or with the person";
    throw new Refusal("conflict", `pull request #${number} is under review ${other.id} of ${other.builder}, which is ${other.phase.kind}${next}`);
  }

  /** Records a review of `pr`, a PR of the builder's, with its first request; the next pass starts its reviewer threads. */
  async function begin(builder: Thread, { repo, number }: Pick<PullRequest, "repo" | "number">, request: { rounds?: number | undefined; land: Review["land"]; auto: boolean; mergeable?: true; replace?: boolean | undefined }): Promise<Review> {
    refuseIfReviewed(builder.id, repo, number);
    const earlierRounds = registry.reviews.roundsSpentOn(repo, number);
    const rounds = request.rounds ?? maxRounds - earlierRounds;
    if (rounds < 1) throw new Refusal("conflict", `pull request #${number} has had ${earlierRounds} rounds over its reviews, and Nexus gives one ${maxRounds} without the person's word. Run nexus review ${builder.id} --rounds N to grant it N more`);
    const snapshot = await github.poll(repo, number);
    if (snapshot.pr.state !== "open") throw new Refusal("conflict", `pull request #${number} is ${snapshot.pr.state}`);
    if (request.mergeable && snapshot.pr.conflict !== false) throw new Refusal("conflict", `pull request #${number} ${snapshot.pr.conflict === true ? "conflicts with its base, so its review waits for the builder's rebase" : "may conflict with its base, which GitHub has not said yet"}`);
    const seat = builderSeat(registry.threads.agent(builder), deps.harnessModel, definitions);
    const project = registry.projects.project(builder.project)!;
    const kind = reviewerFor(seat, project.secrets, deps.harnessModel, policy, [registry.roles, project.roles], definitions);
    if ("why" in kind) throw new Refusal("conflict", kind.why);
    const models = { builder: seat.model, reviewer: kind.model };
    const rule = await secondRule(project, repo, number);
    const brief = await deps.brief(builder).then((text) => text?.slice(0, 8_000) ?? null, (err: unknown) => {
      log(`${builder.id}: the review of pull request #${number} starts without the builder's brief, which could not be read (${(err as Error).name})`);
      return null;
    });
    const id = `rv-${randomBytes(4).toString("hex")}`;
    const expect = mint(id);
    const second = rule === null ? {} : { second: secondFor(rule, models, project) };
    const pr = { repo, number, url: snapshot.pr.url, title: snapshot.pr.title, branch: snapshot.detail.branch };
    const asked = reviewerRequest({ pr, models, brief }, snapshot.detail, expect, kind.model, ofReleaseRepo({ pr }));
    const at = now();
    const started: Review = {
      id, expect, sent: 0, builder: builder.id, reviewer: newThreadId(), reviewerStarted: false, pr, models,
      reviewerKind: kind.agent === "nexus" ? "harness" : "worker", ...kind.agent === "nexus" || kind.agent === defaultWorkerHarness ? {} : { reviewerHarness: kind.agent },
      maxRounds: rounds, earlierRounds, land: request.land, auto: request.auto, brief, ...second,
      rounds: [{ head: snapshot.detail.head, base: snapshot.detail.base, describedFrom: descriptionDigest(snapshot.detail.body), ...verdictsFor(seatsFor(second)), check: null, answers: null }], merged: null, waiver: null, phase: { kind: "reviewing" }, outbox: null,
      since: at, nudges: 0, startedAt: at, asked,
    };
    const review = kind.agent === "nexus" ? resend(started, "reviewer") : { ...started, sent: 1 };
    refuseIfReviewed(builder.id, repo, number);
    refuseIfRunning(builder.id);
    if (!request.auto && request.replace !== true) refuseIfReplaces(builder.id, { repo, number });
    if (request.auto) {
      if (registry.reviews.prReviewed(repo, number)) throw new Refusal("conflict", `pull request #${number} got a review while this start read GitHub`);
      const current = registry.reviews.review(builder.id);
      if (current !== null && !settled(current)) throw new Refusal("conflict", `review ${current.id} of ${builder.id} is ${current.phase.kind}, so pull request #${number} waits for it`);
    }
    registry.reviews.saveReview(review);
    void poll();
    return review;
  }

  const effortsFor = (builder: Thread) =>
    reviewerEfforts(builderSeat(registry.threads.agent(builder), deps.harnessModel, definitions), deps.harnessModel, policy, [registry.roles, registry.projects.project(builder.project)?.roles], definitions);
  const startReviewer = (builder: Thread, title: string, branch: string, model: string, effort: Effort | undefined, agent: Agent, request: string, id?: ThreadId, resources?: StartRequest["resources"]) =>
    deps.startThread(reviewerStart(builder, registry.threads.pylon(builder.pylonId)!.node, title, branch, model, effort, agent, request, id, resources));

  async function startFirst(r: Review, builder: Thread): Promise<Review> {
    if (registry.threads.thread(r.reviewer) === undefined) {
      const behind = r.auto ? heldBehind(r) : null;
      if (behind !== null) return sameBehind(r.behind, behind) ? r : { ...r, behind };
      if (r.behind !== undefined) {
        const { behind: _, ...freed } = r;
        return { ...freed, since: now(), ...freed.second?.kind === "starting" && { second: { ...freed.second, since: now() } } };
      }
      try {
        const memoryGiB = Math.min(firstReviewerMemoryGiB, registry.projects.project(builder.project)!.resources.memoryGiB);
        await startReviewer(builder, `Review of #${r.pr.number}: ${r.pr.title}`, r.pr.branch, r.models.reviewer, effortsFor(builder).reviewer, r.reviewerKind === "worker" ? resolveWorkerHarness(r.reviewerHarness) : "nexus", r.asked, r.reviewer, { memoryGiB });
      } catch (err) {
        if (err instanceof Refusal && !(err instanceof NoRoom)) return toPerson(r, "thread", `The reviewer thread ${r.reviewer} did not start: ${err.message}.`);
        if (now() - r.since < secondStartMs) throw err;
        return toPerson(r, "thread", `The reviewer thread ${r.reviewer} did not start within ${secondStartMs / 60_000} minutes: ${(err as Error).message}.`);
      }
    }
    const { behind: _, ...started } = r;
    return { ...started, reviewerStarted: true };
  }

  async function startSecond(r: Review, detail: Pick<PrSnapshot["detail"], "head" | "base" | "body">): Promise<Review> {
    const second = r.second as Extract<SecondReviewer, { kind: "starting" }>;
    const round = r.rounds.at(-1)!;
    const expect = mint(r.id);
    const asked = reviewerRequest(r, { ...detail, head: round.head, base: round.base ?? detail.base }, expect, second.model, ofReleaseRepo(r));
    const builder = registry.threads.thread(r.builder)!;
    try {
      const thread = await startReviewer(builder, `Second review of #${r.pr.number}: ${r.pr.title}`, r.pr.branch, second.model, effortsFor(builder).second, claudeReviewHarness, asked);
      return { ...r, second: { kind: "worker", rule: second.rule, thread: thread.id, model: second.model, expect, asked, since: now(), nudges: 0, outbox: null } };
    } catch (err) {
      const why = (err as Error).message;
      const final = err instanceof Refusal && err.code === "probe-too-old";
      if (!final && now() - second.since < secondStartMs) return { ...r, second: { ...second, tried: now(), why } };
      const { secondVerdict: _, ...alone } = round;
      return { ...r, second: { kind: "none", rule: second.rule, why: final ? `its thread cannot start: ${why}` : `its thread did not start within ${secondStartMs / 60_000} minutes: ${why}` }, rounds: [...r.rounds.slice(0, -1), alone] };
    }
  }

  return {
    poll,
    wake,
    deploys,
    async close() {
      closed = true;
      await passes.settled();
    },

    async start(builderId: ThreadId, request: { pr?: number | undefined; rounds?: number | undefined; land: string | null; replace?: boolean | undefined }): Promise<Review> {
      if (request.land !== null) refuseLanding();
      const builder = registry.threads.thread(builderId);
      if (builder === undefined) throw new Refusal("missing", `no thread ${builderId}`);
      if (builder.status !== "active") throw new Refusal("conflict", `thread ${builder.id} is ${builder.status}`);
      if (registry.reviews.isReviewer(builder.id)) throw new Refusal("conflict", `thread ${builder.id} is a reviewer`);
      refuseIfRunning(builder.id);
      const open = (registry.prWatches.prWatch(builder.id)?.links ?? []).filter((l) => l.pr.state === "open" && (request.pr === undefined || l.pr.number === request.pr));
      if (open.length === 0) throw new Refusal("conflict", `thread ${builder.id} has no open pull request${request.pr === undefined ? "" : ` #${request.pr}`} that the PR watch linked`);
      if (open.length > 1) throw new Refusal("conflict", `thread ${builder.id} has ${open.length} open pull requests, so name one: ${open.map((l) => `#${l.pr.number}`).join(", ")}`);
      if (request.replace !== true) refuseIfReplaces(builder.id, open[0]!.pr);
      return await begin(builder, open[0]!.pr, { rounds: request.rounds, land: request.land === null ? null : { requestedBy: request.land }, auto: false, replace: request.replace });
    },

    async auto(t: Thread, pr: Pick<PullRequest, "repo" | "number">): Promise<void> {
      const setting = registry.projects.project(t.project)?.autoReview;
      if (setting == null || policy.shared || servesReview(threadRole(registry, t))) return;
      if (registry.reviews.prReviewed(pr.repo, pr.number)) return;
      const current = registry.reviews.review(t.id);
      if (current !== null && !settled(current)) {
        log(`${t.id}: the review of pull request #${pr.number} starts once review ${current.id} of #${current.pr.number} ends, which is ${current.phase.kind}`);
        return;
      }
      try {
        await begin(t, pr, { land: projectLands(setting) ? { requestedBy: setting.enabledBy, fromProject: true } : null, auto: true });
      } catch (err) {
        if (!(err instanceof Refusal)) throw err;
        log(`${t.id}: no review started on its own for pull request #${pr.number}: ${err.message}`);
      }
    },

    land: holds.land,
    answerHolds: holds.answerHolds,

    cancel(builderId: ThreadId, by: string): Review {
      const r = registry.reviews.review(builderId);
      if (r === null) throw new Refusal("conflict", `thread ${builderId} has no review`);
      if (ended(r) && r.phase.kind !== "needs-person") throw new Refusal("conflict", `review ${r.id} of ${builderId} already ended ${r.phase.kind}, so there is nothing to cancel`);
      if (!cancellable(r)) throw new Refusal("conflict", `review ${r.id} of ${builderId} is ${r.phase.kind}, and a merge or deploy that has begun is seen through, so it cannot be cancelled. It ends landed or with the person`);
      const next = talk.marked(end(r, { kind: "cancelled", who: "person", by }));
      const archive = finished(...reviewersOf(r));
      registry.reviews.saveReview(next, archive.map((t) => t.id));
      holds.ask(r.builder, null);
      for (const t of archive) deps.wake(t);
      return next;
    },
  };
}
export type ReviewLoop = ReturnType<typeof reviewLoop>;
