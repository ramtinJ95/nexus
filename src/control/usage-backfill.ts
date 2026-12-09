/**
 * The usage backfill: a run that wakes archived threads' pylons one at a time, without bringing their sessions back
 * (the desired phase `reading`), reads every transcript on each from its start as live counting records calls, and lets
 * the pylon pause again before it wakes the next. Each step reads the run from the registry and does what is left of
 * it, so a control plane that restarts or deploys mid-run goes on where it stopped.
 *
 * Its steps also settle each archive, with no run: once an archived thread's pylon has paused, it is woken and read
 * the same way, and the read records the archive settled, which its disk's delete waits on. The pause ends every turn
 * on the pylon and a wake for reading starts none, so only a read after it proves nothing came after the read. One
 * pylon is up at a time across the run and the settles, and a settle goes first.
 *
 * A wake for reading that fails neither counts against its pylon nor fails it (PlanStep's `uncounted`). The loop hands
 * the failure to the usage store, whose hold gives the thread up for it.
 */
import type { NodeName, PylonId, ThreadId } from "../foundation/ids.ts";
import { desiredPhase, diskHoldMs } from "./reconcile.ts";
import { duration } from "./wording.ts";
import { ownerLeftBackfillReason } from "./people.ts";
import type { PylonObservation } from "../protocol/observations.ts";
import { singleFlight } from "../util/single-flight.ts";
import { observedIn, observedPylon } from "./node-store.ts";
import { roomLeft, uncounted } from "./placement.ts";
import { gib } from "../util/gib.ts";
import type { Registry } from "./registry.ts";
import type { StoredPylon } from "./thread-store.ts";
import type { Thread } from "../contract/threads.ts";
import type { UsageCounter } from "./usage-counter.ts";
import type { UsageHold } from "./usage-store.ts";
import type { BackfillPlanRow, UsageBackfill } from "../contract/usage.ts";

type UsageBackfillRegistry = Pick<Registry, "threads" | "usage" | "nodes" | "now" | "projects" | "placement">;

export interface UsageBackfillJob {
  status(): UsageBackfill;
  /** The dry run: each archived thread a start would read, with why a run before skipped it. */
  plan(): BackfillPlanRow[];
  /** Starts a run over the plan's threads, unless one runs, and answers its state. */
  start(): UsageBackfill;
  /** Stops a running run, whose pylon then pauses, and answers its state. */
  stop(): UsageBackfill;
  readonly everyMs: number;
  poll(): Promise<void>;
  close(): Promise<void>;
}

const minutes = (ms: number) => `${ms / 60_000} minutes`;

export function usageBackfill(options: {
  registry: UsageBackfillRegistry;
  counter: Pick<UsageCounter, "readWhole">;
  /** Asks the node's loop for a pass, so the wake or pause of a pylon goes out at once. */
  wake(node: NodeName): void;
  log?: (message: string) => void;
  clock?: () => number;
  intervalMs?: number;
  /** How long a woken pylon may take to run, 10 minutes by default. */
  bootMs?: number;
  /** How long a read pylon may take to pause before the run goes on, 10 minutes by default. */
  pauseMs?: number;
  /** How long after an archive's failed settle the next is tried, an hour by default. */
  settleRetryMs?: number;
}): UsageBackfillJob {
  const { registry, counter, wake, log = (message: string) => console.error(message), clock = Date.now, intervalMs = 2_000, bootMs = 600_000, pauseMs = 600_000, settleRetryMs = 3_600_000 } = options;
  const shutdown = new AbortController();
  const steps = singleFlight(async () => {
    try {
      await step();
    } catch (err) {
      log(`usage backfill: ${(err as Error).message}`);
    }
  }, () => shutdown.signal.aborted);

  const seen = (p: StoredPylon): PylonObservation | "absent" | null => registry.nodes.node(p.node)?.state === "online" ? observedPylon(registry, p) : null;

  /**
   * What a pass reads once of the nodes and projects, however many archives it weighs: the images online nodes hold,
   * the memory of the largest project's pylon, and each node's room.
   */
  function weighing() {
    let images: ReadonlySet<string> | undefined;
    let largest: number | undefined;
    return {
      imageHeld: (p: StoredPylon) => (images ??= new Set(registry.nodes.nodes().flatMap((n) => n.state === "online" ? n.observation?.artifacts ?? [] : []))).has(p.boot.image),
      largest: () => largest ??= Math.max(0, ...registry.projects.projects().map((project) => project.resources.memoryGiB)),
      rooms: new Map<NodeName, NodeRoom>(),
    };
  }
  type Weighing = ReturnType<typeof weighing>;

  /** A wake would boot the pylon of a person no longer in people, on whatever values its probe still holds, so none comes. */
  const ownerLeftUnread = (t: Thread) => ownerLeftBackfillReason(t.owner);

  function unreadable(t: Thread, pass: Weighing): string | null {
    if (t.status === "deleted") return "it was deleted, and its pylon with it";
    if (t.status !== "archived") return "it is not archived any more, so live counting reads it";
    if (t.ownerLeft === true) return ownerLeftUnread(t);
    if (desiredPhase(t, clock()) === "deleted") return `its disk was deleted ${duration(diskHoldMs(t.startedBy))} after it was archived, once its usage was read and backed up`;
    const p = registry.threads.pylon(t.pylonId);
    if (p === undefined) return "its pylon has no record";
    if (p.failed !== null) return `its pylon failed: ${p.failed}`;
    const o = seen(p);
    if (o === "absent") return `${p.node} holds no disk for its pylon`;
    if (o !== null && o.phase === "stopped" && !pass.imageHeld(p)) return `no online node holds its image ${p.boot.image}`;
    return null;
  }

  /**
   * Keeps room on the node for the largest project's pylon once this one is up, so a person's next start always fits.
   * Only a stopped or running pylon is woken, since the planner fails a broken one it is asked to run.
   */
  function blocked(p: StoredPylon, pass: Weighing): string | null {
    let room = pass.rooms.get(p.node);
    if (room === undefined) pass.rooms.set(p.node, room = roomOn(p.node));
    if (room === null) return `${p.node} is offline`;
    if (room.busy) return `${p.node} is busy with a job`;
    const observed = observedIn(room.o, p.pylonId);
    if (observed !== undefined && observed.phase !== "stopped" && observed.phase !== "running") return `its pylon is ${observed.phase}`;
    const largest = pass.largest();
    const leftGiB = room.leftGiB() - uncounted(p, observed).memoryGiB;
    if (leftGiB < largest) return `${p.node} would have ${gib(leftGiB)} GiB of memory left with it up, less than the ${largest} GiB of the largest project's pylon`;
    return null;
  }

  /**
   * What decides a wake on the node for every pylon alike: its observation, whether a job runs there, and the memory it
   * has left before the pylon. The memory takes a read of every pylon on the node, so it is read only when a pylon's
   * wake comes down to it, and a step that weighs several archives passes one map and reads each node once. Null for
   * a node that is offline.
   */
  function roomOn(name: NodeName) {
    const node = registry.nodes.node(name);
    const o = node?.state === "online" ? node.observation : null;
    if (o == null) return null;
    const busy = o.jobs.some((j) => j.state === "running") || registry.threads.jobSubmittedOn(name);
    let left: number | undefined;
    return { o, busy, leftGiB: () => left ??= roomLeft(registry, name, o, o.capacity, { cpus: 0, memoryGiB: 0, diskGiB: 0 }).left.memoryGiB };
  }
  type NodeRoom = ReturnType<typeof roomOn>;

  function next(now: number) {
    const pass = weighing();
    for (const row of registry.usage.usageBackfillThreads()) {
      if (row.state !== "pending") continue;
      const t = registry.threads.thread(row.thread)!;
      const why = unreadable(t, pass);
      if (why !== null) {
        registry.usage.finishUsageBackfillThread(t.id, "skipped", why, now);
        continue;
      }
      const p = registry.threads.pylon(t.pylonId)!;
      const waiting = blocked(p, pass);
      registry.usage.waitUsageBackfill(waiting);
      if (waiting !== null) return;
      // A failure from before the thread was archived would hold the wake in backoff, or give it up as the run's own.
      if (p.attempts.last !== null) registry.threads.clearPylonAttempts(p.pylonId);
      registry.usage.holdUsageBackfill(t.id, now);
      wake(p.node);
      return;
    }
    registry.usage.finishUsageBackfill(now);
  }

  /** When each archived pylon was first seen up while nothing held it, so one stuck up stops holding every settle back. */
  const upSince = new Map<PylonId, number>();
  const loggedUp = new Set<PylonId>();

  /**
   * An archived pylon up while nothing holds it, as one a restart's lost hold or a released hold left booting, running
   * for reading (no liveHash) or stopping, for up to `pauseMs` from when it was first seen so. Past that it is logged and
   * waited for no more. Few pylons are ever up so, so only those online nodes list so are looked up, not every archive.
   */
  function upPylon(now: number): StoredPylon | null {
    const isUp = (o: PylonObservation) => o.phase === "booting" || o.phase === "stopping" || (o.phase === "running" && o.liveHash === null);
    const listed = registry.nodes.nodes().flatMap((n) => n.state === "online" ? n.observation?.pylons.filter(isUp).map((o) => o.pylonId) ?? [] : []);
    // A pylon may be listed by a node other than its own, as one moved, so it is up only as its own node lists it.
    const up = registry.threads.archivedPylons(listed).filter((p) => {
      const o = seen(p);
      return o !== null && o !== "absent" && isUp(o);
    });
    for (const id of upSince.keys()) {
      if (up.some((p) => p.pylonId === id)) continue;
      upSince.delete(id);
      loggedUp.delete(id);
    }
    for (const p of up) {
      const since = upSince.get(p.pylonId) ?? now;
      upSince.set(p.pylonId, since);
      if (now - since < pauseMs) return p;
      if (loggedUp.has(p.pylonId)) continue;
      loggedUp.add(p.pylonId);
      log(`usage settle: ${p.pylonId} has been up for reading ${minutes(pauseMs)} with nothing holding it, so the settles go on without it`);
    }
    return null;
  }

  /**
   * Holds the oldest archive not settled whose pylon can be woken now, and wakes it, or says why nothing is woken: a
   * pylon is already up, so no settle and no run wakes another. A pylon that runs has not paused since its archive yet,
   * so it waits. One its online node does not have has no disk to lose, so it is settled as it is. One that failed or
   * whose image no online node holds cannot be read, which is recorded, and its disk goes at the end of its hold with
   * its usage unread, as the person decided on 2026-11-02, until it can be read again. A settle that failed is tried
   * again `settleRetryMs` after. Each archive that waits records why, which its thread shows.
   */
  function nextSettle(now: number): "held" | "up" | "none" {
    const archives = registry.threads.unsettledArchives();
    const up = upPylon(now);
    if (up !== null) {
      for (const t of archives) if (t.pylonId !== up.pylonId) registry.usage.waitSettle(t.id, `${up.pylonId} on ${up.node} is up for reading, and one pylon is woken at a time`);
      return "up";
    }
    const pass = weighing();
    for (const t of archives) {
      if (t.ownerLeft === true) {
        registry.threads.markUnread(t.id, ownerLeftUnread(t));
        continue;
      }
      const p = registry.threads.pylon(t.pylonId);
      if (p === undefined) continue;
      // A failure ends with its log, so only its first line is kept.
      if (p.failed !== null) {
        registry.threads.markUnread(t.id, `its pylon failed: ${p.failed.split("\n")[0]!}`);
        continue;
      }
      const o = seen(p);
      if (o === null) {
        registry.usage.waitSettle(t.id, `${p.node} is offline`);
        continue;
      }
      if (o === "absent") {
        // A disk that went with its usage unread keeps that on record.
        if (p.submitted === null && t.usageUnread === undefined) registry.usage.finishUsageHold({ by: "settle", thread: t.id }, null, clock());
        continue;
      }
      if (o.phase === "stopped" && !pass.imageHeld(p)) {
        registry.threads.markUnread(t.id, `no online node holds its image ${p.boot.image}`);
        continue;
      }
      if (t.usageUnread !== undefined) registry.threads.markUnread(t.id, null);
      if (t.settleFailure !== undefined && now - t.settleFailure.at < settleRetryMs) continue;
      if (o.phase !== "stopped") {
        registry.usage.waitSettle(t.id, o.phase === "running" ? "its pylon has not paused since its archive yet" : `its pylon is ${o.phase}`);
        continue;
      }
      const waiting = blocked(p, pass);
      registry.usage.waitSettle(t.id, waiting);
      if (waiting !== null) continue;
      if (p.attempts.last !== null) registry.threads.clearPylonAttempts(p.pylonId);
      registry.usage.holdSettle(t.id, now);
      wake(p.node);
      return "held";
    }
    return "none";
  }

  async function reading(hold: UsageHold, now: number) {
    const id = hold.thread;
    const t = registry.threads.thread(id)!;
    const p = registry.threads.pylon(t.pylonId);
    const finish = (reason: string | null) => {
      registry.usage.finishUsageHold(hold, reason, clock());
      if (p !== undefined) wake(p.node);
    };
    if (t.status === "deleted") return finish("it was deleted while it was read");
    if (t.status !== "archived") return finish("it was unarchived while it was read, so live counting reads it");
    if (t.ownerLeft === true) return finish(ownerLeftUnread(t));
    if (p === undefined) return finish("its pylon has no record");
    if (p.failed !== null) return finish(`its pylon failed: ${p.failed}`);
    const o = seen(p);
    if (o !== null && o !== "absent" && o.phase === "running") {
      try {
        // Only a settle seals, since a reading wake still runs the project's resume hook and services, which can start agents.
        await counter.readWhole(id, shutdown.signal, hold.by === "settle" ? () => sealing(id) : undefined);
      } catch (err) {
        // A stop or a shutdown cut the read short, so the thread waits for the next run or settle.
        const held = registry.usage.usageHold();
        if (shutdown.signal.aborted || held?.by !== hold.by || held.thread !== id) return;
        return finish(`reading it failed: ${(err as Error).message}`);
      }
      return finish(null);
    }
    if (now - hold.since >= bootMs) finish(`its pylon did not boot within ${minutes(bootMs)}`);
  }

  function pausing(hold: UsageHold, now: number) {
    const t = registry.threads.thread(hold.thread)!;
    const p = registry.threads.pylon(t.pylonId);
    const o = p === undefined ? "absent" : seen(p);
    const paused = o === "absent" || o?.phase === "stopped";
    if (!paused && t.status === "archived" && now - hold.since < pauseMs) return;
    if (!paused && t.status === "archived") log(`usage backfill: ${t.pylonId} did not pause within ${minutes(pauseMs)}, so the next pylon is woken without it`);
    registry.usage.releaseUsageHold(hold);
  }

  /**
   * An unarchive before the seal wants the pylon's work back, so the seal kills none of it. The boot it seals is recorded
   * first, so the planner pauses it rather than run work on it, whatever comes after.
   */
  function sealing(id: ThreadId) {
    const t = registry.threads.thread(id);
    const p = t === undefined ? undefined : registry.threads.pylon(t.pylonId);
    const o = p === undefined ? null : seen(p);
    if (t?.status !== "archived") throw new Error("it was unarchived before its transcripts were sealed");
    if (o === null || o === "absent" || o.phase !== "running") throw new Error("its pylon is not running");
    registry.threads.sealBoot(p!.pylonId, o.bootedAt);
  }

  async function step() {
    const now = clock();
    const hold = registry.usage.usageHold();
    if (hold !== null) return hold.phase === "reading" ? reading(hold, now) : pausing(hold, now);
    if (nextSettle(now) !== "none" || !registry.usage.usageBackfillRunning()) return;
    next(now);
  }

  function plan(): BackfillPlanRow[] {
    const rows = new Map(registry.usage.usageBackfillThreads().map((r) => [r.thread, r]));
    return registry.threads.threads().flatMap((t) => {
      const row = rows.get(t.id);
      const p = registry.threads.pylon(t.pylonId);
      if (t.status !== "archived" || p === undefined || row?.state === "done") return [];
      return [{ thread: t.id, project: t.project, node: p.node, title: t.title, reason: row?.state === "skipped" ? row.reason : null }];
    });
  }

  return {
    status: () => registry.usage.usageBackfill(),
    plan,
    start() {
      const state = registry.usage.startUsageBackfill(plan().map((r) => r.thread), clock());
      void steps.rerun();
      return state;
    },
    stop() {
      const run = registry.usage.usageBackfill();
      const state = registry.usage.stopUsageBackfill(clock());
      const held = run.state === "running" && run.current !== null ? registry.threads.pylon(registry.threads.thread(run.current.thread)!.pylonId) : undefined;
      if (held !== undefined) wake(held.node);
      return state;
    },
    everyMs: intervalMs,
    poll: steps.rerun,
    async close() {
      shutdown.abort();
      await steps.settled();
    },
  };
}
