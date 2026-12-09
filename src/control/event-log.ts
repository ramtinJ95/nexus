/**
 * The registry's pub/sub event log: durable events in the `events` table, cursor reads, retention, and post-commit
 * microtask delivery to live followers.
 */
import { eventCursor, type EventFilter } from "./events.ts";
import { Refusal } from "./refusal.ts";
import { json, type Db, type Holding } from "./db.ts";
import type { EventKind, NexusEvent } from "../contract/streams.ts";
import type { ThreadId } from "../foundation/ids.ts";

/** Appends an event to the event log, which hands it to its followers once it commits. */
export type AppendEvent = (kind: EventKind, thread: ThreadId | null, payload: Record<string, unknown>, time?: number) => NexusEvent;

export const holding = {
  tables: {
    events: { keptOnPurge: "retainEvents keeps the newest 10,000, and deleting a thread's from among them could move the oldest past a cursor, which then reads as expired" },
  },
} as const satisfies Holding;

export function eventLogStore(db: Db, clock: () => number, projectOf: (thread: ThreadId) => string | null) {
  const { transaction, afterCommit, sql } = db;
  db.hold(holding);
  const followers = new Set<{ kinds: ReadonlySet<EventKind>; onEvents: (events: readonly NexusEvent[]) => void; pending: NexusEvent[] }>();

  function appendEvent(kind: EventKind, thread: ThreadId | null, payload: Record<string, unknown>, time = clock()): NexusEvent {
    return transaction(() => {
      const project = thread === null ? null : projectOf(thread);
      const result = sql("INSERT INTO events (time, thread, project, kind, payload) VALUES (?, ?, ?, ?, ?)").run(time, thread, project, kind, JSON.stringify(payload));
      const event: NexusEvent = { id: String(Number(result.lastInsertRowid)), time, thread, project, kind, payload };
      // Each follower at the commit gets the event in its next batch, which a microtask hands it after the writer returns.
      afterCommit(() => {
        for (const f of followers) {
          if (!f.kinds.has(kind)) continue;
          if (f.pending.length === 0) queueMicrotask(() => {
            const events = f.pending;
            f.pending = [];
            if (followers.has(f)) f.onEvents(events);
          });
          f.pending.push(event);
        }
      });
      return event;
    });
  }

  function eventBatch(since = "0", filter: EventFilter = {}): { events: NexusEvent[]; watermark: string } {
    const cursor = eventCursor(since);
    const oldest = sql("SELECT min(id) AS id FROM events").get()?.id as number | null;
    const newest = sql("SELECT max(id) AS id FROM events").get()?.id as number | null;
    if (cursor !== 0 && oldest !== null && cursor < oldest - 1) throw new Refusal("conflict", "event cursor expired; retained events cannot fill the gap");
    const clauses = ["id > ?"];
    const params: (string | number)[] = [cursor];
    for (const column of ["thread", "project"] as const) {
      if (filter[column] === undefined) continue;
      clauses.push(`${column} = ?`);
      params.push(filter[column]);
    }
    if (filter.kinds?.length) {
      clauses.push(`kind IN (${filter.kinds.map(() => "?").join(",")})`);
      params.push(...filter.kinds);
    }
    const events = sql(`SELECT * FROM events WHERE ${clauses.join(" AND ")} ORDER BY id`).all(...params).map((r): NexusEvent => ({
      id: String(r.id), time: r.time as number, thread: r.thread as string | null, project: r.project as string | null,
      kind: r.kind as EventKind, payload: json<Record<string, unknown>>(r.payload),
    }));
    return { events, watermark: String(Math.max(cursor, newest ?? 0)) };
  }

  return {
    appendEvent,
    /** Hands `onEvents` each batch of the events of `kinds` that commit after now. Returns the function that stops it. */
    followEvents(kinds: readonly EventKind[], onEvents: (events: readonly NexusEvent[]) => void): () => void {
      const follower = { kinds: new Set(kinds), onEvents, pending: [] };
      followers.add(follower);
      return () => { followers.delete(follower); };
    },
    /** Keeps the newest 10,000 events, so a cursor from before them expires. */
    retainEvents() { sql("DELETE FROM events WHERE id <= (SELECT max(id) FROM events) - 10000").run(); },
    eventBatch,
    /** The newest event's ID, a cursor that follows only the events after it. */
    newestEvent: () => String(sql("SELECT max(id) AS id FROM events").get()?.id ?? 0),
    events: (since = "0", filter: EventFilter = {}) => eventBatch(since, filter).events,
    /** Stamps `cause: 'pylon'` on pre-cause `thread.failed` events whose message matches the pylon's current failure. */
    upgradeFailedEvents(failedOf: (thread: ThreadId) => string | null) {
      // An older control plane's thread.failed named no cause, so the failure a pylon holds is the one with its message.
      for (const row of sql("SELECT id, thread, json_extract(payload, '$.message') AS message FROM events WHERE kind = 'thread.failed' AND json_extract(payload, '$.cause') IS NULL").all()) {
        const failed = row.thread === null ? null : failedOf(row.thread as ThreadId);
        if (failed !== null && row.message === failed) sql("UPDATE events SET payload = json_set(payload, '$.cause', 'pylon') WHERE id = ?").run(row.id as number);
      }
    },
    /** The newest `thread.failed` event whose cause is the pylon, or null once pruned. */
    pylonFailureEvent(thread: ThreadId): { event: number; at: number } | null {
      const row = sql("SELECT id, time FROM events WHERE thread = ? AND kind = 'thread.failed' AND json_extract(payload, '$.cause') = 'pylon' ORDER BY id DESC LIMIT 1").get(thread);
      return row === undefined ? null : { event: row.id as number, at: row.time as number };
    },
  };
}
