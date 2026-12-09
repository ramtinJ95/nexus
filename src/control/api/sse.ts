import type { ServerResponse } from "node:http";
import type { Frames, Watch } from "../conversation-view.ts";
import type { Registry } from "../registry.ts";
import type { Thread } from "../../contract/threads.ts";
import type { TailnetNodeId, ThreadId } from "../../foundation/ids.ts";
import type { NexusEvent } from "../../contract/streams.ts";
import { Refusal } from "../refusal.ts";
import { apiPingMs } from "../../contract/route.ts";

type EventBatch = ReturnType<Registry["threads"]["eventBatch"]>;

/** Streams open at once, across threads and callers. Each holds a watch, and the streams of one thread page share its renders. */
export const maxStreams = 16;
/** Streams one caller holds at once, so one device, or a page open on it, cannot take every place. */
export const maxStreamsPerCaller = maxStreams / 2;

export interface EventStreamTimers {
  setTimeout(fn: () => void, ms: number): NodeJS.Timeout;
  clearTimeout(id: NodeJS.Timeout | undefined): void;
  setInterval?(fn: () => void, ms: number): NodeJS.Timeout;
  clearInterval?(id: NodeJS.Timeout | undefined): void;
}

export function eventStreams(streamStallMs: number, timers?: EventStreamTimers) {
  const after = (fn: () => void, ms: number) => (timers?.setTimeout ?? setTimeout)(fn, ms);
  const cancel = (id: NodeJS.Timeout | undefined) => (timers?.clearTimeout ?? clearTimeout)(id);
  const every = (fn: () => void, ms: number) => (timers?.setInterval ?? setInterval)(fn, ms);
  const stopEvery = (id: NodeJS.Timeout | undefined) => (timers?.clearInterval ?? clearInterval)(id);
  /**
   * Each open stream's and terminal's thread, caller and how to end it, so a delete ends its thread's streams. The
   * event log's followers belong to no thread.
   */
  const open = new Set<{ thread: ThreadId | null; caller: TailnetNodeId; end(): void }>();

  /** Why `caller` may open no stream or terminal now, with `full` the reason when every place is taken, or null. */
  function noRoom(caller: TailnetNodeId, full: string): string | null {
    if (open.size >= maxStreams) return full;
    const held = [...open].filter((s) => s.caller === caller).length;
    return held >= maxStreamsPerCaller ? `${maxStreamsPerCaller} streams of ${caller} are open, the most one caller holds at once` : null;
  }

  /**
   * Takes one of the streams' places for a server-sent event stream, or refuses with `full`, or once `caller` holds its
   * share. A client that leaves bytes unread for `streamStallMs` is dropped, and one that still listens connects again.
   * `end` runs once, whichever comes first: the client leaves, `thread` is deleted, or the source ends. The source's
   * `onEnd`, the timer and the place go at once, and the response ends once the client reads what it holds, or is
   * dropped after the stall limit.
   */
  function eventStream(res: ServerResponse, caller: TailnetNodeId, thread: ThreadId | null, full: string, onEnd: () => void = () => {}) {
    const refused = noRoom(caller, full);
    if (refused !== null) throw new Refusal("unavailable", refused);
    let timer: NodeJS.Timeout | undefined;
    let stalled: NodeJS.Timeout | undefined;
    let ended = false;
    const stall = () => { stalled ??= after(() => res.destroy(), streamStallMs); };
    const end = () => {
      if (ended) return;
      ended = true;
      open.delete(handle);
      stopEvery(timer);
      onEnd();
      res.end();
      if (!res.closed) stall();
    };
    const handle = { thread, caller, end };
    open.add(handle);
    res.on("close", () => {
      cancel(stalled);
      end();
    });
    return {
      get ended() { return ended; },
      end,
      /** For a source that failed to open. Its error reply ends the response. */
      abandon() {
        ended = true;
        open.delete(handle);
      },
      send(text: string) { if (!res.write(text)) stall(); },
      /** Sends the headers, then calls `tick` every `everyMs`, and `drained` each time a client that fell behind catches up. */
      begin(everyMs: number, tick: () => void, drained: () => void) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
        res.on("drain", () => {
          cancel(stalled);
          stalled = undefined;
          // An ended stream writes nothing more, though what it sent before its end may still drain.
          if (!ended) drained();
        });
        timer = every(tick, everyMs);
      },
    };
  }

  /**
   * Sends `frames` of each commit to the thread's conversation. A client that reads slowly leaves bytes in the socket:
   * until it drains, commits only replace the view to send, and the next event carries everything since the last one.
   * So the harness's listener never waits on a client.
   */
  async function stream<V>(res: ServerResponse, caller: TailnetNodeId, t: Thread, follow: () => Promise<Watch<V>>, frames: Frames<V>, leave = () => {}) {
    let watch: Watch<V> | null = null;
    const sse = eventStream(res, caller, t.id, `${maxStreams} streams are open, the most this control plane serves at once`, () => {
      void watch?.stop();
      leave();
    });
    try {
      watch = await follow();
    } catch (err) {
      sse.abandon();
      throw err;
    }
    if (sse.ended) return void watch.stop();
    let latest = watch.value;
    let framed: V | undefined;
    /**
     * Whether bytes are on their way, so the stream needs no ping. A view already framed has nothing to send. A view
     * that cannot be rendered ends the stream.
     */
    const flush = () => {
      if (sse.ended || res.writableNeedDrain) return true;
      if (latest === framed) return false;
      framed = latest;
      let frame: unknown;
      try {
        frame = frames(latest);
      } catch (err) {
        res.destroy(err as Error);
        return true;
      }
      if (frame !== null) sse.send(`data: ${JSON.stringify(frame)}\n\n`);
      return frame !== null;
    };
    // Each ping renders the latest view again first, so what a frame shows of the time, such as how long ago the
    // thread started, stays true.
    sse.begin(apiPingMs, () => { if (!flush()) sse.send(": ping\n\n"); }, flush);
    flush();
    watch.start(async (view) => {
      latest = view;
      flush();
    });
    void watch.closed.then(sse.end);
  }

  /**
   * Sends each event of `first`, then each later one that `matches` as `follow` hands it the events the registry
   * commits, as its ID and its data, and after each batch the ID of the newest event committed as a ping, so a client
   * that connects again from it scans none it passed. `follow` hands over only this process's commits, so the events
   * another connection to the registry commits are read from the log, with `read`: before a batch they came before,
   * and every apiPingMs, which pings a quiet stream. A client that reads slowly gets the rest from the log too, once it
   * caught up.
   */
  function followEvents(res: ServerResponse, caller: TailnetNodeId, first: EventBatch, read: (since: string) => EventBatch,
    follow: (onEvents: (events: readonly NexusEvent[]) => void) => () => void, matches: (event: NexusEvent) => boolean) {
    let stop = () => {};
    const sse = eventStream(res, caller, null, "too many streams", () => stop());
    let since = "0";
    /** Whether the client stopped reading partway, so what commits meanwhile is read from the log once it drains. */
    let behind = false;
    const send = (events: readonly NexusEvent[], watermark: string) => {
      for (const event of events) {
        sse.send(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`);
        since = event.id;
        if (res.writableNeedDrain) return void (behind = true);
      }
      since = watermark;
      sse.send(`id: ${since}\n: ping\n\n`);
    };
    /** The log's events since the last one sent. A read that found nothing new says nothing, unless it is a `ping`. */
    const catchUp = (ping = false) => {
      if (sse.ended) return;
      behind = false;
      let batch: EventBatch;
      try { batch = read(since); } catch { return void res.destroy(); }
      if (ping || batch.events.length > 0 || batch.watermark !== since) send(batch.events, batch.watermark);
    };
    sse.begin(apiPingMs, () => { if (!behind && !res.writableNeedDrain) catchUp(true); }, () => catchUp());
    send(first.events, first.watermark);
    if (sse.ended) return;
    stop = follow((events) => {
      if (sse.ended || behind) return;
      const fresh = events.filter((e) => Number(e.id) > Number(since));
      if (fresh.length === 0) return;
      // Event IDs count up one by one, so a gap before or within a batch, which holds every commit before it is handed
      // over, is another connection's commit.
      if (fresh.some((e, i) => Number(e.id) !== Number(since) + 1 + i)) catchUp();
      else send(fresh.filter(matches), fresh.at(-1)!.id);
    });
    // The events committed since `first` was read, before the follow began.
    if (!behind) catchUp();
  }

  return { open, noRoom, stream, followEvents };
}
export type EventStreams = ReturnType<typeof eventStreams>;
