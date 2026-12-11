/**
 * Queued threads: a thread recorded now, with everything its start needs, that starts once each thread it is queued
 * after has merged its pull request, whether the review loop landed it or someone merged it outside the loop, or has
 * declared that its task needs no change. One queued after no thread, as a pipeline item with no item ahead of it is,
 * starts on the next pass.
 *
 * A queued thread has no `threads` row, so the planner, PR watch, the review loop and placement never see it. Its
 * record keeps the ID the thread gets, and the transaction that inserts the thread's row marks the record started,
 * so it starts once whatever crashes, restarts or concurrent passes come between. What blocks it is derived on every
 * pass and read rather than stored, so a reopened or later-merged pull request unblocks it. None starts on its own while
 * a review's gate pylon waits for room (`gateAhead`), so the gate gets the room that frees first, and its record says so.
 */
import { operator, type Starter } from "./people.ts";
import type { InstallPolicy } from "./install-policy.ts";
import type { ClaudeModelPolicy } from "../protocol/models.ts";
import { resolveWorkerHarness, workerDriverFor } from "./worker-driver.ts";
import { newThreadId, requestIds, type ThreadId } from "../foundation/ids.ts";
import { singleFlight } from "../util/single-flight.ts";
import { Refusal } from "./refusal.ts";
import type { Registry } from "./registry.ts";
import type { Thread } from "../contract/threads.ts";
import { checkStart, prefixFor, resourcesOf } from "./threads.ts";
import type { Start, StartKey, StartRequest } from "./start-request.ts";
import type { SetupStore } from "./setups.ts";
import type { QueuedRecord } from "./queue-store.ts";
import type { QueuedThread, Wait } from "../contract/threads.ts";
import { deliverDurable } from "./inbox.ts";
import { noChangeOf, prLocationOf, servesReview, threadRole } from "./work-model.ts";
import { brokenRule, startRules, briefOfRequest } from "../contract/threads-parse.ts";
import { isOpenStatus } from "./reconcile.ts";
import { behindOf, gateAhead } from "./review-model.ts";
import { behindGate } from "./wording.ts";

type QueueRegistry = Pick<Registry, "threads" | "images" | "reviews" | "nodeMetrics" | "nodes" | "now" | "nudges" | "planning" | "prWatches" | "projects" | "queue" | "placement" | "harnesses">;

export interface ThreadQueue {
  /** Validates and records, with `key` if given; throws a Refusal. Does not start it; the caller calls poll() after. */
  add(request: StartRequest, message: string | null, after: readonly string[], by: Starter, key?: StartKey): Promise<QueuedRecord>;
  /** Synchronous validate-and-insert when the caller already read the owner's configured Claude prefix. */
  addWithPrefix(request: StartRequest, message: string | null, after: readonly string[], by: Starter, prefix: string | null, key?: StartKey): QueuedRecord;
  /**
   * Records startNow, then starts it now and returns the thread, or throws the start's error. The thread then stays
   * queued with startNow, so a later pass starts it once there is room.
   */
  startNow(id: ThreadId, caller: string): Promise<Thread>;
  /** archive: queued to archived. unarchive: archived to queued. delete: any but deleted to deleted. 404 for none, 409 for a move its status refuses. */
  setStatus(id: ThreadId, status: "archived" | "queued" | "deleted"): QueuedRecord;
  poll(): Promise<void>;
  close(): Promise<void>;
}

const waiting = (thread: ThreadId, why: string): Wait => ({ thread, state: "waiting", why });
const landed = (thread: ThreadId, why: string): Wait => ({ thread, state: "landed", why });
const blocked = (thread: ThreadId, why: string): Wait => ({ thread, state: "blocked", why });

/**
 * A merge wins over an archive, so a predecessor archived after its pull request merged still landed. So does a
 * builder's declaration that its task needs no change (nudge.ts), which archives it, while it has no pull request.
 * `t` is the thread's row when the caller read it already.
 */
export function waitOf(registry: QueueRegistry, id: ThreadId, t = registry.threads.thread(id)): Wait {
  if (t === undefined) {
    switch (registry.queue.queuedThread(id)?.status) {
      case "queued": return waiting(id, "is queued");
      case "archived": return blocked(id, "was cancelled while queued");
      case "deleted": return blocked(id, "was deleted while queued");
      default: return blocked(id, "does not exist");
    }
  }
  const review = registry.reviews.review(id);
  const where = prLocationOf(registry, id);
  if (where.kind === "merged") return landed(id, `PR #${where.number} merged`);
  const noChange = noChangeOf(registry, id);
  if (noChange !== null) return landed(id, `needs no change: ${noChange}`);
  if (!isOpenStatus(t.status)) return blocked(id, `is ${t.status} and its pull request did not merge`);
  if (review?.phase.kind === "needs-person") return blocked(id, `its review ended for the person: ${review.phase.holds[0]?.text ?? "no reason given"}`);
  if (where.kind === "closed") return blocked(id, `PR #${where.number} closed without merging`);
  return where.kind === "open" ? waiting(id, `PR #${where.number} is open`) : waiting(id, "has no pull request yet");
}

/**
 * What a queued thread waits for: each thread it is queued after, and once those landed, the builder of the review
 * whose gate pylon waits for room, unless the person asked it to start now.
 */
export function queuedView(registry: QueueRegistry, record: QueuedRecord): QueuedThread {
  if (record.status === "started") throw new Error(`thread ${record.id} has started, so it is no longer queued`);
  const { request } = record;
  const after = record.after.map((id) => waitOf(registry, id));
  const ahead = record.startNow === null && after.every((w) => w.state === "landed") ? gateAhead(registry.reviews.reviewsToStep()) : null;
  const waits = ahead === null ? after : [...after, waiting(ahead.builder, behindGate(behindOf(ahead)))];
  const isWorker = request.claude !== undefined;
  const harness = isWorker ? resolveWorkerHarness(request.agent) : null;
  const model = harness === null ? null : workerDriverFor(harness, registry.harnesses).modelFor(request.model);
  return {
    id: record.id, title: record.title, project: record.project, startedBy: record.startedBy, owner: record.owner ?? operator, createdAt: record.createdAt, status: record.status,
    after: record.after, waits, blocked: record.refused !== undefined || waits.some((w) => w.state === "blocked"), node: request.node ?? registry.projects.project(record.project)?.defaultNode ?? "auto",
    worker: isWorker ? "worker" : "harness", harness, model,
    prompt: record.message ?? request.claude ?? null, branch: request.branch ?? null, commit: request.commit ?? null,
    resources: request.resources, startNow: record.startNow, lastError: record.lastError,
  };
}

const statusName = (status: QueuedRecord["status"]) => status === "archived" ? "cancelled" : status;

/** How long a pass leaves a refused start before it reads the branch again. */
export const refusedRetryMs = 10 * 60_000;
/** Whether the record's start was refused less than `refusedRetryMs` ago, so a pass leaves it. */
export const refusedLately = (record: { refused?: { at: number } }) => record.refused !== undefined && Date.now() - record.refused.at < refusedRetryMs;
/** The record with why its start failed, and when it was refused if only a push or the person changes the refusal. */
export function startRefused<R extends { lastError: string | null; refused?: { at: number } }>(record: R, err: unknown) {
  const { refused: _, ...rest } = record;
  return { ...rest, lastError: (err as Error).message, ...err instanceof Refusal && (err.code === "no-branch" || err.code === "too-long") ? { refused: { at: Date.now() } } : {} };
}

export function threadQueue(options: {
  registry: QueueRegistry & Pick<Registry, "threads">;
  startThread: (start: Start) => Promise<Thread>;
  /** A human message, the harness's followUp. A repeated request ID answers with the first submission. */
  send: (thread: ThreadId, text: string, requestId: string) => Promise<unknown>;
  /** The drain gate, which refuses a start while a deploy drains and counts one in flight as a turn starting. */
  gate: { run<T>(action: () => Promise<T>): Promise<T> };
  log?: (message: string) => void;
  policy: InstallPolicy;
  /** The install's denied Claude models, which a start is refused by when it is queued. */
  models?: ClaudeModelPolicy | undefined;
  setups?: Pick<SetupStore, "stored"> | undefined;
  /** Why the Nexus agent is off, which a start on it is refused by when it is queued. */
  nexusAgentOff?: string | undefined;
}): ThreadQueue {
  const { registry, startThread, send, gate, log = () => {}, policy, models, setups, nexusAgentOff } = options;
  const starting = new Map<ThreadId, Promise<Thread>>();
  const delivering = new Map<ThreadId, Promise<void>>();

  /** The run for `id` in `flights`, or `run` started now, so callers at once share one. */
  function shared<T>(flights: Map<ThreadId, Promise<T>>, id: ThreadId, run: () => Promise<T>): Promise<T> {
    let pending = flights.get(id);
    if (pending === undefined) {
      pending = run().finally(() => flights.delete(id));
      flights.set(id, pending);
    }
    return pending;
  }

  function queued(id: ThreadId): QueuedRecord {
    const record = registry.queue.queuedThread(id);
    if (record === undefined) throw new Refusal("missing", `no queued thread ${id}`);
    if (record.status === "started") throw new Refusal("conflict", `thread ${id} has started, so it is no longer queued`);
    return record;
  }

  /**
   * An archived or deleted thread gets its first message once it is unarchived, or never. A send in flight is shared, so
   * a start's and a pass's send it once.
   */
  const deliver = (id: ThreadId): Promise<void> => shared(delivering, id, async () => {
    const record = registry.queue.queuedThread(id);
    if (record?.status !== "started" || record.firstMessage !== "pending" || record.message === null) return;
    const t = registry.threads.thread(id);
    if (!isOpenStatus(t?.status)) return;
    await deliverDurable({ id: requestIds.queued(id), text: record.message }, async (m) => {
      await registry.threads.sendWithStandingRules(id, m.id, m.text, (text) => send(id, text, m.id));
      return "delivered";
    }, () => registry.queue.saveQueued({ ...registry.queue.queuedThread(id)!, firstMessage: "sent" }));
  });

  async function attempt(id: ThreadId): Promise<Thread> {
    const record = registry.queue.queuedThread(id);
    if (record?.status !== "queued") throw new Refusal("conflict", `thread ${id} is no longer queued`);
    let t: Thread;
    try {
      t = await gate.run(() => startThread({ request: record.request, caller: record.startedBy, owner: record.owner ?? operator, role: "builder", queued: id }));
    } catch (err) {
      const message = (err as Error).message;
      const now = registry.queue.queuedThread(id);
      if (now?.status !== "queued") throw err instanceof Refusal ? err : new Refusal("conflict", message);
      if (now.lastError !== message) log(`queued thread ${id} did not start: ${message}`);
      registry.queue.saveQueued(startRefused(now, err));
      throw err;
    }
    await deliver(id).catch((err: unknown) => log(`queued thread ${id} started, but its first message was not sent yet: ${(err as Error).message}`));
    const revision = registry.threads.thread(id)?.standingRulesRevision;
    return revision === undefined ? t : { ...t, standingRulesRevision: revision };
  }

  /** A start in flight is shared, so two passes and a start-queued start the thread once. */
  const start = (id: ThreadId): Promise<Thread> => shared(starting, id, () => attempt(id));

  async function pass() {
    // A gate pylon that waits for room gets it before a builder that would take it, since a review held waiting for
    // one keeps its pull request, and the threads queued after it, from landing. Read before each start, since the
    // review loop can save a wait while an earlier start is in flight.
    const gateWaits = () => gateAhead(registry.reviews.reviewsToStep()) !== null;
    for (const record of registry.queue.queuedThreads()) {
      if (record.status === "started") {
        await deliver(record.id).catch((err: unknown) => log(`queued thread ${record.id} started, but its first message was not sent yet: ${(err as Error).message}`));
      } else if (record.status === "queued" && !refusedLately(record)
        && (record.startNow !== null || (record.after.every((id) => waitOf(registry, id).state === "landed") && !gateWaits()))) {
        // attempt records and logs why, and the next pass tries again.
        await start(record.id).catch(() => {});
      }
    }
  }

  function addWithPrefix(request: StartRequest, message: string | null, after: readonly string[], { caller, owner }: Starter, prefix: string | null, key?: StartKey): QueuedRecord {
    const broken = brokenRule(startRules, briefOfRequest(request, message));
    if (broken !== undefined) throw new Refusal("invalid", broken);
    const project = checkStart(registry, { request, role: "builder" }, policy, models, prefix, nexusAgentOff);
    const ids = [...new Set(after)] as ThreadId[];
    for (const id of ids) {
      const t = registry.threads.thread(id);
      if (t === undefined && registry.queue.queuedThread(id) === undefined) throw new Refusal("missing", `no thread ${id}`);
      if (t !== undefined && servesReview(threadRole(registry, t))) throw new Refusal("invalid", `thread ${id} is a review loop's reviewer, check or verify thread, which merges no pull request of its own`);
    }
    const record: QueuedRecord = {
      id: newThreadId(), title: request.title, project: project.id, startedBy: caller, owner, createdAt: Date.now(), after: ids,
      request: { ...request, resources: resourcesOf(request.resources, project) },
      message, status: "queued", startNow: null, lastError: null, startedAt: null, firstMessage: null,
    };
    registry.queue.saveQueued(record, key);
    return record;
  }

  const passes = singleFlight(pass);
  return {
    async add(request, message, after, by, key) {
      const prefix = request.claude === undefined || setups === undefined ? null : prefixFor((await setups.stored(by.owner)).promptPrefix, request);
      return addWithPrefix(request, message, after, by, prefix, key);
    },
    addWithPrefix,
    async startNow(id, caller) {
      const record = queued(id);
      if (record.status !== "queued") throw new Refusal("conflict", `thread ${id} is ${statusName(record.status)}, not queued`);
      if (record.startNow === null) registry.queue.saveQueued({ ...record, startNow: { by: caller, at: Date.now() } });
      return start(id);
    },
    setStatus(id, status) {
      const record = queued(id);
      const allowed = status === "archived" ? record.status === "queued" : status === "queued" ? record.status === "archived" : record.status !== "deleted";
      if (!allowed) throw new Refusal("conflict", status === "queued" ? `thread ${id} is ${statusName(record.status)}, not cancelled` : `thread ${id} is ${statusName(record.status)}`);
      // A start from before the cancel would commit once the record is queued again, so it settles first.
      if (status === "queued" && starting.has(id)) throw new Refusal("conflict", `thread ${id}'s start from before its cancel is still in flight; queue it again once it settles`);
      const next = { ...record, status };
      registry.queue.saveQueued(next);
      return next;
    },
    poll: passes.join,
    async close() {
      await passes.settled();
      await Promise.allSettled([...starting.values()]);
    },
  };
}
