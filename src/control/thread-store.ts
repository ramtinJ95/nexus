/**
 * The thread core. It composes the event log (event-log.ts), pylon store (pylon-store.ts), session activity store
 * (session-activity-store.ts), and worker store (thread-worker.ts). The features with per-thread state of their
 * own take part through a ThreadParticipant each, which the registry registers.
 */
import { attentionOf, type Attention, type Need } from "./attention.ts";
import { sessionActivityTtlMs } from "./events.ts";
import type { StartKey } from "./start-request.ts";
import { standingRulesSender, type StandingRulesStamp } from "./standing-rules.ts";
import { Refusal } from "./refusal.ts";
import { json, jsonOrNull, type Db, type Holding, type Row } from "./db.ts";
import { desiredPhase, isOpenStatus, maxAttempts, type FailedAttempt, type RegistryWrite } from "./reconcile.ts";
import { pylonIdOf, type NodeName, type Person, type ProjectId, type PylonId, type ThreadId } from "../foundation/ids.ts";
import type { NodeObservation } from "../protocol/observations.ts";
import type { HarnessId } from "../protocol/harnesses.ts";
import { bootWorkerDriver, resolveWorkerHarness } from "./worker-driver.ts";
import type { PylonRecord } from "./tick.ts";
import { threadWorkerStore, turnUnended, type ThreadWorker, type WorkerHandoff } from "./thread-worker.ts";
import type { NodeStore } from "./node-store.ts";
import { removalOf, type Removal, type RetainedThread, type RetentionClock } from "./retention.ts";
import { ownerLeftText } from "./people.ts";
import type { InstallPolicy } from "./install-policy.ts";
import { eventLogStore, type AppendEvent } from "./event-log.ts";
import { pylonStore, type ListedPylon, type PortRange, type StoredPylon } from "./pylon-store.ts";
import { sessionActivityStore } from "./session-activity-store.ts";
import type { ArchiveFacts, WorkerStop, Output, Placement, StoredThread, Thread, ThreadSetup, ThreadStatus } from "../contract/threads.ts";

export type { AppendEvent } from "./event-log.ts";
export type { ListedPylon, PortRange, StoredPylon } from "./pylon-store.ts";

/**
 * A thread's agent: a conversation in the control plane's harness, a worker in its pylon, or none, as a
 * check thread has. A thread's start gives it a conversation ID or a worker, never both.
 */
export type ThreadAgent = { kind: "harness"; conversationId: string } | { kind: "claude"; worker: ThreadWorker } | { kind: "none" };
/** The thread's agent: its worker if it has one, or else its harness conversation. */
export const agentOf = (t: Pick<Thread, "conversationId">, worker: ThreadWorker | undefined): ThreadAgent =>
  worker !== undefined ? { kind: "claude", worker } : t.conversationId !== null ? { kind: "harness", conversationId: t.conversationId } : { kind: "none" };

const revisionOf = (stamp: StandingRulesStamp | null) => stamp === null || stamp.carriedBy === null ? {} : { standingRulesRevision: stamp.revision };

function threadRow(r: Row): StoredThread {
  return {
    id: r.id as ThreadId,
    title: r.title as string,
    project: r.project as ProjectId,
    pylonId: pylonIdOf(r.id as ThreadId),
    status: r.status as ThreadStatus,
    conversationId: r.conversation_id as string | null,
    startedBy: r.started_by as string,
    owner: r.owner as Person,
    createdAt: r.created_at as number,
    agentTurnRunning: r.agent_turn_running === 1,
    lastAgentActivityAt: r.last_agent_activity_at as number,
    lastHumanActivityAt: r.last_human_activity_at as number,
    seenAt: r.seen_at as number | null,
    lastReplyAt: r.last_reply_at as number | null,
    ...(r.placement === null ? {} : { placement: json<Placement>(r.placement) }),
    ...(r.setup === null ? {} : { setup: json<ThreadSetup>(r.setup) }),
    ...revisionOf(jsonOrNull<StandingRulesStamp>(r.standing_rules)),
  };
}

/** A feature with per-thread state the core consults or keeps in step, registered before start(). */
export interface ThreadParticipant {
  /**
   * What of the feature's waits on the person for each of `threads` it has any for, which makes their attention a
   * decision, in one read for all of them. `loaded` holds those the caller read already, so a feature that reads a
   * thread does not read it again.
   */
  needs?(threads: readonly ThreadId[], loaded: ReadonlyMap<ThreadId, Thread>): ReadonlyMap<ThreadId, readonly Need[]>;
  /**
   * When the feature began to expect a message to each of `threads` it waits to message, and until when, so their
   * pylons stay up for it. Only a pylon that was up when the wait began is held.
   */
  awaited?(threads: readonly ThreadId[]): ReadonlyMap<ThreadId, AwaitWindow>;
  /** The thread was archived or deleted, so its pylon pauses. */
  closed?(thread: ThreadId): void;
  /** The thread's worker, its transcript or its status changed. */
  reconcile?(thread: ThreadId): void;
  /** What the feature counts among the thread's outputs. */
  outputs?(thread: ThreadId): Output[];
  /** A queued thread starts at `at`, in the transaction that creates it. Throws when it may not start. */
  startQueued?(thread: ThreadId, at: number): void;
  /** The archived threads whose pylon the feature has the planner wake for reading now (ArchiveFacts.readingUsage). */
  reading?(): readonly ThreadId[];
  /** What the usage module says of each of `threads`' archive beyond its row, which the planner reads. */
  facts?(threads: readonly Thread[]): ReadonlyMap<ThreadId, Pick<ArchiveFacts, "readingUsage" | "settleWaiting">>;
  /**
   * Why the feature keeps those of `threads` it still reads from the removal retention (retention.ts) gives each once
   * its week is up: an archived one's delete, or a deleted one's purge from the registry.
   */
  keeps?(threads: ReadonlyMap<ThreadId, Removal>): ReadonlyMap<ThreadId, string>;
}

interface AwaitWindow { from: number; until: number }

const byThread = { purge: "thread = $thread" } as const;
export const holding = {
  tables: {
    threads: {}, outputs: byThread, thread_attention: byThread, seen_marks: byThread,
    start_requests: { keptOnPurge: "a repeat of the request ID would start the thread again, and the pipeline would queue its item again" },
    aborted_conversations: { purge: "conversation = $conversation" }, thread_archives: byThread,
  },
  settings: ["backed-up-at", "retention-since"],
} as const satisfies Holding;

export function threadStore(db: Db, clock: () => number, nodes: Pick<NodeStore, "node" | "saveObservation" | "saveNodeState">,
  holdReleased: (thread: ThreadId, until: number) => boolean, initialPolicy: Pick<InstallPolicy, "ownerLeft">) {
  const { transaction, sql, deleteThreadRows, purgeThreadRows } = db;
  const { setting, setSetting } = db.hold(holding);
  let participants: readonly ThreadParticipant[] = [];
  /** Install policy for who may own an open thread, updated at start if control.json's people changed. */
  let policy: Pick<InstallPolicy, "ownerLeft"> = initialPolicy;
  const reconcile = (thread: ThreadId) => { for (const p of participants) p.reconcile?.(thread); };

  const threadRecord = (id: ThreadId) => sql("SELECT * FROM threads WHERE id = ?").get(id);
  const threadRowsByIds = (ids: readonly ThreadId[]) => ids.length === 0 ? [] : sql("SELECT * FROM threads WHERE id IN (SELECT value FROM json_each(?))").all(JSON.stringify(ids));
  const threadStatus = (id: ThreadId) => sql("SELECT status FROM threads WHERE id = ?").get(id)?.status as ThreadStatus | undefined;
  const humanActivity = (at: number, id: ThreadId) => sql("UPDATE threads SET last_human_activity_at = max(last_human_activity_at, ?) WHERE id = ?").run(at, id);
  const agentActivity = (at: number, id: ThreadId) => sql("UPDATE threads SET last_agent_activity_at = max(last_agent_activity_at, ?) WHERE id = ?").run(at, id);
  const recordReply = (at: number, id: ThreadId) => sql("UPDATE threads SET last_reply_at = max(coalesce(last_reply_at, 0) + 1, coalesce(seen_at, 0) + 1, ?) WHERE id = ?").run(at, id);

  const { upgradeFailedEvents, pylonFailureEvent, ...eventLog } = eventLogStore(db, clock, (thread) => (threadRecord(thread)?.project as string | undefined) ?? null);
  const { appendEvent } = eventLog;

  let sessionActivity: ReturnType<typeof sessionActivityStore>;
  const { addWorker, workerStops: stopsCut, workerFailed, launching, turnStarted, turnBeat, turnEnded, sessionEnded, pylonStopped, rewindTranscript, ...workerStore } = threadWorkerStore(db, {
    reconcile, updateAttention, appendEvent,
    endTurn: (thread, session, at) => sessionActivity.endTurn(thread, session, at),
    interruptTurn: (thread, session, at) => sessionActivity.interruptTurn(thread, session, at),
  });

  const {
    upgradePylons, insertPylon, threadOfPylon, threadsOfPylons, pylonFailed, bootHarnesses, unbootedThreads, turnCuts,
    unpurgeablePylons, isBootHeld, clearBootHoldForThread, finishDiskDeleteRecord, pylonsAmong, openPylonsOn,
    movePylonRecord, listedPylonRows, applyPylonWrite, ...pylons
  } = pylonStore(db, clock, nodes, {
    appendEvent, updateAttention, launching, reading: () => participants.flatMap((p) => p.reading?.() ?? []),
  });

  sessionActivity = sessionActivityStore(db, clock, {
    pylon: pylons.pylon, bootHarnesses, threadStatus, worker: workerStore.worker, typedByNexus: workerStore.typedByNexus,
    turnStarted, turnBeat, turnEnded, sessionEnded, humanActivity, agentActivity, recordReply, appendEvent, updateAttention,
  });

  const backedUpAt = (): number | null => {
    const at = setting("backed-up-at");
    return at === null ? null : Number(at);
  };

  function markSeen(id: ThreadId, unread: boolean, now = clock(), lastReplyAt?: number | null) {
    if (!unread && lastReplyAt === null) return;
    transaction(() => {
      // Through the reply the person saw, which is never past the newest one here, as markSeenBy marks anyone else.
      sql(`UPDATE threads SET seen_at = CASE WHEN $unread THEN last_reply_at - 1 ELSE max(coalesce(seen_at, 0),
        CASE WHEN $through IS NULL THEN max($now, coalesce(last_reply_at, 0)) ELSE min(coalesce(last_reply_at, 0), $through) END) END WHERE id = $id`)
        .run({ $unread: unread ? 1 : 0, $now: now, $through: lastReplyAt ?? null, $id: id });
      updateAttention(id);
    });
  }

  function saveStartKey(key: StartKey, thread: ThreadId) {
    sql("INSERT INTO start_requests (request_id, thread, body) VALUES (?, ?, ?)").run(key.requestId, thread, key.body);
  }

  const workerStops = (ids: readonly ThreadId[], state = turnCuts(ids)) => stopsCut(ids, state.cuts, state.harnesses);

  /** The threads of `rows` with what their sessions and the participants say, read in a few queries however many rows there are. */
  function withSessions(rows: readonly Row[]): Thread[] {
    if (rows.length === 0) return [];
    const threadIds = rows.map((r) => r.id as ThreadId);
    const ids = JSON.stringify(threadIds);
    const cutState = turnCuts(threadIds);
    const { live, waiting, dialogs } = sessionActivity.activityFor(ids, cutState.cuts);
    const archived = new Map(sql("SELECT * FROM thread_archives WHERE thread IN (SELECT value FROM json_each(?))").all(ids).map((r) => [r.thread as ThreadId, r]));
    const unbooted = unbootedThreads(ids);
    const backedUp = backedUpAt();
    const stops = workerStops(threadIds.filter((id) => !live.has(id)), cutState);
    const holds = [...participants.flatMap((p) => [...p.awaited?.(threadIds) ?? []]), ...workerStore.resumeHolds(threadIds), ...workerStore.handbackHolds(threadIds)];
    const now = clock();
    const threads = rows.map((row): Thread => {
      const thread = threadRow(row);
      const working = (live.get(thread.id)?.at ?? null) as number | null;
      const wait = waiting.get(thread.id);
      const leased = Math.max(working ?? -Infinity, dialogs.get(thread.id) ?? -Infinity);
      const starts = [thread.agentTurnRunning ? row.agent_turn_started_at : null, live.get(thread.id)?.since].filter((at): at is number => typeof at === "number");
      const archive = archived.get(thread.id);
      return {
        ...thread, working: thread.agentTurnRunning || working !== null,
        ...(working === null ? {} : { sessionTurnRunning: true }), ...(leased === -Infinity ? {} : { sessionActiveUntil: leased + sessionActivityTtlMs }),
        ...(wait === undefined ? {} : { sessionWaiting: true }),
        ...(typeof wait?.message === "string" ? { sessionWaitingMessage: wait.message } : {}),
        ...(starts.length === 0 ? {} : { workingSince: Math.min(...starts) }), ...stops.get(thread.id),
        ...(archive === undefined ? {} : archiveFacts(archive, backedUp)),
        ...(unbooted.has(thread.id) ? { awaitingFirstBoot: true } : {}),
        ...(policy.ownerLeft(thread.owner) ? { ownerLeft: true } : {}),
      };
    });
    const facts = participants.flatMap((p) => p.facts === undefined ? [] : [p.facts(threads)]);
    return threads.map((t) => withHold(Object.assign(t, ...facts.map((f) => f.get(t.id))), holds.flatMap(([id, hold]) => id === t.id ? [hold] : []), now));
  }

  /** `t` with the latest of `holds` that has not ended or been released, and began while its pylon was up. */
  function withHold(t: Thread, holds: readonly AwaitWindow[], now: number): Thread {
    const until = Math.max(...holds.filter((h) => h.until > now && !holdReleased(t.id, h.until) && desiredPhase(t, h.from) === "running").map((h) => h.until));
    return until === -Infinity ? t : { ...t, awaitedUntil: until };
  }

  /** What the thread's archive row says, and when the newest backup began, which only an archived thread's disk waits on. */
  function archiveFacts(r: Row, backedUp: number | null): Omit<ArchiveFacts, "readingUsage" | "settleWaiting"> {
    return {
      archivedAt: r.archived_at as number,
      ...(r.handback === null ? {} : { handback: r.handback as string }),
      ...(r.usage_unread === null ? {} : { usageUnread: r.usage_unread as string }),
      ...(r.usage_settled_at === null ? {} : { usageSettledAt: r.usage_settled_at as number }),
      ...(r.settle_failure === null ? {} : { settleFailure: { reason: r.settle_failure as string, at: r.settle_failed_at as number, count: r.settle_failures as number } }),
      ...(backedUp === null ? {} : { backedUpAt: backedUp }),
    };
  }

  /** The standing rules the thread was started with, which its first message composes with. */
  function standingRulesOf(id: ThreadId): StandingRulesStamp | null {
    const row = sql("SELECT standing_rules FROM threads WHERE id = ?").get(id);
    return row?.standing_rules == null ? null : json<StandingRulesStamp>(row.standing_rules);
  }
  const sendWithStandingRules = standingRulesSender({
    standingRulesOf,
    // The first message the harness took with the rules stays the one that carried them.
    standingRulesCarried(id, requestId) {
      sql("UPDATE threads SET standing_rules = json_set(standing_rules, '$.carriedBy', ?) WHERE id = ? AND json_extract(standing_rules, '$.carriedBy') IS NULL").run(requestId, id);
    },
  });

  function thread(id: ThreadId): Thread | undefined {
    const row = threadRecord(id);
    return row && withSessions([row])[0];
  }

  function attentions(threads: readonly ThreadId[]): ReadonlyMap<ThreadId, Attention> {
    return new Map(sql("SELECT thread, attention FROM thread_attention WHERE thread IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify(threads)).map((r) => [r.thread as ThreadId, (r.attention ?? null) as Attention]));
  }

  function updateAttention(id: ThreadId): void {
    const t = thread(id);
    if (t === undefined) return;
    const old = sql("SELECT * FROM thread_attention WHERE thread = ?").get(id);
    const p = pylons.pylon(t.pylonId);
    // An archived thread's pylon stays paused, so its failure waits for no one until an unarchive. A disk delete that
    // gave up still holds the disk, and the person is the only one who can free it.
    const deleteFailed = p?.failed != null && p.attempts.last?.job === "delete" && p.attempts.count >= maxAttempts;
    const failed = deleteFailed || t.status !== "archived" && (p?.failed != null || workerFailed(id));
    const attention = attentionOf({
      failed, parked: old?.parked === 1, lastReplyAt: t.lastReplyAt, seenAt: t.seenAt, working: t.working, waiting: t.sessionWaiting === true, needs: needs(t), limited: t.usageLimit !== undefined,
      bootHeld: isBootHeld(t.pylonId),
    });
    if ((old?.attention ?? null) === attention) return;
    sql("INSERT INTO thread_attention (thread, attention) VALUES (?, ?) ON CONFLICT(thread) DO UPDATE SET attention = excluded.attention").run(id, attention);
    appendEvent("attention.changed", id, { attention });
  }

  /**
   * Ends the handback of the thread's worker: lifts the fence with `notice` and archives the thread, with `handback`,
   * the fence's ID, in the archive. Answers false, changing nothing, for a worker not fenced by that fence.
   */
  function handBack(id: ThreadId, notice: NonNullable<Parameters<typeof workerStore.liftFence>[1]>, handback: string): boolean {
    return transaction(() => {
      if (workerStore.worker(id)?.handback?.fence !== handback || !workerStore.liftFence(id, notice)) return false;
      setThreadStatus(id, "archived");
      sql("UPDATE thread_archives SET handback = ? WHERE thread = ?").run(handback, id);
      return true;
    });
  }

  function setThreadStatus(id: ThreadId, status: ThreadStatus) {
    const row = sql("SELECT owner, status FROM threads WHERE id = ?").get(id);
    const owner = row?.owner as Person | undefined;
    // A delete removed what the thread ran with, so nothing opens or archives it again.
    if (row?.status === "deleted" && status !== "deleted") throw new Refusal("conflict", `thread ${id} is deleted`);
    if (isOpenStatus(status) && owner !== undefined && policy.ownerLeft(owner)) throw new Refusal("conflict", `thread ${id} cannot open: ${ownerLeftText(owner)}`);
    transaction(() => {
      sql("UPDATE threads SET status = $status, deleted_at = CASE WHEN $status = 'deleted' THEN coalesce(deleted_at, $at) END WHERE id = $id").run({ $status: status, $at: clock(), $id: id });
      if (status === "archived") sql("INSERT INTO thread_archives (thread, archived_at) VALUES (?, ?) ON CONFLICT(thread) DO NOTHING").run(id, clock());
      else sql("DELETE FROM thread_archives WHERE thread = ?").run(id);
      if (!isOpenStatus(status)) {
        // The thread's pylon pauses, so no turn of it runs and no dialog waits, and a pass may never tick it again to end a hold.
        sessionActivity.clearThread(id);
        clearBootHoldForThread(id);
        for (const p of participants) p.closed?.(id);
      }
      if (status === "deleted") {
        // The delete aborts the run, so nothing is left to retry, and the harness stops tracking the thread without a report.
        sql("UPDATE thread_attention SET parked = 0 WHERE thread = ?").run(id);
        deleteThreadRows(id);
      }
      reconcile(id);
      updateAttention(id);
    });
  }

  /**
   * Why each of the deleted `threads` cannot leave the registry yet, for what this store holds of it. Its pylon is not
   * gone while its node, as last observed, lists or routes it, or anything is left for the planner to settle, since only
   * a pylon the registry knows is ever deleted, so its disk would stay on its node for good. A node no longer in the
   * registry has nothing of it. A harness thread stays until its conversation's abort is recorded, which a start reads.
   */
  function unpurgeable(threads: readonly ThreadId[]): Map<ThreadId, string> {
    const kept = new Map<ThreadId, string>();
    if (threads.length === 0) return kept;
    const rows = sql(`SELECT t.id, t.conversation_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM workers w WHERE w.thread = t.id)
      AND t.conversation_id NOT IN (SELECT conversation FROM aborted_conversations) AS unaborted
      FROM threads t WHERE t.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(threads));
    const checkPylon: ThreadId[] = [];
    for (const r of rows) {
      const id = r.id as ThreadId;
      if (r.unaborted === 1) kept.set(id, "the abort of its harness conversation is not recorded yet");
      else checkPylon.push(id);
    }
    for (const [id, why] of unpurgeablePylons(checkPylon)) kept.set(id, why);
    return kept;
  }

  /** Why this store, or a participant, keeps each of `threads` from its removal, by the first that keeps it. */
  function keeps(threads: ReadonlyMap<ThreadId, Removal>): Map<ThreadId, string> {
    const kept = new Map<ThreadId, string>();
    const purges = [...threads].flatMap(([id, removal]) => removal === "purge" ? [id] : []);
    const reasons = [unpurgeable(purges), ...participants.flatMap((p) => p.keeps === undefined ? [] : [p.keeps(threads)])];
    for (const [id, why] of reasons.flatMap((r) => [...r])) if (!kept.has(id)) kept.set(id, why);
    return kept;
  }

  /**
   * What waits on the person for the thread. A review that asks about its holds has its question's need, which shows the
   * review too. A death Nexus left to the person waits only while it stands: a turn that started since ended it. Given
   * the thread rather than its ID, the participants read it from there.
   */
  function needs(of: ThreadId | Thread): Need[] {
    return needsOf([of]).get(typeof of === "string" ? of : of.id)!;
  }
  /** What waits on the person for each of `threads`, as needs() reads it, in one read of each feature for all of them. */
  function needsOf(threads: readonly (ThreadId | Thread)[]): Map<ThreadId, Need[]> {
    const ids = threads.map((of) => typeof of === "string" ? of : of.id);
    const loaded = new Map(threads.flatMap((of) => typeof of === "string" ? [] : [[of.id, of] as const]));
    const resumes = workerStore.workerResumes(ids);
    // Only a resume left to the person reads how the turn stopped, as each write that updates attention reads needs.
    const left = ids.filter((id) => resumes.get(id)?.state === "person");
    const stops = left.length === 0 ? new Map<ThreadId, WorkerStop>() : workerStops(left);
    const features = participants.flatMap((p) => p.needs === undefined ? [] : [p.needs(ids, loaded)]);
    return new Map(ids.map((thread) => {
      const resume = resumes.get(thread);
      const died = resume?.state === "person" && stops.get(thread)?.turnDied?.at === resume.turn;
      const all = [...features.flatMap((f) => f.get(thread) ?? []), ...died ? [{ kind: "resume" as const, why: resume.why, since: resume.turn }] : []];
      return [thread, all.filter((n) => n.kind !== "review" || !all.some((q) => q.kind === "question" && q.question.kind === "holds" && q.question.holds.review === n.review))];
    }));
  }

  /** Folds one of ingest's writes into the records. Each is an upsert, so applying it twice changes nothing. */
  function apply(write: RegistryWrite) {
    switch (write.record) {
      case "node":
        nodes.saveNodeState(write.node, write.state, write.capacity);
        return;
      case "output": {
        const thread = threadOfPylon(write.pylonId);
        if (thread !== undefined) sql("INSERT INTO outputs (thread, kind, ref) VALUES (?, ?, ?) ON CONFLICT DO NOTHING").run(thread, write.kind, write.ref);
        return;
      }
      case "activity": {
        const thread = threadOfPylon(write.pylonId);
        if (thread === undefined) return;
        if (write.human !== null) humanActivity(write.human, thread);
        if (write.agent !== null) agentActivity(write.agent, thread);
        return;
      }
      default:
        applyPylonWrite(write);
        return;
    }
  }

  return {
    ...workerStore,
    ...eventLog,
    ...pylons,
    eventReceipt: sessionActivity.eventReceipt,
    pruneSessions: sessionActivity.pruneSessions,
    reportSession: sessionActivity.reportSession,
    updateAttention,
    threadRecord,
    saveStartKey,
    /**
     * Registers the participants, which the recompute already asks. `readFailed` is handed each failed wake for reading
     * the upgrade takes off a pylon's attempts, for the usage hold to give up on.
     */
    start(registered: readonly ThreadParticipant[], readFailed: (thread: ThreadId, failure: FailedAttempt) => void) {
      participants = registered;
      transaction(() => {
        upgradePylons(readFailed);
        upgradeFailedEvents(pylonFailed);
      });
      sessionActivity.pruneSessions();
      // A release that computes attention differently, or a thread from before attention was stored, is right from the start.
      // A thread deleted before deletes cleared the parked flag kept it, and the harness no longer tracks it to report.
      transaction(() => {
        sql("UPDATE thread_attention SET parked = 0 WHERE thread IN (SELECT id FROM threads WHERE status = 'deleted')").run();
        for (const { id } of sql("SELECT id FROM threads").all()) updateAttention(id as ThreadId);
      });
    },
    attention: (id: ThreadId): Attention => (sql("SELECT attention FROM thread_attention WHERE thread = ?").get(id)?.attention ?? null) as Attention,
    /** The attention of each of `threads` that has one stored, in one read. */
    attentions,
    recordParked(id: ThreadId, parked: boolean) {
      // The harness reports each flip, but a process's first report for a thread may repeat what an earlier process stored.
      if (sql("SELECT parked FROM thread_attention WHERE thread = ?").get(id)?.parked === (parked ? 1 : 0)) return;
      transaction(() => {
        sql("INSERT INTO thread_attention (thread, parked) VALUES (?, ?) ON CONFLICT(thread) DO UPDATE SET parked = excluded.parked").run(id, parked ? 1 : 0);
        if (parked) appendEvent("thread.parked", id, {});
        updateAttention(id);
      });
    },
    needs,
    needsOf,
    agent: (t: Pick<Thread, "id" | "conversationId">): ThreadAgent => agentOf(t, workerStore.worker(t.id)),
    /**
     * Once the node no longer has the pylon, the disk took the Claude transcript and whatever failed on it. The thread's
     * transcript is read from the start again, keeping the stored entries, so the session's new file appends after them
     * rather than reading as a replaced one, and the pylon's failure and failed attempts are cleared, so an unarchive boots
     * it fresh.
     */
    finishDiskDelete(pylonId: PylonId) {
      transaction(() => {
        const thread = finishDiskDeleteRecord(pylonId);
        if (thread === undefined) return;
        rewindTranscript(thread);
        updateAttention(thread);
      });
    },
    /**
     * The archived threads whose disk outlives its hold for want of their usage: not settled, or settled no earlier
     * than the newest backup began, as diskKept in reconcile.ts reads them, oldest archive first.
     */
    keptArchives: (): Thread[] => withSessions(sql(`SELECT t.* FROM threads t JOIN thread_archives a ON a.thread = t.id
      WHERE t.status = 'archived' AND (a.usage_settled_at IS NULL OR a.usage_settled_at >= coalesce(?, a.usage_settled_at)) ORDER BY a.archived_at, t.id`).all(backedUpAt())),
    /**
     * Those of keptArchives no settle has read yet, oldest archive first. The cross join reads only the unsettled
     * archives, where a plan of SQLite's choosing may read every archived thread instead.
     */
    unsettledArchives: (): Thread[] => withSessions(sql(`SELECT t.* FROM thread_archives a CROSS JOIN threads t ON t.id = a.thread
      WHERE t.status = 'archived' AND a.usage_settled_at IS NULL ORDER BY a.archived_at, a.thread`).all()),
    archivedAt: (thread: ThreadId): number | undefined => sql("SELECT archived_at FROM thread_archives WHERE thread = ?").get(thread)?.archived_at as number | undefined,
    /**
     * The settle of the archive at `archive`, or of any with null, read its pylon's usage to the end at `at`, with a null
     * `failure`, which forgets the settles that failed, or failed for `failure`. A settled archive stays settled.
     */
    recordSettle(thread: ThreadId, failure: string | null, at: number, archive: number | null) {
      if (failure === null) sql("UPDATE thread_archives SET usage_settled_at = ?, settle_failures = 0, settle_failure = NULL, settle_failed_at = NULL, usage_unread = NULL WHERE thread = ? AND usage_settled_at IS NULL AND archived_at = coalesce(?, archived_at)").run(at, thread, archive);
      else sql("UPDATE thread_archives SET settle_failures = settle_failures + 1, settle_failure = ?, settle_failed_at = ? WHERE thread = ? AND usage_settled_at IS NULL AND usage_unread IS NULL AND archived_at = coalesce(?, archived_at)").run(failure, at, thread, archive);
    },
    /**
     * The archive's usage cannot be read, for `reason`, so its disk goes at the end of its hold with it unread, or can be
     * read again, with null. Its failed settles are forgotten, as no settle of it failed.
     */
    markUnread(thread: ThreadId, reason: string | null) {
      sql("UPDATE thread_archives SET usage_unread = ?, settle_failures = 0, settle_failure = NULL, settle_failed_at = NULL WHERE thread = ? AND usage_settled_at IS NULL AND usage_unread IS NOT ?")
        .run(reason, thread, reason);
    },
    /** The newest verified backup began at `at`. A backup older than one recorded changes nothing. */
    recordBackedUp(at: number) {
      if (at > (backedUpAt() ?? -Infinity)) setSetting("backed-up-at", String(at));
    },
    /**
     * The failure the thread's pylon holds: the newest thread.failed event whose cause is the pylon, which its `failed`
     * appended, since each new `failed` appends one. Null while the pylon has not failed, or once that event is pruned. A
     * worker's stall or failure appends one whose cause is the worker.
     */
    failure(thread: ThreadId): { event: number; at: number } | null {
      return pylonFailed(thread) === null ? null : pylonFailureEvent(thread);
    },
    /**
     * A thread and its pylon are created together, because a thread always has exactly one pylon. `worker` makes it a
     * worker, which with a `handoff` waits for its seed before it launches. A `queued` thread's queue record is
     * marked started in the same transaction, so a queued thread starts at most once, and so is a start's `key`, so a
     * repeat of its request ID finds the thread.
     */
    createThread(thread: Omit<Thread, "seenAt" | "lastReplyAt" | "standingRulesRevision"> & { standingRules?: StandingRulesStamp | undefined }, pylon: Omit<PylonRecord, "desired">,
      { worker, queued = false, key }: { worker?: { prompt: string; model?: string | undefined; harness?: HarnessId | undefined; handoff?: WorkerHandoff }; queued?: boolean; key?: StartKey | undefined } = {}) {
      if (pylon.pylonId !== thread.pylonId || pylon.thread !== thread.id) throw new Error(`pylon ${pylon.pylonId} does not belong to thread ${thread.id}`);
      transaction(() => {
        if (queued) for (const p of participants) p.startQueued?.(thread.id, thread.createdAt);
        sql(`INSERT INTO threads (id, title, project, status, conversation_id, started_by, owner, created_at,
          agent_turn_running, last_agent_activity_at, last_human_activity_at, placement, setup, standing_rules) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(thread.id, thread.title, thread.project, thread.status, thread.conversationId, thread.startedBy, thread.owner, thread.createdAt,
          thread.agentTurnRunning ? 1 : 0, thread.lastAgentActivityAt, thread.lastHumanActivityAt, thread.placement === undefined ? null : JSON.stringify(thread.placement),
          thread.setup === undefined ? null : JSON.stringify(thread.setup), thread.standingRules === undefined ? null : JSON.stringify(thread.standingRules));
        insertPylon(pylon);
        // Another agent's worker without a model runs its agent's default.
        if (worker !== undefined) {
          const harness = resolveWorkerHarness(worker.harness);
          addWorker(thread.id, worker.prompt, harness, bootWorkerDriver(harness, pylon.boot.harnesses).modelFor(worker.model), worker.handoff);
        }
        if (key !== undefined) saveStartKey(key, thread.id);
      });
    },
    standingRulesOf,
    sendWithStandingRules,
    startRequest(requestId: string): { thread: ThreadId; body: string } | undefined {
      const row = sql("SELECT thread, body FROM start_requests WHERE request_id = ?").get(requestId);
      return row === undefined ? undefined : { thread: row.thread as ThreadId, body: row.body as string };
    },
    /** The thread each of the request IDs started, in one read, leaving out a request that started none. */
    startedThreads: (requestIds: readonly string[]): Map<string, ThreadId> => new Map(sql("SELECT request_id, thread FROM start_requests WHERE request_id IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify(requestIds)).map((r) => [r.request_id as string, r.thread as ThreadId])),
    /**
     * The threads of `project` with any of the statuses, all of them by default, oldest first. `archivedSince` adds the
     * archived ones archived at or after it, and those whose usage is not read yet, whose disk may still wait on the person.
     */
    threads: (filter: { project?: ProjectId | undefined; status?: readonly ThreadStatus[] | undefined; archivedSince?: number | undefined } = {}) => withSessions(sql(`SELECT * FROM threads
      WHERE ($project IS NULL OR project = $project) AND (($statuses IS NULL OR status IN (SELECT value FROM json_each($statuses)))
        OR ($since IS NOT NULL AND status = 'archived' AND id IN (SELECT thread FROM thread_archives WHERE archived_at >= $since OR (usage_settled_at IS NULL AND usage_unread IS NULL))))
      ORDER BY created_at, id`)
      .all({ $project: filter.project ?? null, $statuses: filter.status === undefined ? null : JSON.stringify(filter.status), $since: filter.archivedSince ?? null })),
    /**
     * One page of the threads of `project` with any of the statuses that `match` takes, all of them by default, newest
     * first, with how many there are in all. `match` reads only a thread's ID, title and project, so only the page's
     * threads are read whole. A page past the last lists none, however far past.
     */
    newestThreads(filter: { project: ProjectId; status: readonly ThreadStatus[]; match?: (t: { id: ThreadId; title: string; project: ProjectId }) => boolean },
      page: { size: number; index: number }): { shown: Thread[]; total: number } {
      const statuses = JSON.stringify(filter.status);
      const from = page.size * page.index;
      if (filter.match === undefined) {
        const total = Number(sql("SELECT count(*) AS n FROM threads WHERE project = ? AND status IN (SELECT value FROM json_each(?))").get(filter.project, statuses)!.n);
        return { total, shown: from >= total ? [] : withSessions(sql(`SELECT * FROM threads WHERE project = ? AND status IN (SELECT value FROM json_each(?))
          ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`).all(filter.project, statuses, page.size, from)) };
      }
      const matched = sql("SELECT id, title, project FROM threads WHERE project = ? AND status IN (SELECT value FROM json_each(?)) ORDER BY created_at DESC, id DESC")
        .all(filter.project, statuses).filter((r) => filter.match!({ id: r.id as ThreadId, title: r.title as string, project: r.project as ProjectId }));
      const ids = JSON.stringify(matched.slice(from, from + page.size).map((r) => r.id));
      return { total: matched.length, shown: withSessions(sql(`SELECT * FROM threads WHERE id IN (SELECT value FROM json_each(?)) ORDER BY created_at DESC, id DESC`).all(ids)) };
    },
    /** How many archived and how many deleted threads each project has. */
    closedCounts(): Map<ProjectId, { archived: number; deleted: number }> {
      const counts = new Map<ProjectId, { archived: number; deleted: number }>();
      for (const r of sql("SELECT project, status, count(*) AS n FROM threads WHERE status IN ('archived', 'deleted') GROUP BY project, status").all()) {
        const of = counts.get(r.project as ProjectId) ?? counts.set(r.project as ProjectId, { archived: 0, deleted: 0 }).get(r.project as ProjectId)!;
        of[r.status as "archived" | "deleted"] = Number(r.n);
      }
      return counts;
    },
    thread,
    /** The threads with any of the statuses and started by `startedBy`, each as its row holds it, without what its sessions say. */
    storedThreads(filter: { status?: readonly ThreadStatus[]; startedBy?: string } = {}): StoredThread[] {
      return sql(`SELECT * FROM threads WHERE ($statuses IS NULL OR status IN (SELECT value FROM json_each($statuses))) AND ($startedBy IS NULL OR started_by = $startedBy)
        ORDER BY created_at, id`).all({ $statuses: filter.status === undefined ? null : JSON.stringify(filter.status), $startedBy: filter.startedBy ?? null }).map(threadRow);
    },
    threadStatus,
    /**
     * The threads whose agent is a harness conversation, as agent() decides: a conversation ID and no worker. A
     * deleted one is left out once its conversation's abort is recorded.
     */
    harnessThreads: (): StoredThread[] => sql(`SELECT * FROM threads t WHERE conversation_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM workers WHERE thread = t.id)
      AND (status <> 'deleted' OR conversation_id NOT IN (SELECT conversation FROM aborted_conversations)) ORDER BY created_at, id`).all().map(threadRow),
    recordAborted(conversationId: string) { sql("INSERT OR IGNORE INTO aborted_conversations (conversation) VALUES (?)").run(conversationId); },
    markSeen,
    /**
     * Marks the thread seen or unread for `person`: the owner's mark, or another person's own, which is never past the
     * newest reply, so the next reply is unread to them as recordReply keeps it for the owner.
     */
    markSeenBy(id: ThreadId, person: Person, unread: boolean, now = clock(), lastReplyAt?: number | null) {
      if (sql("SELECT owner FROM threads WHERE id = ?").get(id)?.owner === person) return markSeen(id, unread, now, lastReplyAt);
      if (!unread && lastReplyAt === null) return;
      sql(`INSERT INTO seen_marks (thread, person, seen_at) SELECT id, $person, CASE WHEN $unread THEN last_reply_at - 1 ELSE min(coalesce(last_reply_at, 0), $through) END FROM threads WHERE id = $id
        ON CONFLICT (thread, person) DO UPDATE SET seen_at = CASE WHEN $unread THEN excluded.seen_at ELSE max(coalesce(seen_at, 0), excluded.seen_at) END`)
        .run({ $id: id, $person: person, $unread: unread ? 1 : 0, $through: lastReplyAt ?? Number.MAX_SAFE_INTEGER });
    },
    /** What `person` has seen of each thread they do not own and have marked. */
    seenMarks(person: Person): ReadonlyMap<ThreadId, number | null> {
      return new Map(sql("SELECT thread, seen_at FROM seen_marks WHERE person = ?").all(person).map((r) => [r.thread as ThreadId, r.seen_at as number | null]));
    },
    // The timestamp also identifies a reply, including two events in one millisecond or a clock correction.
    recordReply(id: ThreadId, at: number) {
      transaction(() => { recordReply(at, id); appendEvent("thread.turn-ended", id, {}, at); updateAttention(id); });
    },
    setThreadStatus,
    handBack,
    /** Sets who may own an open thread, from the install policy, before any pass reads or reopens a thread. */
    admitOwners(next: Pick<InstallPolicy, "ownerLeft">) { policy = next; },
    /**
     * Removes the deleted thread from the registry: its rows of every table whose holding purges them (db.ts), and its
     * own row last, in one transaction. A thread that is not deleted is left as it is.
     */
    purgeThread(id: ThreadId) {
      transaction(() => {
        const row = threadRecord(id);
        if (row?.status !== "deleted") return;
        purgeThreadRows({ thread: id, pylon: pylonIdOf(id), conversation: row.conversation_id as string | null });
        sql("DELETE FROM threads WHERE id = ?").run(id);
      });
    },
    /**
     * Every archived and deleted thread as retention reads it (retention.ts), with why this store or a participant keeps
     * each from its removal, when retention began, and when the newest verified backup began.
     */
    retained(): { threads: RetainedThread[] } & Omit<RetentionClock, "now"> {
      const rows = sql(`SELECT t.id, t.status, t.last_human_activity_at, t.last_agent_activity_at, t.last_reply_at, t.deleted_at, a.archived_at
        FROM threads t LEFT JOIN thread_archives a ON a.thread = t.id WHERE t.status IN ('archived', 'deleted') ORDER BY t.created_at, t.id`).all();
      const kept = keeps(new Map(rows.map((r) => [r.id as ThreadId, removalOf[r.status as RetainedThread["status"]]])));
      const since = setting("retention-since");
      return {
        threads: rows.map((r): RetainedThread => {
          const thread = { id: r.id as ThreadId, kept: kept.get(r.id as ThreadId) ?? null };
          return r.status === "archived"
            ? { ...thread, status: "archived", archivedAt: r.archived_at as number | null, lastHumanActivityAt: r.last_human_activity_at as number, lastAgentActivityAt: r.last_agent_activity_at as number, lastReplyAt: r.last_reply_at as number | null }
            : { ...thread, status: "deleted", deletedAt: r.deleted_at as number | null };
        }),
        since: since === null ? null : Number(since),
        backedUpAt: backedUpAt(),
      };
    },
    /** Timestamps only move forward, so a late or repeated report cannot make a thread look idle sooner. */
    recordActivity(id: ThreadId, activity: { human?: number; agent?: number; agentTurnRunning?: boolean }) {
      transaction(() => {
        if (activity.human !== undefined) humanActivity(activity.human, id);
        if (activity.agent !== undefined) agentActivity(activity.agent, id);
        // The harness reports its last activity as the moment the turn flipped. A turn that keeps running keeps its
        // start, and a turn that ends forgets it.
        if (activity.agentTurnRunning !== undefined) {
          sql(`UPDATE threads SET agent_turn_running = $running,
            agent_turn_started_at = CASE WHEN $running = 0 THEN NULL WHEN agent_turn_running = 1 THEN agent_turn_started_at ELSE $start END WHERE id = $id`)
            .run({ $running: activity.agentTurnRunning ? 1 : 0, $start: activity.agent ?? clock(), $id: id });
        }
        updateAttention(id);
      });
    },
    /** The node's pylons, each with its thread as thread() reads it, in a few reads however many there are. */
    pylonsWithThreadsOn(node: NodeName): { pylon: StoredPylon; thread: Thread }[] {
      const list = pylons.pylonsOn(node);
      if (list.length === 0) return [];
      const threads = new Map(withSessions(threadRowsByIds(list.map((p) => p.thread))).map((t) => [t.id, t]));
      return list.map((pylon) => ({ pylon, thread: threads.get(pylon.thread)! }));
    },
    /**
     * The node's pylons that are up or may come up, each with its thread as thread() reads it: those of its open
     * threads, of the archived threads a feature reads now, and the ones among `ids`, such as those the node reports.
     * Reads only those, however many pylons the node ever had.
     */
    pylonsWithThreadsAmong(node: NodeName, ids: readonly PylonId[]): { pylon: StoredPylon; thread: Thread }[] {
      const list = pylonsAmong(node, ids);
      if (list.length === 0) return [];
      const threads = new Map(withSessions(threadRowsByIds(list.map((p) => p.thread))).map((t) => [t.id, t]));
      return list.map((pylon) => ({ pylon, thread: threads.get(pylon.thread)! }));
    },
    /**
     * The node's pylon of each thread a participant holds up now (`awaitedUntil`), with its thread as thread() reads it,
     * reading only those threads. Only an open thread's pylon is up for a hold to keep.
     */
    pylonsWithHeldThreadsOn(node: NodeName): { pylon: StoredPylon; thread: Thread }[] {
      const open = openPylonsOn(node);
      if (open.length === 0) return [];
      const byThread = new Map(open.map((p) => [p.thread, p]));
      const now = clock();
      const ids = open.map((p) => p.thread);
      const held = [...new Set([...participants.flatMap((p) => [...p.awaited?.(ids) ?? []]), ...workerStore.resumeHolds(ids), ...workerStore.handbackHolds(ids)].flatMap(([id, hold]) => hold.until > now ? [id] : []))];
      if (held.length === 0) return [];
      return withSessions(threadRowsByIds(held)).flatMap((thread) => thread.awaitedUntil === undefined ? [] : [{ pylon: byThread.get(thread.id)!, thread }]);
    },
    /**
     * Moves a failed pylon to another node and clears its failure as retryPylon does, with its thread's new placement and
     * setup, in one transaction. False when the pylon is not failed on `from`.
     */
    movePylon(pylonId: PylonId, from: NodeName, to: Pick<StoredPylon, "node" | "firstBoot" | "live" | "liveHash"> & { placement: Placement; setup: ThreadSetup }): boolean {
      return transaction(() => {
        const thread = movePylonRecord(pylonId, from, to);
        if (thread === undefined) return false;
        sql("UPDATE threads SET placement = ?, setup = ? WHERE id = ?").run(JSON.stringify(to.placement), JSON.stringify(to.setup), thread);
        updateAttention(thread);
        return true;
      });
    },
    outputs(thread: ThreadId): Output[] {
      return [
        ...(sql("SELECT * FROM outputs WHERE thread = ? ORDER BY kind, ref").all(thread) as Row[]).map((r): Output => ({ thread, kind: r.kind as Output["kind"], ref: r.ref as string })),
        ...participants.flatMap((p) => p.outputs?.(thread) ?? []),
      ];
    },
    /** What a list row shows of each pylon and its thread, in one query that leaves the boot and live specs unread. */
    listedPylons(pylons: readonly PylonId[]): Map<PylonId, ListedPylon> {
      const rows = listedPylonRows(pylons);
      if (rows.size === 0) return new Map();
      const atts = attentions([...rows.values()].map((r) => r.thread));
      return new Map([...rows].map(([id, r]) => [id, { node: r.node, failed: r.failed, job: r.job, attention: atts.get(r.thread) ?? null }]));
    },
    /**
     * Stores the node's new observation together with the writes ingest derived from it. One transaction,
     * because ingest diffs the next event against this observation: a crash between the two would lose the writes.
     * The observation is null when the event left it as it was.
     */
    ingested(observation: NodeObservation | null, writes: readonly RegistryWrite[]) {
      if (observation === null && writes.length === 0) return;
      transaction(() => {
        if (observation !== null) nodes.saveObservation(observation, clock());
        for (const write of writes) apply(write);
        // A stopped pylon runs no turn, and its sessions ended without the hook that says so. Every event lists each
        // stopped pylon of the node, so one query finds those whose thread still records a turn or a dialog's lease.
        const stopped = (observation?.pylons ?? []).flatMap((p) => p.phase === "stopped" ? [p.pylonId] : []);
        const stoppedThreads = threadsOfPylons(stopped);
        if (stoppedThreads.length === 0) return;
        const unendedWorkers = sql(`SELECT thread FROM workers WHERE thread IN (SELECT value FROM json_each(?)) AND ${turnUnended}`)
          .all(JSON.stringify(stoppedThreads)).map((r) => r.thread as ThreadId);
        const unsettled = new Set([...unendedWorkers, ...sessionActivity.activeAmong(stoppedThreads)]);
        for (const thread of unsettled) {
          pylonStopped(thread);
          if (sessionActivity.clearForStoppedPylon(thread)) updateAttention(thread);
        }
      });
    },
    apply,
  };
}
