/**
 * A registry whose reads of one record by its key each read the record once, for a page that asks the same of a
 * thread from many places: the inbox, the pipeline's phases, the sidebar, the cards and the work in flight. The first
 * read of a record of one of the threads the page lists reads that record of every one of them at once. Each record is
 * as of its first read, so it serves one render, which writes nothing, and is dropped after it.
 */
import type { ThreadId } from "../../foundation/ids.ts";
import type { Registry } from "../registry.ts";
import { agentOf } from "../thread-store.ts";
import type { Thread } from "../../contract/threads.ts";

/** Reads by key, each key once. `known` are values the caller read already. */
function once<K, R>(read: (key: K) => R, known: Iterable<readonly [K, R]> = []): (key: K) => R {
  const values = new Map<K, R>(known);
  return (key) => {
    if (values.has(key)) return values.get(key)!;
    const value = read(key);
    values.set(key, value);
    return value;
  };
}

/** Reads by thread, each once, the first read of one of `listed` reading all of theirs with `many`. `none` is a thread's value when `many` has none. */
function batched<R>(listed: ReadonlySet<ThreadId>, one: (id: ThreadId) => R, many: (ids: readonly ThreadId[]) => ReadonlyMap<ThreadId, R>, none: R): (id: ThreadId) => R {
  let read: ((id: ThreadId) => R) | null = null;
  const alone = once(one);
  return (id) => {
    if (!listed.has(id)) return alone(id);
    if (read === null) {
      const values = many([...listed]);
      read = once(one, [...listed].map((key) => [key, values.has(key) ? values.get(key)! : none] as const));
    }
    return read(id);
  };
}

/** `threads` are threads the render has read already and lists, which its reads of them by ID are handed. */
export function readOnce(registry: Registry, threads: readonly Thread[] = []): Registry {
  const { threads: store, reviews, prWatches, nudges, planning, projects, questions, queue, pipeline } = registry;
  const listed = new Set(threads.map((t) => t.id));
  const thread = once(store.thread, threads.map((t) => [t.id, t] as const));
  // Each thread's needs are read with its row, so what reads the thread for them does not read it again.
  const needs = batched(listed, (id) => store.needs(thread(id) ?? id), (ids) => store.needsOf(ids.map((id) => thread(id) ?? id)), []);
  const claudeWorker = batched(listed, store.claudeWorker, store.claudeWorkersOf, undefined);
  const isReviewer = batched(listed, reviews.isReviewer, (ids) => {
    const among = reviews.reviewersAmong(ids);
    return new Map(ids.map((id) => [id, among.has(id)]));
  }, false);
  return {
    ...registry,
    threads: {
      ...store,
      thread,
      needs: (of) => needs(typeof of === "string" ? of : of.id),
      attention: batched(listed, store.attention, store.attentions, null),
      claudeWorker,
      agent: (t) => agentOf(t, claudeWorker(t.id)),
      claudeResume: once(store.claudeResume),
    },
    reviews: { ...reviews, review: batched(listed, reviews.review, reviews.reviewsOf, null), isReviewer },
    prWatches: { ...prWatches, prWatch: batched(listed, prWatches.prWatch, prWatches.prWatchesOf, null) },
    nudges: { ...nudges, nudge: batched(listed, nudges.nudge, nudges.nudgesOf, null) },
    planning: { ...planning, planning: batched(listed, planning.planning, planning.planningOf, null) },
    projects: { ...projects, project: once(projects.project) },
    questions: { ...questions, questions: batched(listed, questions.questions, questions.questionsOf, []) },
    queue: { ...queue, queuedThread: once(queue.queuedThread) },
    pipeline: { ...pipeline, item: once(pipeline.item) },
  };
}
