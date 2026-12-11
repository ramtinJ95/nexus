/**
 * Session activity, per-session ordering cursors, and node event receipts.
 */
import { maxActiveSessions, sessionActivityTtlMs } from "./events.ts";
import { json, type Db, type Holding, type Row } from "./db.ts";
import { isOpenStatus } from "./reconcile.ts";
import type { NodeName, PylonId, ThreadId } from "../foundation/ids.ts";
import { pylonEventSchema, type ReportedEvent } from "../protocol/observations.ts";
import type { HarnessDefinitions } from "../protocol/harnesses.ts";
import { bootWorkerDriver } from "./worker-driver.ts";
import type { ThreadWorker } from "./thread-worker.ts";
import type { AppendEvent } from "./event-log.ts";
import type { StoredPylon } from "./pylon-store.ts";
import type { ThreadStatus } from "../contract/threads.ts";

const deleted = { deletedWithThread: true } as const;
const byThread = { purge: "thread = $thread" } as const;
export const holding = {
  tables: {
    event_receipts: {}, session_activity: byThread, session_order: deleted, session_order_floor: deleted,
  },
} as const satisfies Holding;

export interface SessionActivityDeps {
  pylon(id: PylonId): StoredPylon | undefined;
  bootHarnesses(thread: ThreadId): HarnessDefinitions | undefined;
  threadStatus(id: ThreadId): ThreadStatus | undefined;
  worker(thread: ThreadId): ThreadWorker | undefined;
  typedByNexus(thread: ThreadId, sha256: string): boolean;
  turnStarted(thread: ThreadId, session: string, at: number, named: boolean): void;
  turnBeat(thread: ThreadId, session: string, at: number): void;
  turnEnded(thread: ThreadId, session: string, at: number): void;
  sessionEnded(thread: ThreadId, session: string, at: number): void;
  humanActivity(at: number, id: ThreadId): void;
  agentActivity(at: number, id: ThreadId): void;
  recordReply(at: number, id: ThreadId): void;
  appendEvent: AppendEvent;
  updateAttention(id: ThreadId): void;
}

export function sessionActivityStore(db: Db, clock: () => number, deps: SessionActivityDeps) {
  const { transaction, sql } = db;
  db.hold(holding);

  /** The highest journal sequence applied from the node, or null before its first. */
  function eventReceipt(node: NodeName): number | null {
    const receipt = sql("SELECT sequence FROM event_receipts WHERE node = ?").get(node);
    return receipt === undefined ? null : Number(receipt.sequence);
  }

  function pruneSessions() {
    transaction(() => {
      const expired = sql("DELETE FROM session_activity WHERE state = 'session.turn-started' AND updated_at <= ? RETURNING thread").all(clock() - sessionActivityTtlMs);
      for (const thread of new Set(expired.map((r) => r.thread as ThreadId))) deps.updateAttention(thread);
    });
  }

  return {
    eventReceipt,
    pruneSessions,
    /** Reads live turns, waiting sessions, and dialog leases for `idsJson`, cutting off turns from before each pylon's stop. */
    activityFor(idsJson: string, cuts: ReadonlyMap<ThreadId, number>): {
      live: Map<ThreadId, Row>;
      waiting: Map<ThreadId, Row>;
      dialogs: Map<ThreadId, number>;
    } {
      // A turn its pylon stopped under no longer runs, though no report of its end came.
      const live = new Map(sql(`SELECT a.thread, max(a.updated_at) AS at, min(a.started_at) AS since, max(o.at) AS heard FROM session_activity a
        LEFT JOIN session_order o ON o.thread = a.thread AND o.session = a.session
        WHERE a.thread IN (SELECT value FROM json_each(?)) AND a.state = 'session.turn-started' AND a.updated_at > ? GROUP BY a.thread`)
        .all(idsJson, clock() - sessionActivityTtlMs).flatMap((r) => ((r.heard as number | null) ?? -Infinity) < (cuts.get(r.thread as ThreadId) ?? -Infinity) ? [] : [[r.thread as ThreadId, r] as const]));
      const waiting = new Map(sql(`SELECT thread, message FROM (SELECT thread, message, row_number() OVER (PARTITION BY thread ORDER BY updated_at DESC, rowid DESC) AS n
        FROM session_activity WHERE thread IN (SELECT value FROM json_each(?)) AND state = 'session.waiting') WHERE n = 1`).all(idsJson).map((r) => [r.thread as ThreadId, r]));
      // A dialog that opened during a turn keeps the turn's lease from when it opened: Claude Code answers some itself, as
      // when its safety check refuses a command, and works on with no report until its next heartbeat is due. Without the
      // lease the idle rules paused the pylon under such a turn. A wait that follows a turn's end, as the cap's, has none.
      const dialogs = new Map(sql(`SELECT a.thread, max(a.updated_at) AS at, max(o.at) AS heard FROM session_activity a
        LEFT JOIN session_order o ON o.thread = a.thread AND o.session = a.session
        WHERE a.thread IN (SELECT value FROM json_each(?)) AND a.state = 'session.waiting' AND a.started_at IS NOT NULL AND a.updated_at > ? GROUP BY a.thread`)
        .all(idsJson, clock() - sessionActivityTtlMs).flatMap((r) => ((r.heard as number | null) ?? -Infinity) < (cuts.get(r.thread as ThreadId) ?? -Infinity) ? [] : [[r.thread as ThreadId, r.at as number] as const]));
      return { live, waiting, dialogs };
    },
    endTurn(thread: ThreadId, session: string, at: number) {
      sql("DELETE FROM session_activity WHERE thread = ? AND session = ? AND state = 'session.turn-started' AND EXISTS (SELECT 1 FROM session_order o WHERE o.thread = ? AND o.session = ? AND o.at <= ?)")
        .run(thread, session, thread, session, at);
      // A dialog that waited under the ended turn keeps waiting, without the turn's lease.
      sql("UPDATE session_activity SET started_at = NULL WHERE thread = ? AND session = ? AND state = 'session.waiting' AND EXISTS (SELECT 1 FROM session_order o WHERE o.thread = ? AND o.session = ? AND o.at <= ?)")
        .run(thread, session, thread, session, at);
    },
    interruptTurn(thread: ThreadId, session: string, at: number) {
      sql("DELETE FROM session_activity WHERE thread = ? AND session = ?").run(thread, session);
      // The session's order takes the end as a report at the interrupt, so a late heartbeat of the turn does not revive it.
      sql("UPDATE session_order SET kind = 'session.turn-ended', event_ids = CASE WHEN at < ? THEN NULL ELSE event_ids END, at = max(at, ?) WHERE thread = ? AND session = ?")
        .run(at, at, thread, session);
      deps.recordReply(clock(), thread);
    },
    clearThread(thread: ThreadId) {
      sql("DELETE FROM session_activity WHERE thread = ?").run(thread);
    },
    /** Those of `threads` that still record a running turn or a dialog lease. */
    activeAmong: (threads: readonly ThreadId[]): ThreadId[] => threads.length === 0 ? [] : sql(`SELECT DISTINCT thread FROM session_activity
      WHERE thread IN (SELECT value FROM json_each(?)) AND (state = 'session.turn-started' OR (state = 'session.waiting' AND started_at IS NOT NULL))`)
      .all(JSON.stringify(threads)).map((r) => r.thread as ThreadId),
    /** Clears running turns and dialog leases for a thread whose pylon stopped, returning whether a running turn cleared. */
    clearForStoppedPylon(thread: ThreadId): boolean {
      const cleared = sql("DELETE FROM session_activity WHERE thread = ? AND state = 'session.turn-started' RETURNING thread").all(thread).length > 0;
      // A dialog that waited under such a turn keeps waiting, without the turn's lease, also once the pylon runs again.
      sql("UPDATE session_activity SET started_at = NULL WHERE thread = ? AND state = 'session.waiting' AND started_at IS NOT NULL").run(thread);
      return cleared;
    },
    reportSession(node: NodeName, report: ReportedEvent) {
      const event = pylonEventSchema.parse(report.event);
      const stored = deps.pylon(report.pylon);
      if (stored === undefined || stored.node !== node) return;
      const thread = stored.thread;
      transaction(() => {
        const receipt = eventReceipt(node);
        if (receipt !== null && receipt >= report.sequence) return;
        sql("INSERT INTO event_receipts VALUES (?, ?) ON CONFLICT(node) DO UPDATE SET sequence = excluded.sequence").run(node, report.sequence);
        pruneSessions();
        const session = event.session ?? "default";
        const status = deps.threadStatus(thread);
        if (status !== undefined && !isOpenStatus(status)) return;
        const at = event.at ?? report.time;
        const previous = sql("SELECT at, kind, event_ids FROM session_order WHERE thread = ? AND session = ?").get(thread, session);
        const previousIds = previous?.event_ids == null ? [] : json<string[]>(previous.event_ids);
        const floor = sql("SELECT at FROM session_order_floor WHERE thread = ?").get(thread)?.at as number | undefined;
        if (previous !== undefined) {
          if (at < Number(previous.at)) return;
          // The pylon's outbox sends an event again when its acknowledgement was lost, under the ID it was applied with.
          if (event.id !== undefined && at === previous.at && previousIds.includes(event.id)) return;
          // At one stamp a heartbeat may be older than the dialog or end reported before it, and the next one comes anyway.
          // A turn's start is a prompt, which follows a dialog the person answered, but may be the ended turn's own.
          if (at === previous.at && event.kind === "session.heartbeat" && previous.kind !== "session.turn-started" && previous.kind !== "session.heartbeat") return;
          if (at === previous.at && event.kind === "session.turn-started" && (previous.kind === "session.turn-ended" || previous.kind === "session.ended")) return;
        } else if (floor !== undefined && at <= floor) return;
        const current = sql("SELECT state, started_at FROM session_activity WHERE thread = ? AND session = ?").get(thread, session);
        // A heartbeat of a turn the order still has running revives the turn's row, which a gap in the node's link longer
        // than sessionActivityTtlMs pruned, so a turn that ran through the gap does not read as idle when its reports come.
        const open = previous?.kind === "session.turn-started" || previous?.kind === "session.heartbeat";
        if (event.kind === "session.heartbeat" && current?.state !== "session.turn-started" && current?.state !== "session.waiting" && !open) return;
        if (event.kind === "session.heartbeat") deps.turnBeat(thread, session, at);
        if (event.kind === "session.turn-ended") deps.turnEnded(thread, session, at);
        if (event.kind === "session.turn-started") {
          deps.turnStarted(thread, session, at, event.session !== undefined);
          // A prompt submitted in any of the pylon's Claudes is the person's, at the time the hook stamped it but never
          // later than now, unless Nexus typed it or launched the worker with it. An image from before hashes no prompt,
          // so its turns count for nobody. An ACP worker has no terminal: its bridge takes prompts from Nexus's sends alone.
          const worker = deps.worker(thread);
          const bootHarnesses = worker === undefined ? undefined : deps.bootHarnesses(thread);
          const nonTerminal = worker !== undefined && worker.session === event.session && !bootWorkerDriver(worker.harness, bootHarnesses).hasTerminalInput;
          if (event.promptSha256 !== undefined && !nonTerminal && !deps.typedByNexus(thread, event.promptSha256)) deps.humanActivity(Math.min(at, clock()), thread);
        }
        // Only reports at the cursor's own stamp can still be resent and pass the stamp checks, so only their IDs are kept.
        const ids = [...(previous !== undefined && at === previous.at ? previousIds : []), ...(event.id === undefined ? [] : [event.id])];
        sql("INSERT INTO session_order (thread, session, at, kind, event_ids) VALUES (?, ?, ?, ?, ?) ON CONFLICT(thread, session) DO UPDATE SET at = excluded.at, kind = excluded.kind, event_ids = excluded.event_ids")
          .run(thread, session, at, event.kind, ids.length === 0 ? null : JSON.stringify(ids));
        // Keep tombstones after activity rows end, with a floor guarding reports older than evicted cursors.
        const evicted = sql("DELETE FROM session_order WHERE thread = ? AND session NOT IN (SELECT session FROM session_order WHERE thread = ? ORDER BY at DESC, rowid DESC LIMIT ?) RETURNING at")
          .all(thread, thread, maxActiveSessions * 2);
        if (evicted.length > 0) sql("INSERT INTO session_order_floor VALUES (?, ?) ON CONFLICT(thread) DO UPDATE SET at = max(at, excluded.at)").run(thread, Math.max(...evicted.map((r) => Number(r.at))));
        // The session's order outlives its activity, which a long command without a heartbeat outlasts.
        if (event.kind === "session.ended" && (previous?.kind === "session.turn-started" || previous?.kind === "session.heartbeat")) deps.sessionEnded(thread, session, at);
        if (event.kind === "session.ended" || event.kind === "session.turn-ended") {
          sql("DELETE FROM session_activity WHERE thread = ? AND session = ?").run(thread, session);
        } else {
          // A heartbeat keeps a running turn's start and starts a new turn for a waiting session. A wait keeps the start
          // of the turn it interrupts, which marks it as a dialog under a turn, whose lease it keeps (withSessions).
          const startedAt = event.kind === "session.waiting" ? (current?.state === "session.turn-started" || current?.state === "session.waiting" ? current.started_at as number | null : null)
            : event.kind === "session.heartbeat" && current?.state === "session.turn-started" ? current.started_at as number | null
            : clock();
          sql(`INSERT INTO session_activity (thread, session, state, updated_at, started_at, message) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(thread, session) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at, started_at = excluded.started_at, message = excluded.message`)
            .run(thread, session, event.kind === "session.heartbeat" ? "session.turn-started" : event.kind, clock(), startedAt, event.kind === "session.waiting" ? event.message ?? null : null);
          sql("DELETE FROM session_activity WHERE thread = ? AND session NOT IN (SELECT session FROM session_activity WHERE thread = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?)").run(thread, thread, maxActiveSessions);
        }
        if (event.kind !== "session.waiting") deps.agentActivity(clock(), thread);
        // A side session that finishes while the Claude worker's own session still has a turn is no reply, so the thread
        // never waits on the person while the builder works. Any other session's turn end is one, as Claude gives the
        // worker's terminal a new session after /clear and a person may run Claude by hand after a failed launch.
        const own = deps.worker(thread)?.session ?? null;
        const side = own !== null && own !== session
          && sql("SELECT 1 FROM session_activity WHERE thread = ? AND session = ? AND (state = 'session.waiting' OR updated_at > ?)").get(thread, own, clock() - sessionActivityTtlMs) !== undefined;
        if (event.kind === "session.turn-ended" && !side) deps.recordReply(clock(), thread);
        deps.appendEvent(event.kind, thread, { at, ...(event.session === undefined ? {} : { session: event.session }), ...(event.message === undefined ? {} : { message: event.message }) });
        deps.updateAttention(thread);
      });
    },
  };
}
