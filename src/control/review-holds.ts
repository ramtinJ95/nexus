/**
 * Holds questions and Land presses for reviews: recording head holds, asking the person about waivable holds,
 * answering holds questions (manually or via project yolo), and saving Land presses atomically.
 */
import { createHash } from "node:crypto";
import type { Hold } from "../contract/reserved.ts";
import { holdOptions, landOption, type HeldQuestion, type HoldsQuestion, type Phase, type Review, type Unanswered, type Waiver } from "../contract/reviews.ts";
import type { PullRequest } from "../contract/threads.ts";
import type { ProjectId, TailnetNodeId, ThreadId } from "../foundation/ids.ts";
import { compare } from "../util/compare.ts";
import type { ChangedFile, GitHub, PrSnapshot } from "./github.ts";
import { caseOf, waivable, waivedName } from "./holds.ts";
import type { Log } from "./log-once.ts";
import { carryWaiver, headHolds, holdsAt, landPress, unwaived } from "./policy.ts";
import { askingHolds, isOpen } from "./questions.ts";
import { Refusal } from "./refusal.ts";
import type { Registry } from "./registry.ts";
import { cannotLand, changeOf, ended, landable, landingVerb } from "./review-model.ts";
import { withRound } from "./review-talk.ts";

/** Every question about a review's holds has an ID that starts so, and a builder has at most one open. */
export const holdsPrefix = "holds-";
const listed = (names: readonly string[]) => names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** The PR's change at commit `head`, as GitHub shows it against `base`. */
export const changeAt = async (github: Pick<GitHub, "change">, r: Review, base: string, head: string) =>
  changeOf(base, await github.change(r.pr.repo, base, head));

/**
 * The question that asks the person to waive `holds` at the review's latest head, with `why` an earlier waiver did not
 * carry to it. Its ID is made from the head, the base and the holds in any order, so the same holds ask nothing new,
 * and holds that change ask again.
 */
export function holdsQuestion(r: Review, holds: readonly Hold[], why: Hold | null, deploys: boolean, askedAt: number): Unanswered<HoldsQuestion> {
  const { head, base } = r.rounds.at(-1)!;
  const at = head.slice(0, 12);
  const asked: HeldQuestion = { review: r.id, head, base: base ?? null, holds };
  const sorted = [...holds].sort((a, b) => compare(a.code, b.code) || compare(a.text, b.text));
  const id = `${holdsPrefix}${r.id}-${createHash("sha256").update(JSON.stringify([head, base ?? null, sorted])).digest("hex").slice(0, 16)}`;
  const text = `Land pull request #${r.pr.number}, "${r.pr.title}", at ${at}, waiving ${listed([...new Set(holds.map((h) => waivedName(h.code)))])}?
${holds.map((h) => `- ${h.text}`).join("\n")}
${why === null ? "" : `${why.text}\n`}Land waives these at ${at}, and at a rebase of it that leaves the change as it is. Nexus still lands it only once the reviewer approves it and its checks pass${deploys ? ", then deploys it" : ""}. Leave it, and nothing is waived.`;
  return { kind: "holds", id, thread: r.builder, text, options: holdOptions, reserved: holds.map((h) => caseOf(h.code)).find((c) => c !== null) ?? null, answerer: "deployer", askedAt, holds: asked };
}

export interface ReviewHoldsDeps {
  threads: Pick<Registry["threads"], "thread">;
  questions: Pick<Registry["questions"], "question" | "questions" | "replaceQuestions" | "answerQuestion" | "threadsAsking">;
  reviews: Pick<Registry["reviews"], "review" | "isCurrentReview" | "saveReview">;
  projects: Pick<Registry["projects"], "project">;
  github: Pick<GitHub, "files" | "change">;
  lands: { mayLand(caller: string): boolean } | null;
  refuseLanding(): void;
  deploys(r: Review): boolean;
  ofReleaseRepo(r: { pr: Pick<Review["pr"], "repo"> }): boolean;
  readPr(r: Review): Promise<PrSnapshot>;
  invalidatePr(r: Review): void;
  watchedPr(r: Review): Pick<PullRequest, "state"> | undefined;
  checking(): Phase;
  poll(): Promise<void>;
  log: Log;
  now: () => number;
}

export function reviewHolds({
  threads, questions, reviews, projects, github, lands, refuseLanding, deploys, ofReleaseRepo, readPr, invalidatePr, watchedPr, checking, poll, log, now,
}: ReviewHoldsDeps) {
  /** Each review's latest head's change against its base, read once to ask about its holds before the loop records them. */
  const early = new Map<string, { at: string; files: readonly ChangedFile[] | null }>();
  /** The holds question each builder was last left with, so a pass that changes nothing writes nothing. */
  const asked = new Map<ThreadId, string | null>();
  const ask = (builder: ThreadId, question: Unanswered<HoldsQuestion> | null) => {
    if (asked.get(builder) === (question?.id ?? null)) return;
    questions.replaceQuestions(builder, holdsPrefix, question);
    asked.set(builder, question?.id ?? null);
  };

  /**
   * `r` with the holds its latest round's head decides against the PR's base recorded, or null when the PR is at
   * another head, which gets a round of its own. A retargeted PR's files change at the same head, so they are read
   * again. They are read before the head and base are confirmed, so files of a push or a retarget meanwhile are not
   * recorded as this head's.
   */
  async function recordHolds(r: Review): Promise<Review | null> {
    const round = r.rounds.at(-1)!;
    const { base } = (await readPr(r)).detail;
    if (round.heldAt?.base === base) return r;
    const files = await github.files(r.pr.repo, r.pr.number);
    invalidatePr(r);
    const { detail } = await readPr(r);
    if (detail.head !== round.head || detail.base !== base) return null;
    return withRound(r, { heldAt: { base, holds: headHolds({ review: r, files, deploys: ofReleaseRepo(r) }) } });
  }

  /**
   * Asks the person about the holds a Land press at the review's latest head would waive, as soon as they are known:
   * those the head's change decides from the round's start, and the reviewer's once it answers. A review that cannot
   * land, or whose holds the person's waiver covers, asks nothing. Answers `r` with the change its waiver is for read,
   * or with the waiver carried to a rebase of that change, so the person is not asked again for it.
   */
  async function askHolds(r: Review): Promise<Review> {
    const round = r.rounds.at(-1)!;
    // A Land given early lands the change the person saw: a round carried from its head on its base keeps it, and any
    // other round at another head or base drops it.
    if (r.land?.head !== undefined && (r.land.head !== round.head || r.land.base !== (round.base ?? null))) {
      const same = round.carried?.from === r.land.head && r.land.base === (round.base ?? null);
      return { ...r, land: same ? { ...r.land, head: round.head } : null };
    }
    // A save since `r` was read, such as the person's cancel while GitHub answered, decides the question instead.
    const askFor = (question: Unanswered<HoldsQuestion> | null) => {
      if (reviews.isCurrentReview(r)) ask(r.builder, question);
    };
    const askable = lands !== null && r.merged === null && (ended(r) ? landable(r) : landingVerb(r) === null);
    if (!askable) {
      early.delete(r.id);
      askFor(null);
      return r;
    }
    let files: readonly ChangedFile[] | null = null;
    if (round.heldAt === undefined && round.base !== undefined) {
      const at = `${round.head}:${round.base}`;
      if (early.get(r.id)?.at !== at) early.set(r.id, { at, files: await github.change(r.pr.repo, round.base, round.head) });
      files = early.get(r.id)!.files;
    }
    const press = landPress(r, files === null ? null : headHolds({ review: r, files, deploys: ofReleaseRepo(r) }));
    const holds = press.kind === "lands" ? press.waives : [];
    const base = async () => round.base ?? (await readPr(r)).detail.base;
    // As the landing does, the change a waiver is for is read once the person gave it, so a rebase can be compared with it.
    if (r.waiver !== null && r.waiver.change === null && r.waiver.head === round.head) return { ...r, waiver: { ...r.waiver, change: await changeAt(github, r, await base(), round.head) } };
    if (holds.length === 0 || unwaived(r, holds).length === 0) {
      askFor(null);
      return r;
    }
    let question = holdsQuestion(r, holds, null, deploys(r), now());
    if (questions.question(question.id) === null && r.waiver !== null && r.waiver.head !== round.head) {
      const { review, why } = carryWaiver(r, await changeAt(github, r, await base(), round.head), holds);
      if (review !== r) return review;
      question = holdsQuestion(r, holds, why, deploys(r), now());
    }
    askFor(question);
    return r;
  }

  /**
   * `r`'s holds question answered Land by whoever turned on the project's yolo setting, as their own press would, when
   * the setting is on and they may land. Its waiver names the project, and the landing still meets every hold the
   * policy lets no one waive. A refusal leaves the question to the person. It runs once the pass saved its steps, so
   * its save never races theirs.
   */
  function yolo(r: Review): void {
    const project = threads.thread(r.builder)?.project;
    const setting = project === undefined ? undefined : projects.project(project)?.autoReview;
    // Only a review asked to land is landed: one the person started without --land stops at approval, as they asked.
    if (r.land === null || setting?.mode !== "yolo" || lands === null || !lands.mayLand(setting.enabledBy) || !reviews.isCurrentReview(r)) return;
    const question = askingHolds(questions.questions(r.builder), r.id, r.rounds.at(-1));
    if (question === undefined) return;
    try {
      landHolds(question, setting.enabledBy as TailnetNodeId, project);
    } catch (err) {
      if (!(err instanceof Refusal)) throw err;
      log(`review ${r.id} of ${r.builder}: project ${project}'s yolo setting did not land it (${err.message})`);
    }
  }

  /** What a Land press on `r` does, refused when no press lands it. */
  const pressOn = (r: Review) => {
    const press = landPress(r);
    if (press.kind === "stuck") throw new Refusal("conflict", `review ${r.id} of ${r.builder} is held by what meets every landing of ${r.rounds.at(-1)!.head} again, so no Land press lands it: ${press.holds.map((h) => h.text).join(" ")}`);
    return press;
  };

  const waiverOf = (r: Review, by: string, texts: readonly string[], codes: Waiver["codes"]): Waiver => ({ head: r.rounds.at(-1)!.head, holds: [...texts], codes, by, at: now(), change: null });

  const pressWith = (r: Review, requestedBy: string, waiver: Waiver | null): Review => {
    const press = pressOn(r);
    return { ...r, land: { requestedBy }, waiver, phase: press.quotes ? { kind: "quoting", asked: null } : checking(), outbox: null, nudges: 0 };
  };

  /** A Land press on `r`, which `landableAt` took, past the holds the person `waive`s, each one the review has now and the policy lets them waive. */
  const pressed = (r: Review, requestedBy: string, waive: readonly string[] | undefined): Review => {
    if (waive?.length === 0) throw new Refusal("invalid", "a waiver names at least one hold");
    // The person names each hold by the text they saw, which must be one of the review's holds now.
    const waived = (text: string) => {
      const hold = holdsAt(r).find((h) => h.text === text);
      if (hold === undefined) throw new Refusal("conflict", `review ${r.id} is not held by "${text}", so there is nothing to waive. Look at it again`);
      if (!waivable(hold.code)) throw new Refusal("conflict", `"${text}" cannot be waived: only the holds the merge policy reserves for the person`);
      return hold.code;
    };
    return pressWith(r, requestedBy, waive === undefined ? null : waiverOf(r, requestedBy, waive, waive.map(waived)));
  };

  /** The holds question of `r` that is open at its latest head and names exactly the holds `texts` name. */
  const openQuestion = (r: Review, texts: readonly string[]): HoldsQuestion | undefined => {
    const q = askingHolds(questions.questions(r.builder), r.id, r.rounds.at(-1));
    return q !== undefined && JSON.stringify(q.holds.holds.map((h) => h.text).sort()) === JSON.stringify([...texts].sort()) ? q : undefined;
  };

  /**
   * Saves `next`, the Land press by `by` on `r`, and answers Land to `question`, the holds question it waives, in the
   * same transaction. A save of the review since `r` was read refuses it as `moved`.
   */
  function savePress(r: Review, next: Review, by: string, question: HoldsQuestion | undefined, moved: Refusal): HoldsQuestion | undefined {
    const save = () => {
      if (!reviews.saveReview(next, [], r)) throw moved;
    };
    let answered: HoldsQuestion | undefined;
    if (question === undefined) save();
    else answered = questions.answerQuestion(question, { option: landOption, by: by as TailnetNodeId, at: now() }, save);
    void poll();
    return answered;
  }

  function landableAt(builderId: ThreadId): Review {
    const r = reviews.review(builderId);
    if (r === null) throw new Refusal("conflict", `thread ${builderId} has no review. Start one with \`nexus review ${builderId} --land\``);
    const refusal = cannotLand(r, threads.thread(builderId)!, watchedPr(r));
    if (refusal !== null) throw new Refusal("conflict", refusal);
    return r;
  }

  /**
   * The Land answer to a question about a review's holds, by `by`: on a review the land route takes, the press itself,
   * and on one still under review at the question's head, the waiver and the landing request alone. `yolo` is the
   * project whose setting answered it in the person's place.
   */
  function landHolds(question: HoldsQuestion, by: TailnetNodeId, yolo?: ProjectId): HoldsQuestion {
    refuseLanding();
    const { holds } = question;
    const r = reviews.review(question.thread);
    const moved = new Refusal("conflict", `the review of ${question.thread} moved on since question ${question.id} asked about its holds at ${holds.head}, so nothing was waived. Look at it again`);
    if (r === null || askingHolds([question], r.id, r.rounds.at(-1)) === undefined) throw moved;
    // The loop asked about these holds at this head and base, which may come from the change before the round
    // recorded them, so the waiver is the question's, and the landing reads the head's holds again before it merges.
    const waiver = { ...waiverOf(r, by, holds.holds.map((h) => h.text), holds.holds.map((h) => h.code)), ...yolo !== undefined && { yolo } };
    let next: Review;
    // A landing the project asked for stays the project's when its setting answers, so switching the setting off holds it again.
    if (landable(r)) next = { ...pressWith(landableAt(question.thread), by, waiver), ...yolo !== undefined && r.land?.fromProject && { land: r.land } };
    else {
      const builder = threads.thread(r.builder)!;
      if (builder.status !== "active") throw new Refusal("conflict", `thread ${r.builder} is ${builder.status}`);
      if (ended(r) || landingVerb(r) !== null) throw new Refusal("conflict", cannotLand(r, builder, watchedPr(r))!);
      pressOn(r);
      next = { ...r, land: r.land ?? { requestedBy: by, head: holds.head, base: holds.base }, waiver };
    }
    return savePress(r, next, by, question, moved)!;
  }

  /**
   * Lands an approved review, or tries again one the policy held, such as after the PR's description changed or the
   * person granted the merge token. A check that passed at the head is kept, and one that did not runs again first.
   * A PR that already merged is held by the policy, so a land never deploys twice. `head`, when given, is the commit
   * the person confirmed, so a review that moved on meanwhile is not landed in its place. The holds the person
   * `waive`s, each one the review has now and the policy lets them waive, no longer hold the landing at that head, and
   * the event log records the waiver. A press the policy's rule says no landing takes is refused, and one that needs
   * the reviewer's quote of what could not be checked live asks the reviewer for it first, at the same head.
   */
  function land(builderId: ThreadId, requestedBy: string, head?: string, waive?: readonly string[]): Review {
    refuseLanding();
    const r = landableAt(builderId);
    if (head !== undefined && r.rounds.at(-1)!.head !== head) throw new Refusal("conflict", `review ${r.id} of ${builderId} is at ${r.rounds.at(-1)!.head}, not ${head}, so it was not landed. Look at it again before landing it`);
    const next = pressed(r, requestedBy, waive);
    // A press that waives the holds the review's question names answers it, as its Land does.
    savePress(r, next, requestedBy, waive === undefined ? undefined : openQuestion(r, waive),
      new Refusal("conflict", `review ${r.id} of ${builderId} moved on while it was landed. Look at it again`));
    return next;
  }

  /**
   * Records the person's answer to a question about a review's holds. Land is a Land press waiving the holds the
   * question names, so the review lands once the reviewer approves and its checks pass. Leave it waives nothing.
   */
  function answerHolds(question: HoldsQuestion, option: string, by: TailnetNodeId): HoldsQuestion {
    if (!isOpen(question) || option !== landOption) return questions.answerQuestion(question, { option, by, at: now() });
    return landHolds(question, by);
  }

  /** Drops any open holds questions for builders whose reviews no pass steps anymore. */
  function dropUnstepped(stepped: ReadonlySet<ThreadId>): void {
    for (const builder of questions.threadsAsking(holdsPrefix)) {
      if (stepped.has(builder)) continue;
      questions.replaceQuestions(builder, holdsPrefix, null);
      asked.set(builder, null);
    }
  }

  return { ask, recordHolds, askHolds, yolo, landableAt, pressWith, savePress, landHolds, land, answerHolds, dropUnstepped };
}
