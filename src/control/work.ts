/** What waits on the person: the inbox, which lists each thread's needs beside what else stops a thread or holds work. */
import type { ThreadId } from "../foundation/ids.ts";
import type { ItemPhase, PipelineItem } from "../contract/projects.ts";
import type { QueuedThread } from "../contract/threads.ts";
import type { Registry } from "./registry.ts";
import type { Thread } from "../contract/threads.ts";
import type { ServerDetail, ThreadNeed } from "./wire.ts";
import { personNeeds } from "./work-model.ts";
import { isOpenStatus } from "./reconcile.ts";

export type HeldWork = { kind: "item"; item: PipelineItem } | { kind: "queued"; q: QueuedThread } | { kind: "thread"; thread: Thread; d: ServerDetail };
/** A thread's card, or work its pipeline phase holds for the person that no card acts on. */
export type InboxNeed = ThreadNeed | { kind: "held"; work: HeldWork; since: number };

/**
 * `threads` are the open threads and the archived ones that may need the person, and `items` the pipeline's items not
 * yet threads, as of `now`. `stage` is where a started or queued thread is in the pipeline, pipeline.ts `threadStage`.
 */
interface Work {
  registry: Registry; now: number; threads: readonly Thread[]; items: readonly PipelineItem[]; queuedIn(project: string): readonly QueuedThread[];
  stage(id: ThreadId): { phase: ItemPhase };
}

function selectNeeds(w: Work) {
  // Open threads' cards before archives', so the sort keeps that order between cards of the same age.
  const threads = Map.groupBy(w.threads, (t) => t.status === "archived");
  const cardGroups = [...threads.get(false) ?? [], ...threads.get(true) ?? []]
    .map((thread) => ({ thread, needs: personNeeds(w.registry, thread, w.now) }))
    .filter(({ needs }) => needs.length > 0);
  const carded = new Set(cardGroups.map(({ thread }) => thread.id));
  const holds = (id: ThreadId) => w.stage(id).phase.kind === "held";
  return {
    cardGroups,
    heldItems: w.items.filter((item) => item.phase.kind === "held"),
    heldQueued: w.registry.projects.projects().flatMap((p) => w.queuedIn(p.id)).filter((q) => holds(q.id)),
    heldThreads: w.threads.filter((t) => isOpenStatus(t.status) && !carded.has(t.id) && holds(t.id)),
  };
}

/**
 * What waits on the person in the threads, oldest first, so each card keeps its place while the person works down the
 * list and the one that has waited longest is first. Each need of a thread gets its card. After
 * the cards, oldest first too, comes the work its pipeline phase holds for the person that no card acts on.
 */
export function needsOf(w: Work, detail: (thread: Thread) => ServerDetail): InboxNeed[] {
  const { cardGroups, heldItems, heldQueued, heldThreads } = selectNeeds(w);
  const cards: ThreadNeed[] = cardGroups.flatMap(({ thread, needs }) => {
    const d = detail(thread);
    return needs.map((n) => ({ ...n, d }));
  }).sort((a, b) => a.since - b.since);
  const held: InboxNeed[] = [
    ...heldItems.map((item): InboxNeed => ({ kind: "held", work: { kind: "item", item }, since: item.addedAt })),
    ...heldQueued.map((q): InboxNeed => ({ kind: "held", work: { kind: "queued", q }, since: q.createdAt })),
    ...heldThreads.map((thread): InboxNeed => ({ kind: "held", work: { kind: "thread", thread, d: detail(thread) }, since: Math.max(thread.createdAt, thread.lastAgentActivityAt) })),
  ].sort((a, b) => a.since - b.since);
  return [...cards, ...held];
}

/** How many items wait on the person, counted without building full thread details (for the sidebar badge). */
export function needsCount(w: Work): number {
  const { cardGroups, heldItems, heldQueued, heldThreads } = selectNeeds(w);
  return cardGroups.reduce((sum, { needs }) => sum + needs.length, 0) + heldItems.length + heldQueued.length + heldThreads.length;
}
