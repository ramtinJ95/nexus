/** A save recomputes the thread's attention, in its transaction. */
import type { Db, Holding } from "./db.ts";
import type { ThreadId } from "../foundation/ids.ts";
import type { Need } from "./attention.ts";

export type Nudge =
  /** `turn` is the end (the thread's lastReplyAt) of the stalled turn the latest nudge answered; `count` nudges in a row. */
  | { state: "nudged"; turn: number; count: number }
  /**
   * The nudge that makes `count` for the turn that ended at `turn`, saved before it is sent. A crash after the send
   * may let the thread end another turn first, so the next pass finishes this one under its own request ID.
   */
  | { state: "sending"; turn: number; count: number }
  /** The turn after the last nudge stalled too, so the thread waits on the person. */
  | { state: "person"; turn: number }
  /**
   * GitHub found a pull request on the thread's branches after the turn that ended at `turn`, which the PR watch has
   * not linked yet. It may never link one that merged or closed first, so the turn is not searched again.
   */
  | { state: "opened"; turn: number }
  /**
   * The person wrote to the thread after its first reply, which makes it theirs for good. It is kept, since the
   * transcript that showed the message may drop it.
   */
  | { state: "left-alone" }
  /**
   * The turn that ended at `turn` declared that the task needs no change, for `reason`, so the thread is archived
   * rather than nudged, and a thread queued after it starts as if its pull request had merged. `archived` is set once
   * the archive is done, so a pass after a crash before it archives, and one after the person unarchives leaves it.
   */
  | { state: "no-change"; turn: number; reason: string; archived: boolean };

export const holding = { tables: { nudges: { record: "thread", purge: "thread = $thread" } } } as const satisfies Holding;

export function nudgeStore(db: Db, updateAttention: (thread: ThreadId) => void) {
  const { transaction, sql } = db;
  const nudges = db.hold(holding).records<Nudge>("nudges");
  return {
    participant: {
      needs: (threads: readonly ThreadId[]): ReadonlyMap<ThreadId, Need[]> => new Map([...nudges.many(threads)]
        .flatMap(([thread, nudge]) => nudge.state === "person" ? [[thread, [{ kind: "nudge", since: nudge.turn }]] as const] : [])),
    },
    nudge: (thread: ThreadId): Nudge | null => nudges.get(thread),
    /** The nudge record of each of `threads` that has one, in one read. */
    nudgesOf: (threads: readonly ThreadId[]): ReadonlyMap<ThreadId, Nudge> => nudges.many(threads),
    /** The threads with a nudge record that a later pass may still change or clear: every one but left-alone and an archived no-change. */
    nudgedThreads: (): ThreadId[] => sql("SELECT thread FROM nudges WHERE json_extract(record, '$.state') != 'left-alone' AND NOT (json_extract(record, '$.state') = 'no-change' AND json_extract(record, '$.archived')) ORDER BY thread").all().map((r) => r.thread as ThreadId),
    /** Replaces the builder's nudge record, or with null deletes it. */
    saveNudge(thread: ThreadId, nudge: Nudge | null) {
      transaction(() => {
        if (nudge === null) sql("DELETE FROM nudges WHERE thread = ?").run(thread);
        else nudges.save(thread, nudge);
        updateAttention(thread);
      });
    },
  };
}
