import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { duplexPair, PassThrough } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocket, WebSocketServer, type ClientOptions } from "ws";
import { encodeMessage, type AttachRequest } from "../contract/attach.ts";
import type { Terminal } from "../guest-terminal.ts";
import { terminalSize } from "../contract/attach.ts";
import type { StreamEnd } from "../protocol/streams.ts";
import { maxQueuedKeys, maxQueuedWrites, serveAttach, type AttachTiming, type Ending, type Look, type PylonDoor } from "./attach.ts";
import { until } from "../test-support/kit.ts";

const fast: AttachTiming = { pingMs: 60_000, waitMs: 5_000, pollMs: 10, hangUpMs: 5_000 };
const opening: AttachRequest = { size: terminalSize(100, 30), term: "xterm-256color" };

/**
 * A program on a pty, scripted by the test. A hang-up ends it with `onHangUp`'s code, as Herdr detaching exits 0, and
 * with `null` never does, as on a node that stopped answering. Each write waits for `taking`.
 */
function fakeTerminal(onHangUp: StreamEnd | null = { kind: "exited", code: 0 }) {
  const output = new PassThrough();
  const end = Promise.withResolvers<StreamEnd>();
  const calls: unknown[][] = [];
  const keys = { taking: Promise.resolve(), taken: 0 };
  const finish = (how: StreamEnd) => {
    output.end();
    end.resolve(how);
  };
  const terminal: Terminal = {
    [Symbol.asyncIterator]: () => output[Symbol.asyncIterator](),
    async write(chunk) {
      await keys.taking;
      keys.taken += chunk.length;
      calls.push(chunk.length < 1024 ? ["keys", Buffer.from(chunk).toString()] : ["paste", chunk[0], chunk.length]);
    },
    async resize(size) { calls.push(["resize", size.cols, size.rows]); },
    async hangUp() {
      calls.push(["hangUp"]);
      if (onHangUp !== null) setTimeout(() => finish(onHangUp), 20);
    },
    abort() {
      calls.push(["abort"]);
      finish({ kind: "lost" });
    },
    done: end.promise,
  };
  return { terminal, calls, keys, print: (text: string) => output.write(text), exit: (code: number) => finish({ kind: "exited", code }), lose: () => finish({ kind: "lost" }) };
}

/** A thread whose pylon the test moves, and whose node opens `opens` in turn: a terminal, or a ProbeError code. */
function fakeDoor(opens: (ReturnType<typeof fakeTerminal> | "not-running" | "unreachable")[], look: Look = { kind: "pylon", state: "running" }) {
  const asked: AttachRequest[] = [];
  const state = { look };
  const door: PylonDoor = {
    thread: "th-0123456789ab",
    look: () => state.look,
    async open(request) {
      asked.push(request);
      const next = opens.length > 1 ? opens.shift()! : opens[0];
      if (next === undefined) throw new Error("the test opened no more terminals");
      if (typeof next === "string") throw Object.assign(new Error(`rj-firebat: ${next}`), { code: next });
      return next.terminal;
    },
  };
  return { door, asked, state };
}

/** serveAttach on one end of an in-process WebSocket, and the client on the other, as the API would link them. */
async function attach(door: PylonDoor, options: { timing?: AttachTiming; request?: AttachRequest; autoPong?: boolean } = {}) {
  const stop = new AbortController();
  const served = Promise.withResolvers<void>();
  let serverWs: WebSocket | undefined;
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  const server = createServer({ shouldUpgradeCallback: () => true });
  server.on("upgrade", (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => {
    serverWs = ws;
    serveAttach(ws, door, options.request ?? opening, stop.signal, options.timing ?? fast).then(served.resolve, served.reject);
  }));
  const [near, far] = duplexPair();
  server.emit("connection", near);
  const clientOptions: ClientOptions & { closeTimeout: number } = {
    createConnection: () => far as never, perMessageDeflate: false, autoPong: options.autoPong ?? true,
    // An in-process link answers a close frame before ws marks its own as sent, which leaves ws's close timer running.
    // @types/ws lacks the option.
    closeTimeout: 100,
  };
  const client = new WebSocket("ws://nexus/v1/threads/th-0123456789ab/attach", clientOptions);
  const received: unknown[] = [];
  const arrived = new EventTarget();
  client.on("message", (data, binary) => {
    received.push(binary ? Buffer.from(data as Buffer).toString() : JSON.parse(data.toString()));
    arrived.dispatchEvent(new Event("message"));
  });
  const closed = once(client, "close").then(([code]) => code as number);
  await once(client, "open");
  return {
    client, received, closed, served: served.promise,
    end: (why: Ending) => stop.abort(why),
    serverPaused: () => serverWs?.isPaused ?? false,
    /** Waits until `count` messages have arrived. The deadline only ends a hang: a loaded suite can take seconds. */
    async messages(count: number) {
      while (received.length < count) {
        await once(arrived, "message", { signal: AbortSignal.timeout(60_000) }).catch(() => assert.fail(`only ${JSON.stringify(received)} arrived`));
      }
      return received.slice(0, count);
    },
    /** Settles once serveAttach has handled every message sent before it, as ws answers a ping after the frames ahead of it. */
    async handled() {
      client.ping();
      await once(client, "pong");
    },
  };
}

test("an attach waits for a paused pylon, saying each state it passes, then attaches and ends with Herdr's exit", async () => {
  const program = fakeTerminal();
  const { door, asked, state } = fakeDoor(["not-running", "not-running", "not-running", program], { kind: "pylon", state: "paused" });
  const a = await attach(door);
  assert.deepEqual(await a.messages(1), [{ type: "waiting", pylon: "paused" }]);
  state.look = { kind: "pylon", state: "spawning" };
  await a.messages(2);
  state.look = { kind: "pylon", state: "running" };
  await a.messages(3);
  program.print("herdr screen");
  await a.messages(4);
  program.exit(0);
  assert.equal(await a.closed, 1000);
  await a.served;
  assert.deepEqual(a.received, [
    { type: "waiting", pylon: "paused" }, { type: "waiting", pylon: "spawning" }, { type: "attached" }, "herdr screen", { type: "exit", code: 0 },
  ]);
  assert.ok(asked.length >= 4, "each try opens, which records human activity and wakes the node");
});

test("keys and resizes after attached reach the terminal in order, and a resize before it sets the opening size", async () => {
  const program = fakeTerminal();
  const { door, asked, state } = fakeDoor(["not-running", program], { kind: "pylon", state: "paused" });
  const a = await attach(door);
  await a.messages(1);
  a.client.send(encodeMessage({ type: "resize", size: terminalSize(140, 40) }));
  a.client.send(Buffer.from("typed too early"));
  await a.handled();
  state.look = { kind: "pylon", state: "running" };
  await a.messages(2);
  assert.deepEqual(asked.at(-1)!.size, { cols: 140, rows: 40 }, "the terminal opened at the latest size");
  a.client.send(Buffer.from("ls\r"));
  a.client.send(encodeMessage({ type: "resize", size: terminalSize(80, 24) }));
  a.client.send(JSON.stringify({ type: "something-new" }));
  a.client.send(Buffer.from("exit\r"));
  await a.handled();
  program.exit(0);
  await a.served;
  assert.deepEqual(program.calls, [["keys", "ls\r"], ["resize", 80, 24], ["keys", "exit\r"]], "keys before attached are dropped, and an unknown message is ignored");
});

test("a failed pylon fails at once, and an archive during the wait ends it as a conflict", async () => {
  const failed = fakeDoor([], { kind: "over", error: { kind: "failed", message: "the pylon of th-0123456789ab failed: setup failed" } });
  const a = await attach(failed.door);
  assert.equal(await a.closed, 1000);
  assert.deepEqual(a.received, [{ type: "error", kind: "failed", message: "the pylon of th-0123456789ab failed: setup failed" }]);
  assert.equal(failed.asked.length, 0, "nothing was opened");

  const archived = fakeDoor(["not-running"], { kind: "pylon", state: "paused" });
  const b = await attach(archived.door);
  await b.messages(1);
  archived.state.look = { kind: "over", error: { kind: "conflict", message: "thread th-0123456789ab is archived, so its pylon stays paused" } };
  assert.equal(await b.closed, 1000);
  assert.deepEqual(b.received.at(-1), { type: "error", kind: "conflict", message: "thread th-0123456789ab is archived, so its pylon stays paused" });
});

test("an unreachable node ends the wait, and so does the deadline", async () => {
  const unreachable = fakeDoor(["unreachable"]);
  const a = await attach(unreachable.door);
  await a.closed;
  assert.deepEqual(a.received, [{ type: "error", kind: "unreachable", message: "rj-firebat: unreachable" }]);

  const slow = fakeDoor(["not-running"], { kind: "pylon", state: "spawning" });
  const b = await attach(slow.door, { timing: { ...fast, waitMs: 100 } });
  await b.closed;
  assert.deepEqual(b.received.at(-1), { type: "error", kind: "failed", message: "the pylon of th-0123456789ab did not run within 0.1 s. It is spawning" });
});

test("a client that leaves while it waits opens nothing", async () => {
  const { door, asked } = fakeDoor(["not-running"], { kind: "pylon", state: "paused" });
  const a = await attach(door);
  await a.messages(1);
  const tries = asked.length;
  a.client.close();
  await a.served;
  await sleep(50);
  assert.ok(asked.length <= tries + 1, "the wait stopped");
});

test("a client that leaves hangs the terminal up and waits for the program to exit", async () => {
  const program = fakeTerminal();
  const a = await attach(fakeDoor([program]).door);
  await a.messages(1);
  a.client.close();
  await a.served;
  assert.deepEqual(program.calls, [["hangUp"]]);
  assert.deepEqual(await program.terminal.done, { kind: "exited", code: 0 }, "serveAttach resolved only after the program exited");
});

test("a terminal that does not end after its hang-up is dropped after hangUpMs, so a silent node cannot keep the attach", async () => {
  const program = fakeTerminal(null);
  const a = await attach(fakeDoor([program]).door, { timing: { ...fast, hangUpMs: 100 } });
  await a.messages(1);
  a.client.close();
  assert.equal(await Promise.race([a.served.then(() => "served"), sleep(60_000, "still serving", { ref: false })]), "served");
  assert.deepEqual(program.calls, [["hangUp"], ["abort"]]);
  assert.deepEqual(await program.terminal.done, { kind: "lost" });
});

test("keys the pylon does not take stop the socket being read once they pass maxQueuedKeys, and all arrive in order once it takes them", async () => {
  const program = fakeTerminal();
  const taking = Promise.withResolvers<void>();
  program.keys.taking = taking.promise;
  const a = await attach(fakeDoor([program]).door);
  await a.messages(1);
  const chunk = 64 * 1024;
  const chunks = 8 * maxQueuedKeys / chunk;
  for (let i = 0; i < chunks; i++) a.client.send(Buffer.alloc(chunk, i));
  await until("the server paused the socket past maxQueuedKeys", () => a.serverPaused());
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(a.client.bufferedAmount > chunks * chunk - 2 * maxQueuedKeys, `the control plane read all but ${a.client.bufferedAmount} bytes`);
  taking.resolve();
  await until("the terminal took all pasted chunks", () => program.keys.taken >= chunks * chunk);
  assert.deepEqual(program.calls, Array.from({ length: chunks }, (_, i) => ["paste", i, chunk]));
  program.exit(0);
  await a.served;
});

test("empty key messages are dropped, queued resizes collapse to the latest, and past maxQueuedWrites writes the socket stops being read", async () => {
  const program = fakeTerminal();
  const taking = Promise.withResolvers<void>();
  program.keys.taking = taking.promise;
  const a = await attach(fakeDoor([program]).door);
  await a.messages(1);
  a.client.send(Buffer.from("a"));
  for (let i = 0; i < 1000; i++) {
    a.client.send(Buffer.alloc(0));
    a.client.send(encodeMessage({ type: "resize", size: terminalSize(80 + i % 50, 24) }));
  }
  a.client.send(encodeMessage({ type: "resize", size: terminalSize(132, 50) }));
  // Each is a 7-byte frame, and a few times maxQueuedWrites of them.
  const keys = 40 * maxQueuedWrites;
  for (let i = 0; i < keys; i++) a.client.send(Buffer.from("k"));
  await until("the server paused the socket past maxQueuedWrites", () => a.serverPaused());
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(a.client.bufferedAmount > keys * 7 / 2, `the control plane read all but ${a.client.bufferedAmount} bytes`);
  taking.resolve();
  await until("the terminal took all queued keys", () => program.keys.taken >= 1 + keys);
  assert.deepEqual(program.calls.filter(([kind]) => kind === "resize"), [["resize", 132, 50]]);
  assert.deepEqual(program.calls.filter(([kind, text]) => kind === "keys" && text === ""), []);
  assert.equal(program.keys.taken, 1 + keys);
  program.exit(0);
  await a.served;
});

test("a client that stops answering pings is dropped, which hangs up", async () => {
  const program = fakeTerminal();
  const a = await attach(fakeDoor([program]).door, { timing: { ...fast, pingMs: 30 }, autoPong: false });
  await a.messages(1);
  await a.served;
  assert.deepEqual(program.calls, [["hangUp"]]);
});

test("a lost terminal is unreachable, and a conflict when the thread was archived meanwhile", async () => {
  const lost = fakeTerminal();
  const a = await attach(fakeDoor([lost]).door);
  await a.messages(1);
  lost.lose();
  assert.equal(await a.closed, 1000);
  const [, end] = a.received as [unknown, { type: string; kind: string; message: string }];
  assert.equal(end.kind, "unreachable");
  assert.match(end.message, /^the link to the pylon of th-0123456789ab was lost.*Herdr Core keeps the session/);

  const archived = fakeTerminal();
  const door = fakeDoor([archived]);
  const b = await attach(door.door);
  await b.messages(1);
  door.state.look = { kind: "over", error: { kind: "conflict", message: "thread th-0123456789ab is archived, so its pylon stays paused" } };
  archived.lose();
  await b.closed;
  assert.deepEqual(b.received.at(-1), { type: "error", kind: "conflict", message: "thread th-0123456789ab is archived, so its pylon stays paused" });

  const paused = fakeTerminal();
  const sshDoor = fakeDoor([paused]);
  const c = await attach(sshDoor.door);
  await c.messages(1);
  sshDoor.state.look = { kind: "over", error: { kind: "conflict", message: "thread th-0123456789ab is archived, so its pylon stays paused" } };
  paused.exit(255);
  await c.closed;
  assert.deepEqual(c.received.at(-1), { type: "error", kind: "conflict", message: "thread th-0123456789ab is archived, so its pylon stays paused" }, "a pylon VM's ssh exits 255 when the archive pauses it");

  const crashed = fakeTerminal();
  const d = await attach(fakeDoor([crashed]).door);
  await d.messages(1);
  crashed.exit(3);
  await d.closed;
  assert.deepEqual(d.received.at(-1), { type: "exit", code: 3 }, "on a thread that is still active, any other exit is the program's");

  const dropped = fakeTerminal();
  const e = await attach(fakeDoor([dropped]).door);
  await e.messages(1);
  dropped.exit(255);
  await e.closed;
  assert.equal((e.received.at(-1) as { kind: string }).kind, "unreachable", "but 255 is ssh's lost connection to the guest, not Herdr's");
});

test("a delete ends the attach as a conflict, and a stopping control plane closes it with 1001", async () => {
  const deleted = fakeTerminal();
  const a = await attach(fakeDoor([deleted]).door);
  await a.messages(1);
  a.end("deleted");
  assert.equal(await a.closed, 1000);
  assert.deepEqual(a.received.at(-1), { type: "error", kind: "conflict", message: "thread th-0123456789ab is deleted" });
  assert.deepEqual(deleted.calls, [["hangUp"]]);

  const stopping = fakeTerminal();
  const b = await attach(fakeDoor([stopping]).door);
  await b.messages(1);
  b.end("stopping");
  assert.equal(await b.closed, 1001);
  assert.equal((b.received.at(-1) as { kind: string }).kind, "unreachable");
  assert.deepEqual(stopping.calls, [["hangUp"]]);
});

test("a message that is not an attach message closes the link with 1008 and hangs up", async () => {
  const program = fakeTerminal();
  const a = await attach(fakeDoor([program]).door);
  await a.messages(1);
  a.client.send("{not json");
  assert.equal(await a.closed, 1008);
  await a.served;
  assert.deepEqual(program.calls, [["hangUp"]]);
});

test("an attach with door.woken reacts to state changes and attaches on wake without sleeping pollMs", async () => {
  const program = fakeTerminal();
  const wakes = new Set<() => void>();
  let waitCount = 0;
  const waited = new Set<() => void>();
  const woken = () => {
    waitCount++;
    for (const resolve of waited) resolve();
    waited.clear();
    return new Promise<void>((resolve) => wakes.add(resolve));
  };
  const wake = () => { for (const resolve of wakes) resolve(); wakes.clear(); };
  const waitsReached = async (n: number) => {
    while (waitCount < n) await new Promise<void>((resolve) => waited.add(resolve));
  };
  const { door, asked, state } = fakeDoor(["not-running", program], { kind: "pylon", state: "paused" });
  const signalledDoor: PylonDoor = { ...door, woken };
  const a = await attach(signalledDoor, { timing: { pingMs: 60_000, waitMs: 60_000, pollMs: 60_000, hangUpMs: 5_000 } });
  assert.deepEqual(await a.messages(1), [{ type: "waiting", pylon: "paused" }]);
  await waitsReached(1);
  assert.equal(asked.length, 1);

  state.look = { kind: "pylon", state: "spawning" };
  wake();
  assert.deepEqual(await a.messages(2), [{ type: "waiting", pylon: "paused" }, { type: "waiting", pylon: "spawning" }]);
  await waitsReached(2);
  assert.equal(asked.length, 1, "a state change to spawning does not re-open before pollMs");

  state.look = { kind: "pylon", state: "running" };
  wake();
  assert.deepEqual(await a.messages(3), [{ type: "waiting", pylon: "paused" }, { type: "waiting", pylon: "spawning" }, { type: "attached" }]);
  assert.equal(asked.length, 2, "transitioning to running opens immediately on wake");

  program.exit(0);
  assert.equal(await a.closed, 1000);
  await a.served;
});

test("two concurrently waiting attaches whose open() calls loop wake() do not ping-pong or starve the event loop", async () => {
  const wakes = new Set<() => void>();
  const woken = () => new Promise<void>((resolve) => wakes.add(resolve));
  const wake = () => { for (const resolve of wakes) resolve(); wakes.clear(); };

  // Part 1: paused -> running with pollMs 60s (no real sleeps); each attach's open() calls wake().
  const pausedState = { look: { kind: "pylon", state: "paused" } as Look, ready: false };
  const pausedOpens = [0, 0];
  const pausedPrograms = [fakeTerminal(), fakeTerminal()];
  const pausedDoor = (i: number): PylonDoor => ({
    thread: "th-0123456789ab",
    look: () => pausedState.look,
    woken,
    open() {
      pausedOpens[i]!++;
      wake();
      if (!pausedState.ready) return Promise.reject(Object.assign(new Error("rj-firebat: not-running"), { code: "not-running" }));
      return Promise.resolve(pausedPrograms[i]!.terminal);
    },
  });
  const longPoll: AttachTiming = { pingMs: 60_000, waitMs: 60_000, pollMs: 60_000, hangUpMs: 5_000 };
  const [a1, a2] = await Promise.all([attach(pausedDoor(0), { timing: longPoll }), attach(pausedDoor(1), { timing: longPoll })]);
  await Promise.all([a1.messages(1), a2.messages(1)]);
  // Give any would-be microtask ping-pong turns to run.
  for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(pausedOpens, [1, 1], "sibling open()->wake() does not trigger extra opens while paused");

  pausedState.look = { kind: "pylon", state: "spawning" };
  wake();
  await Promise.all([a1.messages(2), a2.messages(2)]);
  assert.deepEqual(pausedOpens, [1, 1]);

  pausedState.ready = true;
  pausedState.look = { kind: "pylon", state: "running" };
  wake();
  await Promise.all([a1.messages(3), a2.messages(3)]);
  assert.deepEqual(pausedOpens, [2, 2], "both attaches open immediately when the pylon transitions to running");
  pausedPrograms[0]!.exit(0);
  pausedPrograms[1]!.exit(0);
  await Promise.all([a1.served, a2.served]);

  // Part 2: sealed boot where look() stays running and open() synchronously calls wake() and rejects not-running.
  let sealed = true;
  const sealedOpens = [0, 0];
  const sealedPrograms = [fakeTerminal(), fakeTerminal()];
  const sealedDoor = (i: number): PylonDoor => ({
    thread: "th-0123456789ab",
    look: () => ({ kind: "pylon", state: "running" }),
    woken,
    open() {
      sealedOpens[i]!++;
      wake();
      if (sealed) return Promise.reject(Object.assign(new Error("sealed boot"), { code: "not-running" }));
      return Promise.resolve(sealedPrograms[i]!.terminal);
    },
  });
  let now = 1_000;
  const sleepers: { at: number; resolve: () => void }[] = [];
  const fakeSleep = (ms: number, waitSignal?: AbortSignal) => new Promise<void>((resolve) => {
    if (waitSignal?.aborted) return resolve();
    const entry = { at: now + ms, resolve };
    sleepers.push(entry);
    waitSignal?.addEventListener("abort", () => {
      const idx = sleepers.indexOf(entry);
      if (idx !== -1) sleepers.splice(idx, 1);
      resolve();
    }, { once: true });
  });
  const advance = async (ms: number) => {
    now += ms;
    for (let i = sleepers.length - 1; i >= 0; i--) {
      if (sleepers[i]!.at <= now) sleepers.splice(i, 1)[0]!.resolve();
    }
    await new Promise((resolve) => setImmediate(resolve));
  };
  const boundedPoll: AttachTiming = { pingMs: 60_000, waitMs: 5_000, pollMs: 50, hangUpMs: 5_000, now: () => now, sleep: fakeSleep };
  const [s1, s2] = await Promise.all([attach(sealedDoor(0), { timing: boundedPoll }), attach(sealedDoor(1), { timing: boundedPoll })]);
  await until("both sealed attaches tried once and parked", () => sealedOpens[0] === 1 && sealedOpens[1] === 1 && sleepers.length === 2);
  // Repeated wakes before pollMs elapses must not ping-pong into extra opens.
  for (let i = 0; i < 5; i++) {
    wake();
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.deepEqual(sealedOpens, [1, 1], "wakes within pollMs trigger no extra open");
  await advance(50);
  await until("both sealed attaches retried once after pollMs", () => sealedOpens[0] === 2 && sealedOpens[1] === 2 && sleepers.length === 2);
  await advance(50);
  await until("both sealed attaches retried a second time after pollMs", () => sealedOpens[0] === 3 && sealedOpens[1] === 3 && sleepers.length === 2);
  sealed = false;
  await advance(50);
  await Promise.all([s1.messages(1), s2.messages(1)]);
  sealedPrograms[0]!.exit(0);
  sealedPrograms[1]!.exit(0);
  await Promise.all([s1.served, s2.served]);
});
