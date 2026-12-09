/**
 * One attached terminal's life on the control plane, after the attach route's 101: it waits for the thread's pylon,
 * opens Herdr Core's client on a pty in it, on one terminal or Core's picker as attachScript decides, and pumps bytes
 * until one side ends. contract/attach.ts is the protocol.
 *
 * Waiting, each try records human activity and wakes the node, as a CLI command that needs the pylon running does,
 * so a paused pylon wakes on attach. Attached, the probe's count of Core viewers keeps the human present. Every end
 * hangs the terminal up, which detaches Core's client and keeps its session, and waits for the guest's process to
 * exit, so nothing is left running in the pylon once serveAttach resolves. A node that does not let it exit within
 * hangUpMs has its stream dropped, which frees the stream's slot and hangs the relay up from the probe's side.
 *
 * Keys wait in order for the relay to take them, and a resize waits among them, as the latest size alone. Past
 * maxQueuedKeys bytes or maxQueuedWrites writes the socket stops being read until they drain, so a pylon that takes
 * no keys holds a bounded amount of them here. A paused socket answers no pings either, so one
 * that stays paused is dropped like a silent client.
 */
import { setTimeout as sleep } from "node:timers/promises";
import type { WebSocket } from "ws";
import { encodeMessage, type AttachErrorKind, type AttachRequest, type ServerMessage } from "../contract/attach.ts";
import { parseClientMessage } from "../contract/attach-parse.ts";
import { apiPingMs } from "../contract/route.ts";
import type { Terminal } from "../guest-terminal.ts";
import type { TerminalSize } from "../contract/attach.ts";
import type { StreamEnd } from "../protocol/streams.ts";
import type { ProbeError } from "../protocol/http.ts";
import type { ActualState } from "../contract/threads.ts";

export interface AttachError { kind: AttachErrorKind; message: string }

/** The thread now: its pylon's state, or why no terminal can open on it. */
export type Look = { kind: "pylon"; state: ActualState } | { kind: "over"; error: AttachError };

/** What serveAttach asks of the thread's pylon. api/server.ts makes one per attach from the registry and the node's probe. */
export interface PylonDoor {
  readonly thread: string;
  look(): Look;
  /** Records human activity, wakes the node and opens the terminal. Rejects with ProbeError, `not-running` until the pylon runs. */
  open(request: AttachRequest): Promise<Terminal>;
  /** Resolves at the loop's next wake (such as `loop.woken()`), so waiting attaches retry on wakes rather than sleeping `pollMs`. */
  woken?: () => Promise<void>;
}

/** Why the control plane ends an attach itself, as the reason of serveAttach's signal. */
export type Ending = "deleted" | "stopping";

export interface AttachTiming {
  /** A ping this often, and a socket that did not answer the last one is dropped. */
  pingMs: number;
  /** How long the pylon has to run. */
  waitMs: number;
  pollMs: number;
  /** How long a hung-up terminal has to end before its stream is dropped. */
  hangUpMs: number;
  /** Optional clock override for tests. Defaults to Date.now. */
  now?: () => number;
  /** Optional sleep override for tests. Defaults to timers/promises setTimeout. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}
export const attachTiming: AttachTiming = { pingMs: apiPingMs, waitMs: 120_000, pollMs: 1_000, hangUpMs: 10_000 };

export const maxQueuedKeys = 1 << 20;
export const maxQueuedWrites = 1024;

/** Pings every `pingMs` and drops a socket that did not answer the last ping. Returns the timer, which the caller clears. */
export function keepAlive(ws: WebSocket, pingMs: number): NodeJS.Timeout {
  let answered = true;
  ws.on("pong", () => { answered = true; });
  return setInterval(() => {
    if (!answered) return void ws.terminate();
    answered = false;
    ws.ping();
  }, pingMs);
}

/** Runs each write after the one before it. Past maxQueuedKeys bytes or `maxWrites` writes the socket stops being read until they drain. */
export function inputQueue(ws: WebSocket, maxWrites = Infinity) {
  let input = Promise.resolve();
  let queuedBytes = 0;
  let queuedWrites = 0;
  return {
    enqueue(bytes: number, write: () => Promise<void>) {
      queuedBytes += bytes;
      queuedWrites++;
      if (queuedBytes > maxQueuedKeys || queuedWrites > maxWrites) ws.pause();
      input = input.then(write).catch(() => undefined).finally(() => {
        queuedBytes -= bytes;
        queuedWrites--;
        if (queuedBytes <= maxQueuedKeys && queuedWrites <= maxWrites && ws.isPaused) ws.resume();
      });
    },
    /** Settles once every write queued so far has. */
    drained: (): Promise<void> => input,
  };
}

/**
 * Serves one attach until it ends, and never rejects. Each end is one final message and a close, unless the client
 * is the one that left. `signal` aborts with an Ending.
 */
export async function serveAttach(ws: WebSocket, door: PylonDoor, opening: AttachRequest, signal: AbortSignal, timing = attachTiming): Promise<void> {
  const now = () => (timing.now ?? Date.now)();
  const wait = (ms: number, waitSignal?: AbortSignal) => timing.sleep !== undefined
    ? timing.sleep(ms, waitSignal)
    : sleep(ms, undefined, { ...(waitSignal === undefined ? {} : { signal: waitSignal }), ref: false });
  let request = opening;
  let terminal: Terminal | null = null;
  /** Writes to the terminal, one at a time. A write fails only once the relay is gone, which `done` reports. */
  const { enqueue, drained } = inputQueue(ws, maxQueuedWrites);
  /** The size the queued resize applies, or null when none is queued. */
  let resizing: TerminalSize | null = null;
  const resize = (t: Terminal, size: TerminalSize) => {
    if (resizing === null) enqueue(0, () => {
      const latest = resizing!;
      resizing = null;
      return t.resize(latest);
    });
    resizing = size;
  };
  const left = new AbortController();
  const ended = AbortSignal.any([signal, left.signal]);
  // ws closes the link after an error, and the close hangs up.
  ws.on("error", () => undefined);
  ws.on("close", () => left.abort());
  const ping = keepAlive(ws, timing.pingMs);
  ws.on("message", (data, binary) => {
    if (ended.aborted) return;
    if (binary) {
      // Keys before `attached` have no terminal to go to. ws hands binary over as one Buffer.
      const keys = data as Buffer;
      if (terminal === null || keys.length === 0) return;
      const to = terminal;
      enqueue(keys.length, () => to.write(keys));
      return;
    }
    let message: ReturnType<typeof parseClientMessage>;
    try {
      message = parseClientMessage(data.toString());
    } catch {
      ws.close(1008, "not an attach message");
      left.abort();
      return;
    }
    if (message === null) return;
    const { size } = message;
    if (terminal === null) request = { ...request, size };
    else resize(terminal, size);
  });

  const send = (message: ServerMessage) => new Promise<void>((resolve) => { ws.send(encodeMessage(message), () => resolve()); });
  const finish = async (final: ServerMessage | null, code = 1000) => {
    if (!left.signal.aborted && final !== null) await send(final);
    if (ws.readyState === ws.OPEN) ws.close(code);
  };
  const endedBy = (): AttachError => signal.reason === "deleted"
    ? { kind: "conflict", message: `thread ${door.thread} is deleted` }
    : { kind: "unreachable", message: "the control plane is stopping. Herdr Core keeps the session, so attach again once it is back" };
  const closeCode = () => signal.aborted && signal.reason === "stopping" ? 1001 : 1000;

  try {
    const waited = await waitForTerminal();
    if (waited.kind === "ended") return await finish(left.signal.aborted ? null : { type: "error", ...endedBy() }, closeCode());
    if (waited.kind === "refused") return await finish({ type: "error", ...waited.error });
    const opened = waited.terminal;
    terminal = opened;
    // A resize that came while the terminal opened.
    const latest = request;
    if (latest !== waited.asked) resize(opened, latest.size);
    await send({ type: "attached" });
    const output = (async () => {
      // Read to the end even once nobody listens, because the relay blocks on a full stdout.
      for await (const chunk of opened) {
        if (!ended.aborted && ws.readyState === ws.OPEN) await new Promise<void>((resolve) => { ws.send(chunk, { binary: true }, () => resolve()); });
      }
    })();
    await Promise.race([opened.done, aborted(ended)]);
    const endedFirst = ended.aborted;
    const end = endedFirst ? await letGo(opened, output) : await output.then(() => opened.done);
    await drained();
    if (endedFirst) return await finish(left.signal.aborted ? null : { type: "error", ...endedBy() }, closeCode());
    if (end.kind === "exited" && end.code === 0) return await finish({ type: "exit", code: 0 });
    // A pylon VM's stream is ssh to the guest, which exits 255 when its connection ends, as when an archive pauses
    // the pylon or the guest goes away. So a 255 is the link's, not Core's.
    const look = door.look();
    if (look.kind !== "over" && end.kind === "exited" && end.code !== sshLost) return await finish({ type: "exit", code: end.code });
    await finish({
      type: "error",
      ...look.kind === "over" ? look.error : {
        kind: "unreachable",
        message: `the link to the pylon of ${door.thread} was lost, as a pause or a restart of its node's probe does. Herdr Core keeps the session, so attach again`,
      },
    });
  } catch (err) {
    // Nothing above throws on purpose, so the terminal is only dropped here, not waited for.
    terminal?.abort();
    await finish({ type: "error", kind: "failed", message: (err as Error).message });
  } finally {
    clearInterval(ping);
    // A paused socket would not read the client's answer to the close.
    ws.resume();
  }

  async function waitForTerminal(): Promise<Waited> {
    const deadline = now() + timing.waitMs;
    let shown: ActualState | null = null;
    let nextOpenAt = 0;
    let triedWhileRunning = false;
    for (;;) {
      if (ended.aborted) return { kind: "ended" };
      const look = door.look();
      if (look.kind === "over") return { kind: "refused", error: look.error };
      if (look.state !== "running") {
        triedWhileRunning = false;
        if (look.state !== shown) {
          shown = look.state;
          await send({ type: "waiting", pylon: look.state });
        }
      }
      // Always try immediately on the first pass, when the pylon newly transitions to running, or once pollMs has
      // elapsed since the last open attempt. Holding a pollMs floor between repeated opens prevents concurrent
      // attaches (whose open() calls wake() and resolves every woken() waiter) from ping-ponging in a tight loop.
      const shouldOpen = now() >= nextOpenAt || (look.state === "running" && !triedWhileRunning);
      if (shouldOpen) {
        const asked = request;
        if (look.state === "running") triedWhileRunning = true;
        try {
          const opened = await door.open(asked);
          if (!ended.aborted) return { kind: "opened", terminal: opened, asked };
          // The client left, or the thread was deleted, while it opened.
          await letGo(opened, (async () => { for await (const _ of opened) { /* drained, so the relay can exit */ } })());
          return { kind: "ended" };
        } catch (err) {
          const code = (err as Partial<ProbeError>).code;
          const message = (err as Error).message;
          if (code === "unreachable") return { kind: "refused", error: { kind: "unreachable", message } };
          if (code !== "not-running") return { kind: "refused", error: { kind: "failed", message } };
        }
        nextOpenAt = now() + timing.pollMs;
        const after = door.look();
        if (after.kind === "over" || (after.state === "running" && !triedWhileRunning)) continue;
      }
      const left = deadline - now();
      if (left <= 0) {
        const where = shown === null ? "Its node does not run it yet" : `It is ${shown}`;
        return { kind: "refused", error: { kind: "failed", message: `the pylon of ${door.thread} did not run within ${timing.waitMs / 1000} s. ${where}` } };
      }
      const waitMs = Math.min(left, Math.max(0, nextOpenAt - now()));
      if (door.woken !== undefined) {
        const timeout = new AbortController();
        const waitSignal = AbortSignal.any([ended, timeout.signal]);
        await Promise.race([
          door.woken(),
          aborted(ended),
          wait(waitMs, waitSignal).catch(() => undefined),
        ]);
        timeout.abort();
      } else {
        await wait(waitMs, ended).catch(() => undefined);
      }
    }
  }

  /** Hangs the terminal up and waits for its output to drain and the program to end, or drops it past hangUpMs. */
  async function letGo(t: Terminal, drained: Promise<void>): Promise<StreamEnd> {
    const over = (async () => {
      await hangUp(t);
      await drained;
      return await t.done;
    })();
    const end = await Promise.race([over, wait(timing.hangUpMs).then(() => null)]);
    if (end !== null) return end;
    t.abort();
    await drained;
    return await t.done;
  }
}

/** How the wait for a terminal ended: with one, opened at `asked`, with why none opens, or with the attach itself. */
type Waited = { kind: "opened"; terminal: Terminal; asked: AttachRequest } | { kind: "refused"; error: AttachError } | { kind: "ended" };

const sshLost = 255;

/** A relay already gone needs no hang-up, and `done` says how it ended. */
const hangUp = (terminal: Terminal) => terminal.hangUp().catch(() => undefined);

const aborted = (signal: AbortSignal) => signal.aborted ? Promise.resolve()
  : new Promise<void>((resolve) => { signal.addEventListener("abort", () => resolve(), { once: true }); });
