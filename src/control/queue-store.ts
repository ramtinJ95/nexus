/** A save with a start's key stores the key, in its transaction. */
import { json, type Db, type Holding } from "./db.ts";
import type { Person, ProjectId, ThreadId } from "../foundation/ids.ts";
import type { BootInputs } from "../protocol/spawn.ts";
import type { StartKey, StartRequest } from "./start-request.ts";

/** What the queue keeps of a thread until it starts. `request` is frozen when queued, its resources filled field by field from the project's. A request that names no node starts on the project's default when it starts, as any start does. */
export interface QueuedRecord {
  id: ThreadId;
  title: string;
  project: ProjectId;
  startedBy: string;
  /** Its thread's owner. Absent from a record queued before owners, which is the operator's. */
  owner?: Person;
  createdAt: number;
  after: readonly ThreadId[];
  request: StartRequest & { resources: BootInputs["resources"] };
  /** A harness thread's first message, sent as the person's once it starts. Null for a Claude worker, whose prompt is request.claude. */
  message: string | null;
  status: "queued" | "archived" | "deleted" | "started";
  /** `nexus start-queued`: start without waiting for the predecessors. */
  startNow: { by: string; at: number } | null;
  /** Why the latest start attempt failed, such as no node with room or a deploy drain. Cleared by the start. */
  lastError: string | null;
  /**
   * When a start was refused for a branch the remote does not have, or for a Claude prompt its project's standing rules
   * push past the limit, which only a push or the person changes. The queue
   * holds it for the person, and reads again only after a wait or when the person starts it now.
   */
  refused?: { at: number };
  startedAt: number | null;
  firstMessage: "pending" | "sent" | null;
}

export const holding = {
  tables: { queued_threads: { record: "id", keptOnPurge: "it holds the start as it was queued, its message and predecessors, which the thread's row does not" } },
} as const satisfies Holding;

export function queueStore(db: Db, saveStartKey: (key: StartKey, thread: ThreadId) => void) {
  const { transaction, sql } = db;
  const queued = db.hold(holding).records<QueuedRecord>("queued_threads");
  const queuedThread = (id: ThreadId): QueuedRecord | undefined => queued.get(id) ?? undefined;

  function saveQueued(record: QueuedRecord, key?: StartKey) {
    transaction(() => {
      queued.save(record.id, record);
      if (key !== undefined) saveStartKey(key, record.id);
    });
  }

  return {
    participant: {
      /** A queued thread reads each thread it waits for until it starts. */
      keeps: (threads: ReadonlyMap<ThreadId, unknown>): ReadonlyMap<ThreadId, string> => new Map(sql(`SELECT q.id, j.value AS thread FROM queued_threads q, json_each(q.record, '$.after') j
        WHERE json_extract(q.record, '$.status') = 'queued' AND j.value IN (SELECT value FROM json_each(?))`).all(JSON.stringify([...threads.keys()]))
        .map((r) => [r.thread as ThreadId, `queued thread ${r.id as string} waits for it`])),
      startQueued(id: ThreadId, at: number) {
        const record = queuedThread(id);
        if (record === undefined || record.status !== "queued") throw new Error(`thread ${id} is no longer queued`);
        saveQueued({ ...record, status: "started", startedAt: at, lastError: null, firstMessage: record.message === null ? null : "pending" });
      },
    },
    queuedThreads: (): QueuedRecord[] => sql("SELECT record FROM queued_threads ORDER BY rowid").all().map((r) => json<QueuedRecord>(r.record)),
    queuedThread,
    saveQueued,
  };
}
