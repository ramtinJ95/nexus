/**
 * Pipeline items: a roadmap's worth of work lined up ahead, each item a brief that becomes a queued thread once every
 * item it waits on is one, in a project the pipeline runs for. The queue then starts it once those items' threads have
 * merged their pull requests, and the review loop reviews, lands and archives it as it does any builder.
 *
 * An item keeps only what the person gave it. Its thread is the one its request ID `pipeline:<item>` made, stored in
 * the same transaction as the queued record, so a pass after a crash finds the thread and never queues a second. Its
 * phase is derived on every read from the records that thread has: the queued record, the thread, its pull request
 * links, its review, its attention and what of it waits on the person.
 */
import { operator, solo, type People, type Starter } from "./people.ts";
import { defaultClaudeModel, type ClaudeModelPolicy } from "../protocol/models.ts";
import { singleFlight } from "../single-flight.ts";
import { newItemId, requestIds, type ItemId, type Person, type ProjectId, type ThreadId } from "../ids.ts";
import { Refusal } from "./refusal.ts";
import { queuedView, refusedRetryMs, waitOf, type ThreadQueue } from "./queue.ts";
import { settled, trackStep, type Review } from "./review-model.ts";
import { checkBeside, heldNote, liveNote, phaseNote } from "./wording.ts";
import type { Registry } from "./registry.ts";
import type { Thread } from "./thread-store.ts";
import { attentionLabels } from "./plain-wording.ts";
import { owedOf, personNeeds, prLocationOf, type PersonNeed } from "./work-model.ts";
import { checkStart, prefixFor, startKey } from "./threads.ts";
import type { StartRequest } from "./start-request.ts";
import type { HarnessId } from "../protocol/harnesses.ts";
import type { SetupStore } from "./setups.ts";
import type { ItemRecord } from "./pipeline-store.ts";
import { brokenRule, itemRules, briefOfRequest } from "../contract/threads-parse.ts";
import { isOpenStatus } from "./reconcile.ts";

type PipelineRegistry = Pick<Registry, "threads" | "images" | "reviews" | "pipeline" | "nodeMetrics" | "nodes" | "now" | "nudges" | "planning" | "prWatches" | "projects" | "queue" | "placement" | "roles">;

/** `held` waits on the person, for an approval, a blocked queue, a review that ended for them or a thread that needs them. */
export interface ItemPhase { kind: "planned" | "queued" | "building" | "reviewing" | "landing" | "landed" | "held" | "archived" | "cancelled"; why: string }

/** The steps every piece of work takes, in order. Held is not a step: work is held for the person at one of them. */
export const steps = ["planned", "queued", "building", "review", "landing", "deployed"] as const;
export type Step = typeof steps[number];
/** The step each phase is, or null for work held at a step or archived or cancelled short of landing. */
export const phaseStep: Record<ItemPhase["kind"], Step | null> = {
  planned: "planned", queued: "queued", building: "building", reviewing: "review", landing: "landing", landed: "deployed", held: null, archived: null, cancelled: null,
};

/** The API's view of an item, which `nexus items`, `nexus item show` and the dashboard's pipeline page show. */
export interface PipelineItem {
  /** `it-` and 12 hex. */
  id: ItemId;
  project: ProjectId;
  title: string;
  /** Who added it, and its thread's startedBy unless someone approved it. */
  addedBy: string;
  /** Unix milliseconds. */
  addedAt: number;
  /** Items of the same project whose threads must merge first. */
  after: readonly ItemId[];
  worker: "harness" | "worker";
  /** The harness of its worker, null for a Nexus agent thread. An item added before items named theirs is a Claude worker's or none. */
  agent: HarnessId | null;
  /** Its worker's model, null for a Nexus agent thread or a worker on its agent's default. */
  model: string | null;
  /** The first message, or the Claude prompt without any configured first-prompt prefix. */
  brief: string | null;
  /** The thread it became, queued or started, or null before it is queued. */
  thread: ThreadId | null;
  phase: ItemPhase;
  approved: { by: string; at: number } | null;
}

export const itemThread = (registry: PipelineRegistry, id: ItemId): ThreadId | null => registry.threads.startRequest(requestIds.pipeline(id))?.thread ?? null;
/** A thread with no row that started, so it was deleted and purged since, and no record holds whether it merged. */
const purged = (registry: PipelineRegistry, id: ThreadId) => registry.threads.thread(id) === undefined && [undefined, "started"].includes(registry.queue.queuedThread(id)?.status);
const purgedAhead = (title: string) => `${title}'s thread was deleted and purged from the registry, so whether its pull request merged is not known. Add it again after other items, or with none`;
/** The thread each of the items became, or null before it did, in one read however many items there are. */
export function itemThreads(registry: PipelineRegistry, items: readonly ItemRecord[]): Map<ItemId, ThreadId | null> {
  const started = registry.threads.startedThreads(items.map((i) => requestIds.pipeline(i.id)));
  return new Map(items.map((i) => [i.id, started.get(requestIds.pipeline(i.id)) ?? null]));
}

const phase = (kind: ItemPhase["kind"], why: string): ItemPhase => ({ kind, why });

/** What an item with no thread waits for, or null once the pass may queue it. */
function unqueued(registry: PipelineRegistry, item: ItemRecord): ItemPhase | null {
  if (item.cancelled !== null) return phase("cancelled", `cancelled by ${item.cancelled.by}`);
  const setting = registry.projects.project(item.project)?.pipeline;
  if (setting == null) return phase("planned", `the pipeline does not run for project ${item.project}`);
  for (const id of item.after) {
    const thread = itemThread(registry, id);
    const ahead = registry.pipeline.item(id)!;
    if (thread !== null && purged(registry, thread)) return phase("held", purgedAhead(ahead.title));
    if (thread !== null) continue;
    return ahead.cancelled === null ? phase("planned", `waits for ${ahead.title} to be queued`) : phase("held", `${ahead.title} was cancelled, so this never starts. Cancel it, or add it again after other items`);
  }
  if (!setting.autoStart && item.approved === null) return phase("held", `project ${item.project} waits for the person to approve each item: nexus item approve ${item.id}`);
  return null;
}

/** The phase of a thread with no row: queued, cancelled or deleted while queued, or one that started and was purged since. */
function queuedPhase(registry: PipelineRegistry, id: ThreadId): ItemPhase {
  const queued = registry.queue.queuedThread(id);
  if (queued === undefined || queued.status === "started") return phase("archived", "its thread was deleted and purged from the registry");
  if (queued.status !== "queued") return phase("cancelled", `its queued thread was ${queued.status === "archived" ? "cancelled" : "deleted"}`);
  const view = queuedView(registry, queued);
  const name = (thread: ThreadId) => registry.threads.thread(thread)?.title ?? registry.queue.queuedThread(thread)?.title ?? thread;
  const blocked = view.waits.find((w) => w.state === "blocked");
  if (blocked !== undefined) return phase("held", `blocked by ${name(blocked.thread)}: ${blocked.why}`);
  if (queued.refused !== undefined) return phase("held", `did not start: ${view.lastError}`);
  const waiting = view.waits.find((w) => w.state === "waiting");
  if (waiting !== undefined) return phase("queued", `waits for ${name(waiting.thread)}: ${waiting.why}`);
  return phase("queued", view.lastError === null ? "starts on the queue's next pass" : `did not start yet: ${view.lastError}`);
}

/** Quoting, and a review's checks once it was asked to land, are the first steps of its landing. */
const onTrack = (r: Review) => trackStep(r) === "landing" ? "landing" : "reviewing";

function startedPhase(registry: PipelineRegistry, t: Thread, review: Review | null): ItemPhase {
  const { id } = t;
  const pr = review === null ? "" : `PR #${review.pr.number}`;
  // A review that settled says nothing of the builder's next pull request, which waits for a review of its own.
  const owed = review === null || settled(review) ? owedOf(registry, t)[0] : undefined;
  if (owed !== undefined) {
    const number = `PR #${owed.pr.number}`;
    return owed.kind === "unmoved" ? phase("held", `${number} has no review, as ${owed.why}`) : phase("reviewing", `${number} waits for its review: ${owed.kind === "due" ? "it starts on the review loop's next pass" : owed.why}`);
  }
  switch (review?.phase.kind) {
    case "landed": return phase("landed", `${pr} merged as ${review.phase.commit.slice(0, 12)}`);
    case "merged": return phase("landed", `${pr} merged outside its review`);
    case "needs-person": return phase("held", `its review ended for the person: ${review.phase.holds[0]?.text ?? "no reason given"}`);
    case "merging": case "deploying": case "rolling-back": return phase("landing", `${pr} is ${review.phase.kind.replace("-", " ")}${phaseNote(review)}`);
    case "approved": return review.phase.onGitHub ? phase("held", `${pr} is approved, for an engineer to merge on GitHub`)
      : review.land === null ? phase("held", `${pr} is approved, and lands once the person runs nexus land ${id}`) : phase("landing", `${pr} is approved`);
    case "reviewing": case "fixing": case "quoting": case "checking": return phase(onTrack(review), `${pr}, round ${review.rounds.length}: ${review.phase.kind}${checkBeside(review)}${heldNote(review)}`);
    case "verifying": return phase(onTrack(review), `${pr}, round ${review.rounds.length}: ${liveNote(review)}${heldNote(review)}`);
    // A review that ended without landing says nothing of a pull request reopened or merged since, which its links do.
    case "closed": case "cancelled": case undefined: break;
    default: return review!.phase satisfies never;
  }
  const wait = waitOf(registry, id, t);
  if (wait.state === "landed") return phase("landed", wait.why);
  if (!isOpenStatus(t.status)) return phase("archived", `its thread is ${t.status}`);
  const attention = registry.threads.attention(id);
  if (attention === "failed" || attention === "decision") return phase("held", attention === "failed" ? "its thread failed" : "its thread needs the person's decision");
  if (wait.state === "blocked") return phase("held", wait.why);
  const where = prLocationOf(registry, id);
  if (where.kind === "open") return phase("reviewing", `PR #${where.number} is open, before its review`);
  return phase("building", t.working ? "its agent is working, with no pull request yet" : "no pull request yet");
}

const heldFor = (n: PersonNeed): ItemPhase => phase("held", n.kind === "disk" ? "its archive's disk is kept for its usage"
  : n.kind !== "thread" ? "its thread needs the person's decision" : n.attention === "failed" ? "its thread failed" : `its thread is ${attentionLabels[n.attention]}`);

/**
 * A thread's phase, and the step it reached of those every piece of work takes. A thread with anything that waits on
 * the person is held, at the step its work is at. `t` is the thread's row when the caller read it already.
 */
export function threadStage(registry: PipelineRegistry, id: ThreadId, now: number, t = registry.threads.thread(id)): { phase: ItemPhase; at: Step } {
  if (t === undefined) {
    const queued = queuedPhase(registry, id);
    return { phase: queued, at: phaseStep[queued.kind] ?? "queued" };
  }
  const review = registry.reviews.review(id);
  const own = startedPhase(registry, t, review);
  const needs = personNeeds(registry, t, now);
  const track = review === null ? null : trackStep(review);
  return {
    phase: own.kind === "held" || needs.length === 0 ? own : heldFor(needs[0]!),
    at: track ?? phaseStep[own.kind] ?? (review !== null || prLocationOf(registry, id).kind === "open" ? "review" : "building"),
  };
}

export function itemPhase(registry: PipelineRegistry, item: ItemRecord, now: number): ItemPhase {
  const thread = itemThread(registry, item.id);
  if (thread !== null) return threadStage(registry, thread, now).phase;
  const waiting = unqueued(registry, item);
  if (waiting !== null) return waiting;
  if (item.refused !== undefined) return phase("held", `was not queued: ${item.lastError}`);
  return phase("planned", item.lastError === null ? "is queued on the pipeline's next pass" : `was not queued: ${item.lastError}`);
}

export function itemView(registry: PipelineRegistry, item: ItemRecord, now: number): PipelineItem {
  const claude = item.request.claude !== undefined;
  const agent = claude ? item.request.agent ?? "claude-code" : null;
  return {
    id: item.id, project: item.project, title: item.title, addedBy: item.addedBy, addedAt: item.addedAt, after: item.after,
    worker: claude ? "worker" : "harness", agent, model: item.request.model ?? (agent === "claude-code" ? defaultClaudeModel : null), brief: item.message ?? item.request.claude ?? null,
    thread: itemThread(registry, item.id), phase: itemPhase(registry, item, now), approved: item.approved === null ? null : { by: item.approved.by, at: item.approved.at },
  };
}

export type Pipeline = ReturnType<typeof pipeline>;

/** Who an item's thread is started as: whoever approved it, or without an approval whoever added it. */
const starterOf = ({ approved, addedBy, owner }: ItemRecord): Starter =>
  approved === null ? { caller: addedBy, owner: owner ?? operator } : { caller: approved.by, owner: approved.owner ?? owner ?? operator };

export function pipeline(options: { registry: PipelineRegistry; queue: Pick<ThreadQueue, "addWithPrefix" | "poll">; log?: (message: string) => void; people?: People | undefined; models?: ClaudeModelPolicy | undefined; setups?: Pick<SetupStore, "stored"> | undefined; nexusAgentOff?: string | undefined }) {
  const { registry, queue, log = () => {}, people = solo, models, setups, nexusAgentOff } = options;

  function find(id: string): ItemRecord {
    const item = registry.pipeline.item(id as ItemId);
    if (item === undefined) throw new Refusal("missing", `no item ${id}`);
    return item;
  }

  /** Before it is queued, so a refusal says why it can never be. */
  function unstarted(item: ItemRecord, verb: string): void {
    const thread = itemThread(registry, item.id);
    if (thread !== null) throw new Refusal("conflict", `item ${item.id} is thread ${thread} now, so it cannot be ${verb}. nexus archive ${thread} cancels it while it is queued`);
    if (item.cancelled !== null) throw new Refusal("conflict", `item ${item.id} was cancelled by ${item.cancelled.by}`);
  }

  /** Each item is queued under its request ID, which the queued record's transaction stores, so it is queued once. */
  async function pass() {
    let queuedAny = false;
    for (const candidate of registry.pipeline.items()) {
      if (itemThread(registry, candidate.id) !== null || unqueued(registry, candidate) !== null) continue;
      if (candidate.refused !== undefined && Date.now() - candidate.refused.at < refusedRetryMs) continue;
      // Read the owner's configured prefix before re-checking and queuing synchronously so no await sits between
      // checking cancellation (or other guards) and inserting the queued record.
      let prefix: string | null = null;
      let prefixOwner: Person | undefined;
      if (candidate.request.claude !== undefined && setups !== undefined) {
        prefixOwner = starterOf(candidate).owner;
        try {
          prefix = prefixFor((await setups.stored(prefixOwner)).promptPrefix, candidate.request);
        } catch (err) {
          const current = registry.pipeline.item(candidate.id);
          if (current === undefined || itemThread(registry, current.id) !== null || unqueued(registry, current) !== null || starterOf(current).owner !== prefixOwner) continue;
          const message = (err as Error).message;
          if (current.lastError !== message) log(`pipeline item ${current.id} was not queued: ${message}`);
          const { refused: _, ...rest } = current;
          registry.pipeline.saveItem({ ...rest, lastError: message });
          continue;
        }
      }
      const item = registry.pipeline.item(candidate.id);
      if (item === undefined || itemThread(registry, item.id) !== null || unqueued(registry, item) !== null) continue;
      const starter = starterOf(item);
      if (prefixOwner !== undefined && starter.owner !== prefixOwner) continue;
      if (item.refused !== undefined && Date.now() - item.refused.at < refusedRetryMs) continue;
      const after = item.after.map((id) => itemThread(registry, id)!);
      try {
        queue.addWithPrefix(item.request, item.message, after, starter, prefix, startKey(requestIds.pipeline(item.id), { request: item.request, message: item.message, after }));
        queuedAny = true;
        if (item.lastError !== null || item.refused !== undefined) {
          const { refused: _, ...rest } = item;
          registry.pipeline.saveItem({ ...rest, lastError: null });
        }
      } catch (err) {
        const message = (err as Error).message;
        if (item.lastError !== message) log(`pipeline item ${item.id} was not queued: ${message}`);
        const { refused: _, ...rest } = item;
        registry.pipeline.saveItem({
          ...rest,
          lastError: message,
          ...err instanceof Refusal && (err.code === "no-branch" || err.code === "too-long") ? { refused: { at: Date.now() } } : {},
        });
      }
    }
    if (queuedAny) void queue.poll();
  }

  function recordItem(request: StartRequest, message: string | null, after: readonly string[], { caller, owner }: Starter, id: ItemId, prefix: string | null): ItemRecord {
    const broken = brokenRule(itemRules, briefOfRequest(request, message));
    if (broken !== undefined) throw new Refusal("invalid", broken);
    const project = checkStart(registry, { request, role: "builder" }, people, models, prefix, nexusAgentOff);
    if (project.pipeline == null) throw new Refusal("conflict", `the pipeline does not run for project ${project.id}. nexus project edit ${project.id} --pipeline start turns it on`);
    const ids = [...new Set(after)] as ItemId[];
    for (const aheadId of ids) {
      const ahead = registry.pipeline.item(aheadId);
      if (ahead === undefined) throw new Refusal("missing", `no item ${aheadId}`);
      if (ahead.project !== project.id) throw new Refusal("invalid", `item ${aheadId} is in project ${ahead.project}, not ${project.id}`);
      const thread = itemThread(registry, aheadId);
      if (thread !== null && purged(registry, thread)) throw new Refusal("conflict", `item ${aheadId}: ${purgedAhead(ahead.title)}`);
    }
    const record: ItemRecord = {
      id, project: project.id, title: request.title, request, message, after: ids, addedBy: caller, owner, addedAt: Date.now(),
      approved: null, cancelled: null, lastError: null,
    };
    registry.pipeline.saveItem(record);
    return record;
  }

  const passes = singleFlight(pass);
  return {
    /**
     * Validates and records. The route polls after, so an item with nothing ahead of it is queued at once.
     */
    async add(request: StartRequest, message: string | null, after: readonly string[], starter: Starter, id = newItemId()): Promise<ItemRecord> {
      const prefix = request.claude === undefined || setups === undefined ? null : prefixFor((await setups.stored(starter.owner)).promptPrefix, request);
      return recordItem(request, message, after, starter, id, prefix);
    },
    /**
     * Synchronous path for a planning thread's accepted proposal, which runs inside the question-answer transaction and
     * creates a harness item (no Claude prompt).
     */
    addProposal(request: StartRequest, message: string | null, after: readonly string[], starter: Starter, id: ItemId): ItemRecord {
      return recordItem(request, message, after, starter, id, null);
    },
    approve(id: string, { caller, owner }: Starter): ItemRecord {
      const item = find(id);
      unstarted(item, "approved");
      if (registry.projects.project(item.project)?.pipeline?.autoStart !== false) throw new Refusal("conflict", `project ${item.project} ${registry.projects.project(item.project)?.pipeline == null ? "has the pipeline off" : "starts its items on their own"}, so item ${item.id} needs no approval`);
      if (item.approved !== null) {
        if (item.refused === undefined) return item;
        const { refused: _, ...rest } = item;
        registry.pipeline.saveItem(rest);
        return rest;
      }
      const next = { ...item, approved: { by: caller, owner, at: Date.now() } };
      registry.pipeline.saveItem(next);
      return next;
    },
    cancel(id: string, caller: string): ItemRecord {
      const item = find(id);
      unstarted(item, "cancelled");
      const next = { ...item, cancelled: { by: caller, at: Date.now() } };
      registry.pipeline.saveItem(next);
      return next;
    },
    /** A pass, or one more after the pass in flight, so an item added during a pass is queued without waiting for the next. */
    poll: passes.rerun,
    close: passes.settled,
  };
}
