/**
 * Starting reviews: owed reviews, start refusals, creating a review record, starting first and second reviewer
 * threads, and the loop's public `start` and `auto` methods.
 */
import { randomBytes } from "node:crypto";
import type { Project } from "../contract/projects.ts";
import type { Hold } from "../contract/reserved.ts";
import type { Behind, HoldCause, Review, SecondReviewer } from "../contract/reviews.ts";
import { maxRounds } from "../contract/reviews-parse.ts";
import type { PullRequest, Thread } from "../contract/threads.ts";
import { newThreadId, type ThreadId } from "../foundation/ids.ts";
import type { Agent, Effort } from "../protocol/roles.ts";
import { mint } from "./agent-protocol.ts";
import type { GitHub, PrSnapshot } from "./github.ts";
import type { InstallPolicy } from "./install-policy.ts";
import type { Log, LogOnce } from "./log-once.ts";
import type { Owed } from "./owed-review.ts";
import { prWatchMs } from "./pr-watch-model.ts";
import { landsOnItsOwn } from "./project.ts";
import { reviewerRequest } from "./prompts.ts";
import { isOpenStatus } from "./reconcile.ts";
import { NoRoom, Refusal } from "./refusal.ts";
import type { Registry } from "./registry.ts";
import {
  cancellable, descriptionDigest, ended, landable, sameBehind, seatsFor, settled, verdictsFor, waitsOnPerson,
} from "./review-model.ts";
import {
  builderSeat, claudeReviewHarness, reviewerEfforts, reviewerFor, reviewerStart,
} from "./review-seats.ts";
import { resend, throttle } from "./review-talk.ts";
import type { Start, StartRequest } from "./start-request.ts";
import { owedOf, servesReview, threadRole } from "./work-model.ts";
import { defaultWorkerHarness, resolveWorkerHarness } from "./worker-driver.ts";

/** How long a second reviewer's start is tried, once a minute, before the review goes on without it. */
const secondStartMs = 30 * 60_000;
/**
 * The harness reviewer reads the change and runs little, so its guest needed 0.33 GiB at 1% CPU, while the host held
 * 3.5 GiB for its project's pylon, since a guest never gives back memory it touched. A Claude Code reviewer needed
 * 0.54 GiB. A 2 GiB pylon has about 1.8 GiB available when idle, which leaves room, since a guest out of memory stalls
 * rather than having a process killed. A project sized under it keeps its own memory.
 */
const firstReviewerMemoryGiB = 2;

export interface ReviewStartsDeps {
  registry: Pick<Registry, "reviews" | "planning" | "prWatches" | "projects" | "threads" | "roles" | "harnesses" | "policy">;
  github: Pick<GitHub, "poll">;
  readBrief(t: Thread): Promise<string | null>;
  startThread(start: Start): Promise<Thread>;
  harnessModel: string;
  lands: { mayLand(caller: string): boolean } | null;
  policy: InstallPolicy;
  ofReleaseRepo(r: { pr: Pick<Review["pr"], "repo"> }): boolean;
  refuseLanding(): void;
  heldBehind(r: Review): Behind | null;
  secondRule(project: Project, repo: string, number: number): Promise<string | null>;
  secondFor(rule: string, models: Review["models"], project: Project): SecondReviewer;
  toPerson(r: Review, cause: HoldCause, ...items: (Hold | string)[]): Review;
  /** Drops the builder's open question about its review's holds. */
  dropHolds(builder: ThreadId): void;
  poll(): Promise<void>;
  retried: LogOnce;
  log: Log;
  now: () => number;
}

export function reviewStarts({
  registry, github, readBrief, startThread, harnessModel, lands, policy, ofReleaseRepo, refuseLanding, heldBehind,
  secondRule, secondFor, toPerson, dropHolds, poll, retried, log, now,
}: ReviewStartsDeps) {
  const definitions = registry.harnesses;
  /** When the loop last tried each owed review's start, by PR, so one that waits reads GitHub as often as the PR watch. */
  const owedTries = throttle(prWatchMs, now);
  /** Whether a project's setting lands what its reviews approve, which no setting does on a shared install. */
  const projectLands = (setting: Project["autoReview"]) => lands !== null && landsOnItsOwn(setting);
  /** The most rounds a PR's reviews spend before one that starts on its own needs the person's word. */
  const autoLimit = (project: Project) => Math.min(project.reviewRounds ?? maxRounds, maxRounds);

  /**
   * Starts each builder's owed review that is due (owed-review.ts), as its project's setting asks, or else asks GitHub
   * whether one that waits only on a clean merge now has it, since the PR watch may no longer read it. A start refused
   * for a conflict GitHub reports, or has not judged yet, is tried again a PR watch interval later, by when the watch
   * has told the builder of the conflict.
   */
  async function startOwed() {
    if (!policy.startsReviews) return;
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
        owed = t === undefined ? [] : owedOf({ ...registry, policy }, t);
      } catch (err) {
        retried.failed(`${id} owed`, `${id}: its owed reviews were not read and will be tried again (${(err as Error).name})`);
        continue;
      }
      // The due one first, then each other one no running review holds back, since one the watch no longer reads may
      // have closed, and another behind it merge cleanly. The first that starts is the builder's one review.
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

  function refuseIfRunning(builder: ThreadId): void {
    const existing = registry.reviews.review(builder);
    if (existing !== null && !ended(existing)) throw new Refusal("conflict", `review ${existing.id} of ${builder} is ${existing.phase.kind}${cancellable(existing) ? `. Cancel it with nexus review --cancel ${builder} to start another` : ""}`);
  }
  /**
   * A builder has one review, so a review of another of its pull requests takes the place of the one it has. One that
   * waits on the person for a pull request still open would be lost with what it approved, since nothing lands a
   * review that is no longer its builder's, so the person says so first.
   */
  function refuseIfReplaces(builder: ThreadId, pr: Pick<PullRequest, "repo" | "number">): void {
    const current = registry.reviews.review(builder);
    if (current === null || !waitsOnPerson(current) || current.merged !== null || (current.pr.repo === pr.repo && current.pr.number === pr.number)) return;
    const open = (registry.prWatches.prWatch(builder)?.links ?? []).some((l) => l.pr.state === "open" && l.pr.repo === current.pr.repo && l.pr.number === current.pr.number);
    if (!open) return;
    const how = current.phase.kind !== "approved" ? "is held for you" : lands === null ? "is approved for an engineer to merge on GitHub" : "is approved and lands once you land it";
    // Only what the review takes is offered: a Land where it would land, a cancel where it can be cancelled.
    const ways = [...lands !== null && landable(current) ? [`land it first with nexus land ${builder}`] : [], ...cancellable(current) ? [`end it with nexus review --cancel ${builder}`] : [], "start this one with --replace to give it up"];
    const advice = `${ways.slice(0, -1).join(", ")}, or ${ways.at(-1)}`;
    throw new Refusal("conflict", `review ${current.id} of pull request #${current.pr.number} ${how}, and a review of #${pr.number} would take its place as ${builder}'s one review, so #${current.pr.number}'s ${landable(current) ? "approval" : "review"} would be given up. ${advice[0]!.toUpperCase()}${advice.slice(1)}`);
  }
  /**
   * One review of a PR at a time, so the rounds its reviews spend stay within the one budget each later review reads.
   * Another builder's review that ended may still take a new head back to its rounds, unless it settled.
   */
  function refuseIfReviewed(builder: ThreadId, repo: string, number: number): void {
    const other = registry.reviews.reviews().find((r) => r.builder !== builder && r.pr.repo === repo && r.pr.number === number && !settled(r));
    if (other === undefined) return;
    const next = cancellable(other) ? `. Cancel it with nexus review --cancel ${other.builder} to start another`
      : other.phase.kind === "approved" ? `. ${lands === null ? "Merge it on GitHub" : `Land it with nexus land ${other.builder}`}, or start the review again from ${other.builder}`
      : ", and a merge or deploy that has begun is seen through. It ends landed or with the person";
    throw new Refusal("conflict", `pull request #${number} is under review ${other.id} of ${other.builder}, which is ${other.phase.kind}${next}`);
  }

  /**
   * Records a review of `pr`, a PR of the builder's, with its first request. The loop's next pass starts its reviewer
   * threads, whose starts read the remote and may take longer than the person's request waits.
   */
  async function begin(builder: Thread, { repo, number }: Pick<PullRequest, "repo" | "number">, request: { rounds?: number | undefined; land: Review["land"]; auto: boolean; mergeable?: true; replace?: boolean | undefined }): Promise<Review> {
    refuseIfReviewed(builder.id, repo, number);
    // A later review of a PR spends what the earlier ones left, unless the person grants rounds. An automatic start
    // spends no more than the project's limit.
    const earlierRounds = registry.reviews.roundsSpentOn(repo, number);
    const limit = request.auto ? autoLimit(registry.projects.project(builder.project)!) : maxRounds;
    const rounds = request.rounds ?? limit - earlierRounds;
    if (rounds < 1) throw new Refusal("conflict", `pull request #${number} has had ${earlierRounds} rounds over its reviews, and Nexus gives one ${limit} without the person's word. Run nexus review ${builder.id} --rounds N to grant it N more`);
    const snapshot = await github.poll(repo, number);
    if (snapshot.pr.state !== "open") throw new Refusal("conflict", `pull request #${number} is ${snapshot.pr.state}`);
    if (request.mergeable && snapshot.pr.conflict !== false) throw new Refusal("conflict", `pull request #${number} ${snapshot.pr.conflict === true ? "conflicts with its base, so its review waits for the builder's rebase" : "may conflict with its base, which GitHub has not said yet"}`);
    const seat = builderSeat(registry.threads.agent(builder), harnessModel, definitions);
    const project = registry.projects.project(builder.project)!;
    const kind = reviewerFor(seat, project.secrets, harnessModel, policy, [registry.roles, project.roles], definitions);
    if ("why" in kind) throw new Refusal("conflict", kind.why);
    const models = { builder: seat.model, reviewer: kind.model };
    // A later round whose head the rule names gets a second reviewer then, which stays for every round after it.
    const rule = await secondRule(project, repo, number);
    const brief = await readBrief(builder).then((text) => text?.slice(0, 8_000) ?? null, (err: unknown) => {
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
    // A worker reviewer's first request is its first prompt, which still takes the first message's number.
    const review = kind.agent === "nexus" ? resend(started, "reviewer") : { ...started, sent: 1 };
    // Again, since another start of the PR may have recorded its review while this one read GitHub. An automatic start
    // also gives way to any review of the PR since, and to the builder's review that has not settled, which it would replace.
    refuseIfReviewed(builder.id, repo, number);
    refuseIfRunning(builder.id);
    // And again for the person's start, since another start may have left a review waiting on them while this one read GitHub.
    if (!request.auto && request.replace !== true) refuseIfReplaces(builder.id, { repo, number });
    // And the builder, which an archive or a delete may have closed meanwhile, as may its project's setting an automatic start.
    const status = registry.threads.thread(builder.id)?.status;
    if (!isOpenStatus(status)) throw new Refusal("conflict", `thread ${builder.id} is ${status ?? "gone"}`);
    if (request.auto) {
      const latest = registry.projects.project(builder.project);
      if (latest?.autoReview == null || latest.removed !== undefined) throw new Refusal("conflict", `project ${builder.project} no longer starts reviews on its own`);
      if (autoLimit(latest) !== limit) throw new Refusal("conflict", `project ${builder.project}'s round limit changed while this start read GitHub`);
      if (registry.reviews.prReviewed(repo, number)) throw new Refusal("conflict", `pull request #${number} got a review while this start read GitHub`);
      const current = registry.reviews.review(builder.id);
      if (current !== null && !settled(current)) throw new Refusal("conflict", `review ${current.id} of ${builder.id} is ${current.phase.kind}, so pull request #${number} waits for it`);
    }
    registry.reviews.saveReview(review);
    // The new review has asked nothing yet, so a question about holds is the one it replaced, which nothing lands now.
    dropHolds(builder.id);
    void poll();
    return review;
  }

  const effortsFor = (builder: Thread) =>
    reviewerEfforts(builderSeat(registry.threads.agent(builder), harnessModel, definitions), harnessModel, policy, [registry.roles, registry.projects.project(builder.project)?.roles], definitions);
  const startReviewer = (builder: Thread, title: string, branch: string, model: string, effort: Effort | undefined, agent: Agent, request: string, id?: ThreadId, resources?: StartRequest["resources"]) =>
    startThread(reviewerStart(builder, registry.threads.pylon(builder.pylonId)!.node, title, branch, model, effort, agent, request, id, resources));

  /**
   * The first reviewer's thread, under the ID its review was recorded with, unless a start that went through before a
   * crash made it. A refused start, such as of a branch the remote no longer has, holds the review for the person, and
   * one that fails otherwise, as while the harness is down, is tried each pass until `secondStartMs` after its request,
   * `since`. On a shared install a start no node has room for is made, and the planner holds its boot in line, so the
   * 30 minutes never run while it waits there. A review that started on its own waits on an install without people
   * while another review's gate pylon waits for room, and its request dates from when that ends. One the person started
   * never waits.
   */
  async function startFirst(r: Review, builder: Thread): Promise<Review> {
    if (registry.threads.thread(r.reviewer) === undefined) {
      const behind = r.auto ? heldBehind(r) : null;
      if (behind !== null) return sameBehind(r.behind, behind) ? r : { ...r, behind };
      // The second reviewer's 30 minutes, which start with the review, count from the end of the hold too.
      if (r.behind !== undefined) {
        const { behind: _, ...freed } = r;
        return { ...freed, since: now(), ...freed.second?.kind === "starting" && { second: { ...freed.second, since: now() } } };
      }
      try {
        const memoryGiB = Math.min(firstReviewerMemoryGiB, registry.projects.project(builder.project)!.resources.memoryGiB);
        await startReviewer(builder, `Review of #${r.pr.number}: ${r.pr.title}`, r.pr.branch, r.models.reviewer, effortsFor(builder).reviewer, r.reviewerKind === "worker" ? resolveWorkerHarness(r.reviewerHarness) : "nexus", r.asked, r.reviewer, { memoryGiB });
      } catch (err) {
        // A start refused for room waits for it, as one that failed otherwise does.
        if (err instanceof Refusal && !(err instanceof NoRoom)) return toPerson(r, "thread", `The reviewer thread ${r.reviewer} did not start: ${err.message}.`);
        if (now() - r.since < secondStartMs) throw err;
        return toPerson(r, "thread", `The reviewer thread ${r.reviewer} did not start within ${secondStartMs / 60_000} minutes: ${(err as Error).message}.`);
      }
    }
    const { behind: _, ...started } = r;
    return { ...started, reviewerStarted: true };
  }

  /**
   * The starting second reviewer's thread, with the first request at the round's head. A start refused, as when no
   * node has room, or that failed otherwise, is tried again a minute later, and one that has not started within `secondStartMs` gives up, so
   * the round goes on with the first reviewer alone and the landing holds for the person.
   */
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
      // A start fails before it records the thread, so trying again later starts none twice.
      const why = (err as Error).message;
      // One that no wait can change, as a probe too old for its first prompt, goes to the person at once.
      const final = err instanceof Refusal && err.code === "probe-too-old";
      if (!final && now() - second.since < secondStartMs) return { ...r, second: { ...second, tried: now(), why } };
      const { secondVerdict: _, ...alone } = round;
      return { ...r, second: { kind: "none", rule: second.rule, why: final ? `its thread cannot start: ${why}` : `its thread did not start within ${secondStartMs / 60_000} minutes: ${why}` }, rounds: [...r.rounds.slice(0, -1), alone] };
    }
  }

  async function start(builderId: ThreadId, request: { pr?: number | undefined; rounds?: number | undefined; land: string | null; replace?: boolean | undefined }): Promise<Review> {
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
  }

  /**
   * Starts a review of a PR the PR watch has just linked, when the builder's project asks for it, and lands it when
   * the project says so. It never starts for a thread the loop started, nor twice for one PR, so a review that ended
   * stays ended until the person starts one. Behind the builder's review that has not settled, the PR waits as an
   * owed review, which a pass starts once that review settles. A refusal is logged, and one that lasts, such as no
   * reviewer on another model, is the thread's attention, as owed-review.ts says.
   */
  async function auto(t: Thread, pr: Pick<PullRequest, "repo" | "number">): Promise<void> {
    const setting = registry.projects.project(t.project)?.autoReview;
    if (setting == null || !policy.startsReviews || servesReview(threadRole(registry, t))) return;
    // Another thread on the same branch links the same PR, which has had its review, even one its builder's next replaced.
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
  }

  return { startOwed, startFirst, startSecond, start, auto };
}
