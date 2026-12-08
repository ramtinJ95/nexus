/**
 * The Claude worker of a Claude worker thread: its launch's state, the latest turn of its sessions and that turn's
 * death, Nexus resuming a turn that died, its transcript as read so far, what stopped its latest turn, and the
 * messages typed into it. The thread store makes it, and hands it the thread's reconcile, attention and turn.
 */
import { inlinePromptChars, messageFile, messagePointer, promptFile, promptPointer } from "../protocol/commands.ts";
import { claudeLaunchesDir } from "../../images/pylon/nexus-contract.ts";
import { createHash } from "node:crypto";
import { claudeTurn } from "../../images/pylon/nexus-contract.ts";
import type { ThreadId } from "../ids.ts";
import type { HarnessId } from "../protocol/harnesses.ts";
import type { Sender } from "./agent-protocol.ts";
import { errorStop, storedEntry, transcriptStart, type WorkerEntry, type TranscriptCursor } from "./claude-transcript.ts";
import { githubRepo } from "./github.ts";
import { maxEntries } from "../contract/streams.ts";
import { json, jsonOrNull, type Db, type Holding, type Row } from "./db.ts";
import type { EventKind } from "./events.ts";
import type { Handoff } from "../contract/handoff.ts";

/**
 * What a handoff's worker keeps of its start: where it came from, the git state its seed applies, the conversation if
 * one moves, and the session its launch opens, picked at the start (handoff.ts handoffSession). `seeded` is where the
 * first file its seed wrote ends, once applied, and null before and for a handoff of the checkout alone. The
 * conversation's reader and the usage counter read Claude Code's transcript from there, and the usage counter reads
 * Pi's session file from there, so the turns and model calls another machine made are not the thread's own.
 */
export interface WorkerHandoff extends Handoff { session: string; seeded: TranscriptCursor | null }

export type ClaudeWorkerState = "seeding" | "pending" | "starting" | "started" | "stalled" | "failed";

/**
 * The states each state moves to. A handoff's worker is seeding until its pylon has applied the seed, and no launch
 * is sent for it before. A worker is pending until its pylon runs, starting from when the launch is first
 * sent until the probe answers, as it stays while the launch is sent again, and then started, stalled when the launch
 * did not reach a turn, or failed. A turn of the launch's session starts a worker that is not pending. A started worker
 * neither stalls nor fails, since a launch that answers after its session's turn started has not failed.
 */
export const claudeMoves = {
  seeding: ["pending"],
  pending: ["starting"],
  starting: ["starting", "started", "stalled", "failed"],
  started: ["started"],
  stalled: ["started"],
  failed: ["started"],
} as const satisfies Record<ClaudeWorkerState, readonly ClaudeWorkerState[]>;

const canMove = (from: ClaudeWorkerState, to: ClaudeWorkerState) => (claudeMoves[from] as readonly ClaudeWorkerState[]).includes(to);
const startable = (Object.keys(claudeMoves) as ClaudeWorkerState[]).filter((s) => canMove(s, "started"));

/** A move of the worker. Starting names the session its launch opens. A stall or failure says why, which its thread.failed event says too. */
export type ClaudeMove = { to: "pending" } | { to: "starting"; session: string } | { to: "started"; at?: number } | { to: "stalled" | "failed"; message: string };

/**
 * A Claude worker thread's worker. `session` is the Claude Code session its launch opened, null until the launch names
 * one. `handoff` is what a handoff's start gave it, with the session its launch will open, and absent for any other.
 */
export type ClaudeWorker = { harness: HarnessId; prompt: string; model: string | null; session: string | null; handoff?: WorkerHandoff } & (
  | { state: "seeding" | "pending" | "starting" | "started"; message?: undefined }
  | { state: "stalled" | "failed"; message: string });

/** What stopped the worker's latest turn, when no turn of a session runs since. */
export interface ClaudeStop {
  /** Its session stopped on its usage limit. `resetsAt` is null when Claude Code did not say when the limit resets. */
  usageLimit?: { stoppedAt: number; resetsAt: number | null };
  /**
   * Its session ended during it, or it ended on a model error that was not its usage limit. `at` is when, by the
   * pylon's clock, and `reason` says which, with the error's text for a model error.
   */
  turnDied?: { at: number; cause: "session-ended" | "model-error"; reason: string };
}

/**
 * Nexus resuming a Claude worker whose turn died (resume.ts). `turn` is the `turnDied.at` of the turn it answers, and
 * `count` the resumes in a row that turn makes. `from` is when Nexus began to wait on that death, which its pylon's hold
 * counts from. A resume `waiting` goes at `due`, one `sending` is saved before it is first sent at `since`, and one
 * `resumed` went at `at`. A death the person wrote to the thread after is `answered`, as Nexus found at `at`, and gets
 * no resume. `since` and `at` start again while the thread's node is offline. A death Nexus does not resume waits on the person, which makes
 * the attention `died` while that death stands, and `why` says why in a line: the last resume in a row was used, the
 * death is over an hour old, a resume or the person's message started no turn, or the session took no resume.
 */
export type ClaudeResume =
  | { state: "waiting"; turn: number; count: number; from: number; due: number }
  | { state: "sending"; turn: number; count: number; from: number; since: number }
  | { state: "resumed" | "answered"; turn: number; count: number; from: number; at: number }
  /** `review` marks a death left to the person only because the builder's review waits on them, which is judged again once the review moves on. */
  | { state: "person"; turn: number; count: number; why: string; review?: true };

/** A resume types a prompt, whose turn starts at once whatever the model does, so a resume that starts none in this long has a fault of its own. */
export const resumeStartMs = 10 * 60_000;
/** How far the clocks of a pylon, its host and the control plane may disagree, as a boot and a launch are stamped by the last two and turns by the first. */
export const clockSkewMs = 60_000;

/**
 * When the resume began to wait, and until when its pylon stays up for it: through its wait and the time its resume, or
 * the person's message, has to start a turn. A pylon paused while it waits would lose the background jobs the resumed
 * turn goes on with. Null for a record that waits on nothing. A record an older release saved has no `from`, and its
 * death is when the wait began.
 */
export function resumeHold(r: ClaudeResume): { from: number; until: number } | null {
  if (r.state === "person") return null;
  const from = r.from ?? r.turn;
  switch (r.state) {
    case "waiting": return { from, until: r.due + resumeStartMs };
    case "sending": return { from, until: r.since + resumeStartMs };
    case "resumed": case "answered": return { from, until: r.at + resumeStartMs };
  }
}

/** Where the reader of a Claude worker's transcript is in its session's file, how many entries it dropped to keep maxEntries, and when it last read. */
interface ClaudeTranscript { session: string; cursor: TranscriptCursor; dropped: number; readAt: number }
/** What one read of a Claude worker's transcript found, from `from` to `cursor`. `reset` says the file was replaced, so `entries` start it over. */
interface ClaudeRead { session: string; from: TranscriptCursor; entries: readonly WorkerEntry[]; cursor: TranscriptCursor; reset: boolean; readAt: number }
/**
 * A message typed into a Claude worker, by its request ID. It is `sending` from before the probe is asked until the
 * probe answers, so a send whose answer was lost, which may have typed some of it, is not typed again. A thread keeps
 * every request ID until it is deleted, since a forgotten ID would be typed again on a resend however late it comes.
 */
type ClaudeMessage = { state: "sending" } | { state: "sent"; result: ClaudeSent };
/** Who typed a message into a Claude worker: the person, a Nexus sender, or `unknown` for a send recorded before senders were. */
type ClaudeMessageSender = Sender | "person" | "unknown";
/** What a send to a Claude worker answers, and answers again for a resend of its request ID. */
export interface ClaudeSent { session: string; outcome: "sent" | "queued"; resumed: boolean }

const deleted = { deletedWithThread: true } as const;
/** A worker whose latest turn neither ended nor died, as SQL over workers' columns. A stop of its pylon kills that turn. */
export const turnUnended = "turn_at IS NOT NULL AND coalesce(turn_ended_at, -1) < turn_at AND coalesce(died_at, -1) < turn_at";
export const holding = {
  tables: { workers: { purge: "thread = $thread" }, worker_transcripts: deleted, worker_entries: deleted, worker_messages: deleted, worker_senders: deleted },
} as const satisfies Holding;

export interface ClaudeWorkerThread {
  reconcile(thread: ThreadId): void;
  updateAttention(thread: ThreadId): void;
  appendEvent(kind: EventKind, thread: ThreadId, payload: Record<string, unknown>): unknown;
  /** Ends the turn of `session` that started no later than `at`, by the pylon's clock, as its session's hook would. */
  endTurn(thread: ThreadId, session: string, at: number): void;
  /** Ends the latest turn, of `session`, which the person interrupted at `at`, by the pylon's clock, as its session's Stop hook would. */
  interruptTurn(thread: ThreadId, session: string, at: number): void;
}

/**
 * The SHA-256 of a text Nexus typed into a Claude, as worker_senders keeps it. The pylon's UserPromptSubmit hook sends
 * the same hash of each prompt, so a prompt is Nexus's only when the two match.
 */
export const textSha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
/** What the probe types for `text` into `session`: the text, or the pointer to the file a message too long to type goes in. */
export const typedForm = (session: string, text: string): string =>
  text.length <= inlinePromptChars ? text : messagePointer(messageFile(`${claudeLaunchesDir}/${session}`, textSha256(text)), text.length);

export function claudeWorkerStore(db: Db, on: ClaudeWorkerThread) {
  const { transaction, sql } = db;
  db.hold(holding);

  function claudeWorker(thread: ThreadId): ClaudeWorker | undefined {
    const row = sql("SELECT harness, prompt, state, message, model, session, handoff FROM workers WHERE thread = ?").get(thread);
    return row === undefined ? undefined : workerRow(row);
  }
  /** The Claude worker of each of `threads` that is one, in one read. */
  const claudeWorkersOf = (threads: readonly ThreadId[]): ReadonlyMap<ThreadId, ClaudeWorker> => new Map(sql(`SELECT thread, harness, prompt, state, message, model, session, handoff FROM workers
    WHERE thread IN (SELECT value FROM json_each(?))`).all(JSON.stringify(threads)).map((row) => [row.thread as ThreadId, workerRow(row)]));
  function workerRow(row: Row): ClaudeWorker {
    const worker = { harness: row.harness as HarnessId, prompt: row.prompt as string, model: row.model as string | null, session: row.session as string | null, ...row.handoff === null ? {} : { handoff: JSON.parse(row.handoff as string) as WorkerHandoff } };
    const state = row.state as ClaudeWorkerState;
    return state === "stalled" || state === "failed" ? { ...worker, state, message: row.message as string } : { ...worker, state };
  }

  /** An older release kept a thread the person ever wrote to as left alone for good, which now reads as no record. */
  function resumeOf(resume: unknown): ClaudeResume | null {
    const record = jsonOrNull<ClaudeResume | { state: "left-alone" }>((resume ?? null) as string | null);
    return record?.state === "left-alone" ? null : record;
  }
  const claudeResume = (thread: ThreadId): ClaudeResume | null => resumeOf(sql("SELECT resume FROM workers WHERE thread = ?").get(thread)?.resume);
  /** The resume record of each of `threads` that has one, in one read. */
  const claudeResumes = (threads: readonly ThreadId[]): ReadonlyMap<ThreadId, ClaudeResume> => new Map(sql("SELECT thread, resume FROM workers WHERE resume IS NOT NULL AND thread IN (SELECT value FROM json_each(?))")
    .all(JSON.stringify(threads)).flatMap((r) => { const resume = resumeOf(r.resume); return resume === null ? [] : [[r.thread as ThreadId, resume] as const]; }));

  function claudeTranscript(thread: ThreadId): ClaudeTranscript | undefined {
    const row = sql("SELECT * FROM worker_transcripts WHERE thread = ?").get(thread);
    return row === undefined ? undefined : {
      session: row.session as string, cursor: { offset: row.byte_offset as number, skipping: row.skipping === 1, before: row.before_hash as string }, dropped: row.dropped as number, readAt: row.read_at as number,
    };
  }

  /**
   * What stopped the latest turn of each of the Claude worker threads among `ids`. Derived from the newest entries
   * rather than stored, so it holds whichever of the turn's end and the transcript's read comes first. `cuts` holds, by
   * the pylon's clock, when each thread's pylon last stopped running whatever ran: its boot for a running pylon, and
   * Infinity for a stopped one. A turn that started before its cut and never ended died with its session, which a pause
   * or a reboot ends without the hook that reports a session's end.
   */
  function claudeStops(ids: readonly ThreadId[], cuts: ReadonlyMap<ThreadId, number>): Map<ThreadId, ClaudeStop> {
    const stops = new Map<ThreadId, ClaudeStop>();
    if (ids.length === 0) return stops;
    const workers = sql(`SELECT w.thread, w.turn_at, w.died_at, w.turn_ended_at, w.turn_beat_at, t.thread IS NOT NULL AS read FROM workers w LEFT JOIN worker_transcripts t ON t.thread = w.thread AND t.session = w.session
      WHERE w.thread IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids));
    const entries = new Map<ThreadId, WorkerEntry[]>();
    // Each thread's newest 16 through the index, as a window over the threads' entries would rank every one it keeps.
    for (const r of sql(`SELECT j.value AS thread, e.entry FROM json_each(?) j JOIN worker_entries e ON e.thread = j.value
      AND e.seq > coalesce((SELECT seq FROM worker_entries WHERE thread = j.value ORDER BY seq DESC LIMIT 1 OFFSET 16), -1) ORDER BY j.value, e.seq`).all(JSON.stringify(workers.filter((w) => w.read === 1).map((w) => w.thread)))) {
      const of = r.thread as ThreadId;
      entries.set(of, [...entries.get(of) ?? [], json<WorkerEntry>(r.entry)]);
    }
    for (const w of workers) {
      const id = w.thread as ThreadId;
      const turnAt = w.turn_at as number | null;
      const stop = errorStop(entries.get(id) ?? []);
      // A turn that started after the stop, by the pylon's clock as the record's time is, ended it, though its prompt may not be read yet.
      const current = stop !== null && (turnAt === null || turnAt <= stop.at) ? stop : null;
      if (current?.usageLimit !== undefined) {
        stops.set(id, { usageLimit: { stoppedAt: current.at, resetsAt: current.usageLimit.resetsAt } });
        continue;
      }
      // A turn that ends with a background task running reports a heartbeat for its end, so its session may end after a
      // turn whose end only the transcript shows, as a turn's duration or an interrupt.
      const finished = turnAt !== null && (entries.get(id) ?? []).some((e) => e.at !== null && e.at >= turnAt && (e.kind === "turn" || (e.kind === "notice" && e.text === "Interrupted")));
      const open = turnAt !== null && !finished && ((w.turn_ended_at as number | null) ?? -Infinity) < turnAt;
      const cut = open && turnAt < (cuts.get(id) ?? -Infinity);
      const reason = cut ? "its pylon stopped during the turn, which ended its Claude session" : "its Claude session ended during the turn";
      const ended = typeof w.died_at === "number" && open && w.died_at >= turnAt! ? w.died_at : null;
      if (ended !== null && (current === null || ended >= current.at)) stops.set(id, { turnDied: { at: ended, cause: "session-ended", reason } });
      else if (current !== null) stops.set(id, { turnDied: { at: current.at, cause: "model-error", reason: current.text } });
      // Stamped with the turn's last report, so a long turn a pause cut is as fresh as it was.
      else if (cut) stops.set(id, { turnDied: { at: Math.max(turnAt!, (w.turn_beat_at as number | null) ?? turnAt!), cause: "session-ended", reason } });
    }
    return stops;
  }

  /**
   * Moves the worker as claudeMoves allows, and answers false, changing nothing, for a move it does not. A stall or a
   * failure appends its thread.failed event.
   */
  function moveClaudeWorker(thread: ThreadId, move: ClaudeMove): boolean {
    return transaction(() => {
      const from = claudeWorker(thread)?.state;
      if (from === undefined || !canMove(from, move.to)) return false;
      sql("UPDATE workers SET state = ?, message = ?, session = coalesce(?, session) WHERE thread = ?")
        .run(move.to, "message" in move ? move.message : null, move.to === "starting" ? move.session : null, thread);
      // The probe answers a launch once its prompt started a turn, which a pause before the turn's hook reaches Nexus
      // would otherwise cut unseen.
      if (move.to === "started" && move.at !== undefined) sql("UPDATE workers SET turn_session = session, turn_at = ?, turn_beat_at = ? WHERE thread = ? AND turn_at IS NULL AND session IS NOT NULL").run(move.at, move.at, thread);
      on.reconcile(thread);
      on.updateAttention(thread);
      if ("message" in move) on.appendEvent("thread.failed", thread, { message: move.message, cause: "worker" });
      return true;
    });
  }

  return {
    /** A worker with a `handoff` waits for its seed, and any other for its pylon. */
    addWorker(thread: ThreadId, prompt: string, harness: HarnessId, model: string | null, handoff?: WorkerHandoff) {
      sql("INSERT INTO workers (thread, prompt, state, model, harness, handoff) VALUES (?, ?, ?, ?, ?, ?)")
        .run(thread, prompt, (handoff === undefined ? "pending" : "seeding") satisfies ClaudeWorkerState, model, harness, handoff === undefined ? null : JSON.stringify(handoff));
    },
    /**
     * The seed of a handoff's worker was applied in its pylon, which ends its wait. Its handoff keeps `seeded`, where the
     * first file the seed wrote ends. Its transcript's reader starts at `transcript`, after the bytes the seed wrote,
     * so the turns the session had elsewhere are not this thread's, or at the start for a null `transcript`, as for a
     * worker whose transcript the seed did not write. The stored entries start with `notice`, which says where it
     * continues from. Answers false, changing nothing, for a worker that waits for no seed.
     */
    seedClaudeWorker(thread: ThreadId, seeded: TranscriptCursor | null, transcript: TranscriptCursor | null, notice: WorkerEntry, at: number): boolean {
      return transaction(() => {
        const worker = claudeWorker(thread);
        if (worker?.state !== "seeding" || worker.handoff === undefined) return false;
        sql("UPDATE workers SET handoff = ? WHERE thread = ?").run(JSON.stringify({ ...worker.handoff, seeded } satisfies WorkerHandoff), thread);
        sql("DELETE FROM worker_entries WHERE thread = ?").run(thread);
        sql("INSERT INTO worker_entries (thread, seq, entry) VALUES (?, 0, ?)").run(thread, JSON.stringify(notice));
        const from = transcript ?? transcriptStart;
        sql(`INSERT INTO worker_transcripts (thread, session, byte_offset, skipping, before_hash, dropped, read_at) VALUES (?, ?, ?, ?, ?, 0, ?)
          ON CONFLICT (thread) DO UPDATE SET session = excluded.session, byte_offset = excluded.byte_offset, skipping = excluded.skipping, before_hash = excluded.before_hash,
            dropped = excluded.dropped, read_at = excluded.read_at`)
          .run(thread, worker.handoff.session, from.offset, from.skipping ? 1 : 0, from.before, at);
        return moveClaudeWorker(thread, { to: "pending" });
      });
    },
    claudeStops,
    workerFailed(thread: ThreadId): boolean {
      const state = claudeWorker(thread)?.state;
      return state === "stalled" || state === "failed";
    },
    /** The threads whose worker's launch is starting, which their pylon's tick settles. */
    launching: (): ThreadId[] => sql("SELECT thread FROM workers WHERE state = 'starting'").all().map((r) => r.thread as ThreadId),
    /** A turn of `session` started at `at`, by the pylon's clock. `named` says the report named the session, as a launch's session is. */
    turnStarted(thread: ThreadId, session: string, at: number, named: boolean) {
      if (named) sql(`UPDATE workers SET state = 'started', message = NULL WHERE thread = ? AND session = ? AND state IN (SELECT value FROM json_each(?))`).run(thread, session, JSON.stringify(startable));
      sql("UPDATE workers SET turn_session = ?, turn_at = ?, turn_beat_at = ? WHERE thread = ? AND (turn_at IS NULL OR turn_at < ?)").run(session, at, at, thread, at);
    },
    /** A heartbeat of `session` at `at`, by the pylon's clock, says the latest turn still ran then. */
    turnBeat(thread: ThreadId, session: string, at: number) {
      sql("UPDATE workers SET turn_beat_at = max(coalesce(turn_beat_at, turn_at), ?) WHERE thread = ? AND turn_session = ? AND turn_at <= ?").run(at, thread, session, at);
    },
    /** A turn of `session` ended at `at`, by the pylon's clock, which ends the latest turn if it is one of that session. */
    turnEnded(thread: ThreadId, session: string, at: number) {
      sql("UPDATE workers SET turn_ended_at = ? WHERE thread = ? AND turn_session = ? AND turn_at <= ?").run(at, thread, session, at);
    },
    /**
     * The thread's pylon was seen stopped, which ended every session in it, so a latest turn with no reported end died at
     * its last report. Kept, as a boot soon after may not be far enough past the turn's start to show the cut.
     */
    pylonStopped(thread: ThreadId) {
      sql(`UPDATE workers SET died_at = coalesce(turn_beat_at, turn_at) WHERE thread = ? AND ${turnUnended}`).run(thread);
    },
    /** `session` ended at `at`, by the pylon's clock, during a turn of its, which dies with it if it is the latest turn. */
    sessionEnded(thread: ThreadId, session: string, at: number) {
      sql("UPDATE workers SET died_at = ? WHERE thread = ? AND turn_session = ? AND turn_at <= ?").run(at, thread, session, at);
    },
    /**
     * Once the disk that held it is gone, the transcript is read from the start again, keeping the stored entries, so
     * the session's new file appends after them rather than reading as a replaced one.
     */
    rewindTranscript(thread: ThreadId) {
      sql("UPDATE worker_transcripts SET byte_offset = ?, skipping = ?, before_hash = ? WHERE thread = ?")
        .run(transcriptStart.offset, transcriptStart.skipping ? 1 : 0, transcriptStart.before, thread);
    },

    claudeWorker,
    claudeWorkersOf,
    moveClaudeWorker,
    claudeResume,
    claudeResumes,
    saveClaudeResume(thread: ThreadId, resume: ClaudeResume | null) {
      transaction(() => {
        sql("UPDATE workers SET resume = ? WHERE thread = ?").run(resume === null ? null : JSON.stringify(resume), thread);
        on.updateAttention(thread);
      });
    },
    /** The threads with a resume record, which a later pass may still change or clear. */
    /** The holds of the resumes of `threads` that wait (resumeHold). */
    resumeHolds: (threads: readonly ThreadId[]) => new Map([...claudeResumes(threads)].flatMap(([thread, resume]) => {
      const hold = resumeHold(resume);
      return hold === null ? [] : [[thread, hold] as const];
    })),
    resumedThreads: (): ThreadId[] => sql("SELECT thread FROM workers WHERE resume IS NOT NULL AND json_extract(resume, '$.state') != 'left-alone' ORDER BY thread").all().map((r) => r.thread as ThreadId),
    /** The snapshot ID of the latest session.turn-started of any session on a Claude worker thread. */
    latestClaudeTurn(thread: ThreadId): string | null {
      const row = sql("SELECT turn_session, turn_at FROM workers WHERE thread = ? AND turn_at IS NOT NULL").get(thread);
      return row === undefined ? null : claudeTurn(row.turn_session as string, row.turn_at as number);
    },
    claudeTranscript,
    /** The stored entries from the one numbered `from`, where the oldest kept is numbered as the transcript's `dropped`. */
    claudeEntries(thread: ThreadId, from = 0): WorkerEntry[] {
      const repo = githubRepo(sql("SELECT json_extract(p.record, '$.repoUrl') AS url FROM threads t JOIN projects p ON p.id = t.project WHERE t.id = ?").get(thread)?.url as string | null ?? null);
      return sql("SELECT entry FROM worker_entries WHERE thread = ? AND seq >= ? ORDER BY seq").all(thread, from).map((r) => storedEntry(json<WorkerEntry>(r.entry), repo));
    },
    /**
     * The numbers of the project's pull requests the worker's transcript records it opened, among the entries kept. The
     * pylon writes the transcript, as it reports the branches it pushed.
     */
    claudePullRequests(thread: ThreadId): number[] {
      const repo = githubRepo(sql("SELECT json_extract(p.record, '$.repoUrl') AS url FROM threads t JOIN projects p ON p.id = t.project WHERE t.id = ?").get(thread)?.url as string | null ?? null);
      const opened = sql("SELECT entry FROM worker_entries WHERE thread = ? AND json_extract(entry, '$.kind') = 'pull-request' ORDER BY seq").all(thread)
        .flatMap((r) => { const entry = storedEntry(json<WorkerEntry>(r.entry), repo); return entry.kind === "pull-request" ? [entry.number] : []; });
      return [...new Set(opened)];
    },
    /**
     * Appends what a read found and keeps the newest maxEntries. A read of another session than the stored one, or of
     * a file that was replaced, replaces the stored entries. A read that did not start where the stored reader stands, such
     * as one applied twice, changes nothing and answers false.
     */
    appendClaudeRead(thread: ThreadId, read: ClaudeRead): boolean {
      return transaction(() => {
        const stored = claudeTranscript(thread);
        const same = stored?.session === read.session;
        const at = same ? stored!.cursor : transcriptStart;
        if (at.offset !== read.from.offset || at.skipping !== read.from.skipping || at.before !== read.from.before) return false;
        const replace = !same || read.reset;
        if (replace) sql("DELETE FROM worker_entries WHERE thread = ?").run(thread);
        const base = replace ? 0 : Number(sql("SELECT coalesce(max(seq) + 1, 0) AS next FROM worker_entries WHERE thread = ?").get(thread)!.next);
        const total = base + read.entries.length;
        const insert = sql("INSERT INTO worker_entries (thread, seq, entry) VALUES (?, ?, ?)");
        const first = Math.max(0, read.entries.length - maxEntries);
        read.entries.slice(first).forEach((entry, i) => insert.run(thread, base + first + i, JSON.stringify(entry)));
        sql("DELETE FROM worker_entries WHERE thread = ? AND seq < ?").run(thread, total - maxEntries);
        sql(`INSERT INTO worker_transcripts (thread, session, byte_offset, skipping, before_hash, dropped, read_at) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (thread) DO UPDATE SET session = excluded.session, byte_offset = excluded.byte_offset, skipping = excluded.skipping, before_hash = excluded.before_hash,
            dropped = excluded.dropped, read_at = excluded.read_at`)
          .run(thread, read.session, read.cursor.offset, read.cursor.skipping ? 1 : 0, read.cursor.before, Math.max(0, total - maxEntries), read.readAt);
        // An image without the StopFailure hook reports no end to the turn a usage limit stopped, so the transcript ends it.
        const stop = claudeStops([thread], new Map()).get(thread)?.usageLimit;
        if (stop !== undefined) on.endTurn(thread, read.session, stop.stoppedAt);
        // Claude Code runs no Stop hook for a turn the person interrupted, as `abort` does with Esc, so the transcript ends
        // it. The newest stored entries, as the turn's start may be reported after the read that found its interrupt.
        const turnAt = sql(`SELECT turn_at FROM workers WHERE thread = ? AND turn_session = ? AND ${turnUnended}`).get(thread, read.session)?.turn_at as number | undefined;
        const newest = turnAt === undefined ? [] : sql("SELECT entry FROM worker_entries WHERE thread = ? ORDER BY seq DESC LIMIT 16").all(thread).map((r) => json<WorkerEntry>(r.entry));
        const interrupted = newest.findLast((e) => e.kind === "notice" && e.text === "Interrupted" && e.at !== null && e.at >= turnAt!)?.at;
        if (typeof interrupted === "number") {
          sql("UPDATE workers SET turn_ended_at = ? WHERE thread = ?").run(interrupted, thread);
          on.interruptTurn(thread, read.session, interrupted);
        }
        on.reconcile(thread);
        on.updateAttention(thread);
        return true;
      });
    },
    claudeMessage(thread: ThreadId, requestId: string): ClaudeMessage | undefined {
      const row = sql("SELECT state, result FROM worker_messages WHERE thread = ? AND request_id = ?").get(thread, requestId);
      return row === undefined ? undefined : row.state === "sent" ? { state: "sent", result: json<ClaudeSent>(row.result) } : { state: "sending" };
    },
    /** Null forgets the message, as for a send that typed nothing. `typed` is who typed it and the hash of its text, kept from the first write. */
    setClaudeMessage(thread: ThreadId, requestId: string, message: ClaudeMessage | null, typed?: { sender: Exclude<ClaudeMessageSender, "unknown">; sha256: string }) {
      transaction(() => {
        if (message === null) {
          for (const table of ["worker_messages", "worker_senders"]) sql(`DELETE FROM ${table} WHERE thread = ? AND request_id = ?`).run(thread, requestId);
          return;
        }
        sql("INSERT INTO worker_messages (thread, request_id, state, result) VALUES (?, ?, ?, ?) ON CONFLICT (thread, request_id) DO UPDATE SET state = excluded.state, result = excluded.result")
          .run(thread, requestId, message.state, message.state === "sent" ? JSON.stringify(message.result) : null);
        if (typed !== undefined) sql("INSERT OR IGNORE INTO worker_senders (thread, request_id, sender, text_sha256) VALUES (?, ?, ?, ?)").run(thread, requestId, typed.sender, typed.sha256);
      });
    },
    /** Whether Nexus typed the text whose textSha256 this is into the thread's Claude worker, or launched the worker with it. */
    typedByNexus(thread: ThreadId, sha256: string): boolean {
      const worker = claudeWorker(thread);
      const typed = (text: string) => textSha256(text) === sha256;
      // A first prompt too long for the command line is launched as a pointer to the file that holds it.
      const pointer = worker?.session == null || worker.prompt.length <= inlinePromptChars ? null : promptPointer(promptFile(`${claudeLaunchesDir}/${worker.session}`), worker.prompt.length);
      return (worker !== undefined && (typed(worker.prompt) || (pointer !== null && typed(pointer)))) || sql("SELECT 1 FROM worker_senders WHERE thread = ? AND text_sha256 = ?").get(thread, sha256) !== undefined;
    },
    /** Who typed each message recorded for the thread's Claude worker, and the hash of its text, null for one recorded before senders were. */
    claudeMessageSenders: (thread: ThreadId) => sql("SELECT coalesce(s.sender, 'unknown') AS sender, s.text_sha256 FROM worker_messages m LEFT JOIN worker_senders s USING (thread, request_id) WHERE m.thread = ?").all(thread)
      .map((r) => ({ sender: r.sender as ClaudeMessageSender, sha256: r.text_sha256 as string | null })),
  };
}
