/** Renders a thread's conversation region, and the frames its stream sends as the run grows. */
import { createHash } from "node:crypto";
import type { ConversationView } from "@earendil-works/pi-durable";
import type { Thread } from "../../contract/threads.ts";
import type { ThreadId } from "../../foundation/ids.ts";
import type { WorkerConversation } from "../../contract/worker-entry.ts";
import { agentView, type AgentView } from "../../contract/threads.ts";
import { Html, html, ago } from "./view.ts";
import { modelOf, type Item, type ShownWorker } from "./items.ts";
import { blocks, blockView } from "./conversation.ts";
import { growParts, unticked } from "./contract.ts";

/**
 * The inside of the conversation region, which the page's stream sends again whenever it changed. `model` is the
 * model the next message goes to, or the worker's, and `worker` the thread's worker, which a worker's transcript needs.
 */
export function convo(t: Thread, view: AgentView | Error | null, items: readonly Item[], model: string | null, worker: ShownWorker | null, now: number): Html {
  const { head, blocks } = convoParts(t, view, items, model, worker, now);
  return new Html(`${head}${blocks.join("")}${tail}`);
}

/** What closes the region, after its last block. */
const tail = "\n";

/**
 * The region apart: what comes before its blocks, such as the meta line or why it has none, and each block, which is
 * one element of the region, so the page can tell its blocks apart.
 */
function convoParts(t: Thread, view: AgentView | Error | null, items: readonly Item[], model: string | null, worker: ShownWorker | null, now: number): { head: string; blocks: readonly string[] } {
  const workerView = view !== null && !(view instanceof Error) && view.kind === "worker" ? view.view : null;
  if (workerView !== null && worker === null) throw new Error(`${t.id}'s worker transcript was rendered without its worker`);
  const meta = html`
<p class="convo-meta"><code>${t.id}</code> · started ${ago(t.createdAt, now)}${workerView !== null && ` · ${worker!.label}`}${model !== null && html` · ${model}`}</p>
`;
  const empty = view === null ? html`<p class="empty">${t.status === "deleted" ? "The thread is deleted, so its conversation is gone." : "This thread has no agent conversation."}</p>`
    : view instanceof Error ? html`<p class="error">The conversation could not be read: ${view.message}</p>`
    : workerView !== null && items.length === 0 ? html`<p class="empty">${workerView.readAt === null ? `${worker!.short}'s transcript has not been read yet. It is read while the pylon runs.` : `${worker!.short} has not written a transcript yet.`}</p>`
    : items.length === 0 ? html`<p class="empty">No messages yet.</p>`
    : null;
  if (empty !== null) return { head: html`${meta}${empty}`.text, blocks: [] };
  return {
    head: html`${meta}${workerView !== null && workerView.dropped > 0 && html`<p class="note">${workerView.dropped} older ${workerView.dropped === 1 ? "entry is" : "entries are"} not kept.</p>`}`.text,
    blocks: blocks(items).map((block) => blockView(block, now).text),
  };
}

/**
 * One event of a thread page's stream: the conversation region's inside, the blocks that replace its last ones with the
 * line that closes it, counting that line among the nodes they replace, or the new inside of each part that grew, by its place among the region's `data-grow` elements. Each frame says which view
 * the region then shows, and a frame with only that comes when the view changed and the region did not.
 */
type LiveFrame = { convo: string; shows: string } | { splice: [drop: number, last: string]; shows: string } | { grow: [index: number, inside: string][]; shows: string } | { shows: string };

const digest = (text: string) => createHash("sha256").update(text).digest("base64url").slice(0, 22);
const entryDigests = new WeakMap<readonly unknown[], string>();
const entriesDigest = (entries: readonly unknown[]) => entryDigests.get(entries) ?? entryDigests.set(entries, digest(JSON.stringify(entries))).get(entries)!;

/**
 * Each worker transcript entry's digest of the entries up to it, from the digest of those before it. A watched
 * transcript's next entries array keeps the entries before as the same objects, so a new array digests only the
 * entries it added, however long the transcript is. Its first entry's digest stands for the entries before it, also
 * those dropped since, and the drop count and the length in the key say which of them the array holds.
 */
const chained = new WeakMap<object, { from: string; digest: string }>();
function chainDigest(entries: readonly object[]): string {
  return entryDigests.get(entries) ?? entryDigests.set(entries, entries.reduce<string>((before, entry, i) => {
    const link = chained.get(entry);
    if (link !== undefined && (i === 0 || link.from === before)) return link.digest;
    const next = digest(`${before}\n${JSON.stringify(entry)}`);
    chained.set(entry, { from: before, digest: next });
    return next;
  }, "")).get(entries)!;
}

/**
 * Which view a conversation region shows, from what `convo` renders of it, so a poll from a page whose stream shows
 * it can say so without rendering it. A watched worker transcript keeps one entries array until an entry changes, and
 * so does a harness conversation's while pi-durable keeps it mounted, so each array is digested once.
 */
export function shownKey(read: AgentView, model: string | null): string {
  if (read.kind === "harness") {
    const { entries, docs } = read.view;
    return digest(JSON.stringify(["harness", entriesDigest(entries), docs["pi.live"] ?? null, docs["pi.inbox"] ?? null, model]));
  }
  const view = read.view;
  return digest(JSON.stringify([view.session, view.dropped, view.entries.length, chainDigest(view.entries), view.readAt === null, view.working, view.usageLimit, model]));
}

/** A render of a thread page's conversation region, with its growing parts apart, its blocks apart, and the view it shows. */
interface LiveRender { region: string; shape: string; parts: readonly string[]; head: string; blocks: readonly string[]; shows: string }

export type ItemsOf = (view: AgentView) => readonly Item[];

/**
 * Renders the conversation region once per view. Every watch of a conversation is handed the same view, so the
 * readers of one thread's stream that share this render each view once between them.
 */
function liveRender(t: Thread, worker: ShownWorker | null, items: ItemsOf): (served: ConversationView | WorkerConversation) => LiveRender {
  let last: { served: ConversationView | WorkerConversation; render: LiveRender } | null = null;
  return (served) => {
    if (last?.served === served) return last.render;
    const view = agentView(served);
    const model = view.kind === "worker" ? worker?.model ?? null : modelOf(view.view);
    const { head, blocks } = convoParts(t, view, items(view), model, worker, Date.now());
    const region = `${head}${blocks.join("")}${tail}`;
    const render = { region, ...growParts(region), head, blocks, shows: shownKey(view, model) };
    last = { served, render };
    return render;
  };
}

/** How many of `next` are the blocks `before` starts with. */
function keptOf(before: readonly string[], next: readonly string[]): number {
  let kept = 0;
  while (kept < before.length && kept < next.length && before[kept] === next[kept]) kept++;
  return kept;
}

/**
 * The frames of one reader of a thread page's stream. The conversation region goes whole whenever anything but
 * its growing parts changed, such as a new entry or a tool call that finished, unless only its last blocks did, as
 * when entries were added after the ones it shows, when only those go. Otherwise only the parts that grew go. Each
 * frame is the change since the one this reader got last, so a reader that fell behind skips ahead.
 */
function readerFrames(render: (served: ConversationView | WorkerConversation) => LiveRender): (served: ConversationView | WorkerConversation) => LiveFrame | null {
  let shape: string | null = null;
  let parts: readonly string[] = [];
  let shown: string | null = null;
  // What the reader's region holds before its blocks, as the page compares it, without the times it ticks itself.
  let head: string | null = null;
  let blocks: readonly string[] = [];
  return (served) => {
    const next = render(served);
    const grew = next.parts.flatMap((inside, i): [number, string][] => inside === parts[i] ? [] : [[i, inside]]);
    const changed = next.shape !== shape;
    const before = { head, blocks };
    shape = next.shape;
    parts = next.parts;
    head = unticked(next.head);
    blocks = next.blocks;
    const rekeyed = next.shows !== shown;
    shown = next.shows;
    if (changed) {
      // A reset, or entries dropped from the start, changes the head or the first block, so the region goes whole.
      const kept = keptOf(before.blocks, next.blocks);
      if (before.head !== head || kept === 0) return { convo: next.region, shows: next.shows };
      if (kept < before.blocks.length || kept < next.blocks.length) return { splice: [before.blocks.length - kept + 1, `${next.blocks.slice(kept).join("")}${tail}`], shows: next.shows };
    }
    if (grew.length > 0) return { grow: grew, shows: next.shows };
    return rekeyed ? { shows: next.shows } : null;
  };
}

export const liveFrames = (t: Thread, worker: ShownWorker | null, items: ItemsOf) => readerFrames(liveRender(t, worker, items));

/**
 * The renders of thread pages' streams, one per thread while any of its readers has framed a view, so a view renders
 * once however many pages stream it. A reader joins at its first frame, so one that never framed has nothing to
 * leave, and the last to leave drops its thread's render.
 */
export function liveStreams() {
  const shared = new Map<ThreadId, { render: ReturnType<typeof liveRender>; readers: number }>();
  return (t: Thread, worker: ShownWorker | null, items: ItemsOf) => {
    let joined: { render: ReturnType<typeof liveRender>; readers: number } | null = null;
    const frames = readerFrames((served) => {
      if (joined === null) {
        joined = shared.get(t.id) ?? { render: liveRender(t, worker, items), readers: 0 };
        joined.readers++;
        shared.set(t.id, joined);
      }
      return joined.render(served);
    });
    const leave = () => {
      if (joined === null) return;
      if (--joined.readers === 0 && shared.get(t.id) === joined) shared.delete(t.id);
      joined = null;
    };
    return { frames, leave };
  };
}
