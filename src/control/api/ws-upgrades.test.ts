/** The attach route, which carries a terminal over a WebSocket. */
import { claudeWorkerAt } from "../../test-support/registry-kit.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { PassThrough } from "node:stream";
import { maxStreams, maxStreamsPerCaller } from "./sse.ts";
import type { AttachTiming } from "../attach.ts";
import type { Thread } from "../../contract/threads.ts";
import { processStream } from "../../backends/process-stream.ts";
import { encodeMessage } from "../../contract/attach.ts";
import { terminalSize } from "../../contract/attach.ts";
import { defaultBootedAt, runningPylon, testObservation, until } from "../../test-support/kit.ts";
import type { TailnetNodeId } from "../../foundation/ids.ts";
import type { ByteStream, StreamEnd } from "../../protocol/streams.ts";
import { node, laptop, phone, streamsAs, claudeSession, withThread, observeRunning, attachTo, attachPathOf } from "../../test-support/api-kit.ts";
import { attachScript } from "../../guest-contract.ts";

const fastAttach: AttachTiming = { pingMs: 60_000, waitMs: 5_000, pollMs: 20, hangUpMs: 5_000 };

/** A pipe to the relay in the guest, which records its stdin. Ending its stdin hangs up, and Herdr's client exits 0. */
function fakePipe() {
  const output = new PassThrough();
  const end = Promise.withResolvers<StreamEnd>();
  const stdin: Buffer[] = [];
  const exit = (code: number) => {
    output.end();
    end.resolve({ kind: "exited", code });
  };
  const stream: ByteStream = {
    [Symbol.asyncIterator]: () => output[Symbol.asyncIterator](),
    async write(chunk) { stdin.push(Buffer.from(chunk)); },
    async close() { setTimeout(() => exit(0), 10); },
    abort() {
      output.end();
      end.resolve({ kind: "lost" });
    },
    done: end.promise,
  };
  return { stream, stdin: () => Buffer.concat(stdin), print: (text: string) => output.write(text), exit };
}

test("the attach route refuses before the 101 with the API's JSON errors, and a page from any other origin is refused", async (t) => {
  const s = await withThread(t, { attachTiming: fastAttach });
  const path = attachPathOf(s.thread.id);
  s.probePipes(async () => { throw Object.assign(new Error("rj-firebat: not running"), { code: "not-running" }); });
  const refused = async (status: number, error: RegExp, attempt: Promise<Awaited<ReturnType<typeof attachTo>>>) => {
    const res = await attempt;
    assert.ok("status" in res, "refused before the 101");
    assert.equal(res.status, status);
    assert.match(res.body.error, error);
  };

  s.callAs("nSTRANGER" as TailnetNodeId);
  await refused(403, /caller is not a tailnet node/, attachTo(s.port, path));
  s.callAs(laptop);
  await refused(403, /does not answer to host evil\.example/, attachTo(s.port, path, { host: "evil.example" }));
  for (const origin of [`http://127.0.0.1:8443`, `https://127.0.0.1:${s.port}`, "null", "http://evil.example"]) {
    await refused(403, /does not answer pages from/, attachTo(s.port, path, { origin }));
  }
  await refused(400, /cols must be a whole number from 1 to 9999, got 0/, attachTo(s.port, attachPathOf(s.thread.id, "cols=0&rows=30")));
  await refused(400, /rows must be a whole number/, attachTo(s.port, attachPathOf(s.thread.id, "cols=80")));
  await refused(400, /term must be a terminal type/, attachTo(s.port, attachPathOf(s.thread.id, "cols=80&rows=24&term=x%20y")));
  for (const terminal of ["", "p1", "w1:p1", "t1%3Breboot", "%24(id)", "vps%2Ft3"]) {
    await refused(400, /^terminal must be a Herdr Core terminal such as t7, got /, attachTo(s.port, attachPathOf(s.thread.id, `cols=80&rows=24&terminal=${terminal}`)));
  }
  await refused(404, /^no thread th-missing$/, attachTo(s.port, attachPathOf("th-missing")));
  assert.equal(s.streams.length, 0, "no refusal reached the probe");

  for (const headers of [{}, { origin: `http://127.0.0.1:${s.port}` }]) {
    const a = await attachTo(s.port, path, headers);
    assert.ok("ws" in a, `admitted with ${JSON.stringify(headers)}`);
    a.ws.close();
    await a.closed;
  }

  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/archive`)).status, 200);
  await refused(409, new RegExp(`^thread ${s.thread.id} is archived, so its pylon stays paused\\. \`nexus unarchive ${s.thread.id}\` opens it again$`), attachTo(s.port, path));
});

test("an attach to a pylon running on the boot a settle sealed waits, opening nothing, until another boot runs", async (t) => {
  let now = 1_000;
  let polls = 0;
  const sleepers: (() => void)[] = [];
  const fakeSleep = (_ms: number, waitSignal?: AbortSignal) => new Promise<void>((resolve) => {
    polls++;
    if (waitSignal?.aborted) return resolve();
    sleepers.push(resolve);
    waitSignal?.addEventListener("abort", () => resolve(), { once: true });
  });
  const advance = () => {
    now += fastAttach.pollMs;
    for (const wake of sleepers.splice(0)) wake();
  };
  const s = await withThread(t, { attachTiming: { ...fastAttach, now: () => now, sleep: fakeSleep } });
  const pipe = fakePipe();
  s.probePipes(async () => pipe.stream);
  observeRunning(s, {});
  s.registry.threads.sealBoot(s.thread.pylonId, defaultBootedAt);
  const a = await attachTo(s.port, attachPathOf(s.thread.id, "cols=100&rows=30"));
  assert.ok("ws" in a);
  await until("the attach polled the sealed boot", () => polls >= 1);
  advance();
  await until("the attach polled the sealed boot again", () => polls >= 2);
  assert.deepEqual([a.received.some((m) => (m as { type: string }).type === "attached"), s.streams.length], [false, 0], "no terminal opens on the sealed boot");
  s.registry.threads.ingested(testObservation(node, { pylons: [runningPylon(s.thread.pylonId, { bootedAt: "2027-01-01T00:05:00Z" })] }), []);
  advance();
  await until("the attached message", () => a.received.some((m) => (m as { type: string }).type === "attached"));
  assert.equal(s.streams.length, 1);
  a.ws.close();
});

test("an attach wakes the pylon, waits for it, and carries keys, resizes and output until Herdr exits", async (t) => {
  let now = 1_000;
  let polls = 0;
  const sleepers: (() => void)[] = [];
  const fakeSleep = (_ms: number, waitSignal?: AbortSignal) => new Promise<void>((resolve) => {
    polls++;
    if (waitSignal?.aborted) return resolve();
    sleepers.push(resolve);
    waitSignal?.addEventListener("abort", () => resolve(), { once: true });
  });
  const advance = () => {
    now += fastAttach.pollMs;
    for (const wake of sleepers.splice(0)) wake();
  };
  const s = await withThread(t, { attachTiming: { ...fastAttach, now: () => now, sleep: fakeSleep } });
  const pipe = fakePipe();
  let running = false;
  s.probePipes(async () => {
    if (!running) throw Object.assign(new Error("rj-firebat: not running"), { code: "not-running" });
    return pipe.stream;
  });
  const before = Date.now();
  const a = await attachTo(s.port, attachPathOf(s.thread.id, "cols=100&rows=30&term=xterm-ghostty"));
  assert.ok("ws" in a);
  await until("a waiting message", () => a.received.length >= 1);
  await until("the attach polled", () => polls >= 1);
  assert.deepEqual(a.received, [{ type: "waiting", pylon: "unknown" }]);
  assert.ok(s.registry.threads.thread(s.thread.id)!.lastHumanActivityAt >= before, "attaching is human activity");
  assert.ok(s.woken.includes(node), "and wakes the node");
  observeRunning(s, {});
  running = true;
  advance();
  await until("the attached message", () => a.received.length >= 2);
  assert.deepEqual(a.received[1], { type: "attached" });

  const [pylonId, argv] = s.streams.at(-1)!;
  assert.equal(pylonId, s.thread.pylonId);
  assert.deepEqual([argv[0], argv[1], argv[3], ...argv.slice(5)], ["python3", "-c", "guest-terminal.py", "100", "30", "xterm-ghostty", "sh", "-c", attachScript, "attach", ""]);
  const relayBytes = Number(argv[4]);
  await until("the relay's source", () => pipe.stdin().length >= relayBytes);
  assert.match(pipe.stdin().subarray(0, relayBytes).toString(), /^# A program on a pty in a pylon/);

  a.ws.send(Buffer.from("ls\r"));
  a.ws.send(encodeMessage({ type: "resize", size: terminalSize(140, 40) }));
  const frames = Buffer.from([0, 0, 0, 0, 3, ...Buffer.from("ls\r"), 1, 0, 0, 0, 4, 0, 140, 0, 40]);
  await until("the key and resize frames", () => pipe.stdin().length >= relayBytes + frames.length);
  assert.deepEqual(pipe.stdin().subarray(relayBytes), frames);

  pipe.print("herdr screen");
  await until("the output", () => a.received.length >= 3);
  pipe.exit(0);
  assert.equal(await a.closed, 1000);
  assert.deepEqual(a.received.slice(2), ["herdr screen", { type: "exit", code: 0 }]);
});

test("a Claude worker's attach lands in the terminal of its Claude session, one that names a terminal lands there, and a Nexus agent thread's in Core's picker", async (t) => {
  const s = await withThread(t, { attachTiming: fastAttach });
  const started = await s.call("POST", "/v1/threads", { project: "acme", title: "Claude worker", claude: "fix it" });
  const claude = { ...s, thread: started.body as Thread };
  claudeWorkerAt(s.registry, claude.thread.id, "started", { session: claudeSession });
  const session = (terminal: string, harness: "shell" | "claude-code", harnessSessionId: string | null) => ({ id: terminal, state: "running" as const, terminal, harness, harnessSessionId, status: "idle" as const, title: "x", message: null });
  observeRunning(claude, {});
  s.registry.threads.apply({ record: "sessions", pylonId: claude.thread.pylonId, sessions: [session("t1", "shell", null), session("t2", "claude-code", "another-session"), session("t3", "claude-code", claudeSession)] });
  s.probePipes(async (argv) => argv[0] === "python3" ? fakePipe().stream : processStream("true", [], () => {}));
  const landsIn = async (thread: string, query?: string) => {
    const a = await attachTo(s.port, attachPathOf(thread, query));
    assert.ok("ws" in a);
    await until("attached", () => a.received.length === 1);
    a.ws.close();
    await a.closed;
    return s.streams.findLast(([, argv]) => argv[0] === "python3")![1].slice(8);
  };
  assert.deepEqual(await landsIn(claude.thread.id), ["sh", "-c", attachScript, "attach", "t3"]);
  assert.deepEqual(await landsIn(claude.thread.id, "cols=100&rows=30&terminal=t1"), ["sh", "-c", attachScript, "attach", "t1"], "an argument, never the script's text");
  observeRunning(s, {});
  assert.deepEqual(await landsIn(s.thread.id), ["sh", "-c", attachScript, "attach", ""]);
});

test("deleting a thread ends its attach as a conflict, and a closing API ends one with 1001", async (t) => {
  const s = await withThread(t, { attachTiming: fastAttach });
  observeRunning(s, {});
  const pipes: ReturnType<typeof fakePipe>[] = [];
  s.probePipes(async () => {
    pipes.push(fakePipe());
    return pipes.at(-1)!.stream;
  });

  const deleted = await attachTo(s.port, attachPathOf(s.thread.id));
  assert.ok("ws" in deleted);
  await until("attached", () => deleted.received.length === 1);
  assert.equal((await s.call("DELETE", `/v1/threads/${s.thread.id}`)).status, 200);
  assert.equal(await deleted.closed, 1000);
  assert.deepEqual(deleted.received.at(-1), { type: "error", kind: "conflict", message: `thread ${s.thread.id} is deleted` });

  const other = await withThread(t, { attachTiming: fastAttach });
  observeRunning(other, {});
  other.probePipes(async () => fakePipe().stream);
  const stopping = await attachTo(other.port, attachPathOf(other.thread.id));
  assert.ok("ws" in stopping);
  await until("attached", () => stopping.received.length === 1);
  await other.close();
  assert.equal(await stopping.closed, 1001);
  assert.equal((stopping.received.at(-1) as { kind: string }).kind, "unreachable");
});

test("a closing API gives up on a terminal whose node stopped answering after its wait, and opens none for an upgrade it was admitting", async (t) => {
  const s = await withThread(t, { attachTiming: fastAttach, closeWaitMs: 100 });
  observeRunning(s, {});
  let opened = 0;
  s.probePipes(async () => {
    opened++;
    // Its hang-up never ends, as a node that stopped answering would leave it.
    return { ...fakePipe().stream, async close() {} };
  });
  const stuck = await attachTo(s.port, attachPathOf(s.thread.id));
  assert.ok("ws" in stuck);
  await until("attached", () => stuck.received.length === 1);

  const whois = s.holdWhois();
  const admitting = attachTo(s.port, attachPathOf(s.thread.id));
  await whois.asked;
  const closing = s.close();
  whois.release();
  assert.equal(await Promise.race([closing.then(() => "closed"), sleep(60_000, "still closing", { ref: false })]), "closed");
  assert.equal(await stuck.closed, 1006, "the stuck terminal's socket is dropped");
  const late = await admitting;
  assert.ok("status" in late && late.status === 503, JSON.stringify("status" in late ? late : "attached"));
  assert.equal(opened, 1, "no terminal opened for the upgrade that was still at whois");
});

test("a closing API drops an upgrade whose whois never returns after its wait", async (t) => {
  const s = await withThread(t, { attachTiming: fastAttach, closeWaitMs: 100 });
  const whois = s.holdWhois();
  const stalled = attachTo(s.port, attachPathOf(s.thread.id)).then(() => "answered", () => "dropped");
  await whois.asked;
  const closing = await Promise.race([s.close().then(() => "closed"), sleep(60_000, "still closing", { ref: false })]);
  whois.release();
  assert.equal(closing, "closed");
  assert.equal(await stalled, "dropped", "the upgrade's socket was dropped, not answered");
});

test("an upgrade the API serves no WebSocket for is handled as an ordinary request", async (t) => {
  const s = await withThread(t);
  const upgrade = { connection: "upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" };
  assert.equal((await s.call("GET", "/v1/projects", undefined, upgrade)).status, 200);
  const other = await s.call("GET", attachPathOf(s.thread.id), undefined, { connection: "upgrade", upgrade: "h2c" });
  assert.deepEqual(other, { status: 426, body: { error: "the attach route answers only a WebSocket upgrade", code: "upgrade-required", retryable: false } });
});

test("a terminal takes a place among the streams and among its caller's share of them, and a GET of the attach route that does not upgrade answers the refusal the upgrade gets, which a browser's WebSocket cannot read", async (t) => {
  const s = await withThread(t, { attachTiming: fastAttach });
  const [mine, theirs] = [await streamsAs(s, [laptop], `/v1/threads/${s.thread.id}/events`), await streamsAs(s, [phone], `/v1/threads/${s.thread.id}/events`)];
  t.after(() => { for (const stream of mine) stream.close(); });
  const refusedAlike = async (error: string) => {
    const refusal = { error, code: null, retryable: false };
    assert.deepEqual(await attachTo(s.port, attachPathOf(s.thread.id)), { status: 503, body: refusal });
    assert.deepEqual(await s.call("GET", attachPathOf(s.thread.id)), { status: 503, body: refusal });
  };
  await refusedAlike(`${maxStreams} streams are open, the most this control plane serves at once`);
  for (const stream of theirs) stream.close();
  await until("the phone's streams gave their places back", () => s.fake.watching(s.thread.id) === maxStreamsPerCaller);
  await refusedAlike(`${maxStreamsPerCaller} streams of ${laptop} are open, the most one caller holds at once`);
  s.callAs(phone);
  const other = await attachTo(s.port, attachPathOf(s.thread.id));
  assert.ok("ws" in other, "another caller's terminal opens");
  other.ws.close();
  await other.closed;
  s.callAs(laptop);
  mine.pop()!.close();
  await until("a closed stream frees its place", async () => (await s.call("GET", attachPathOf(s.thread.id))).status === 426);
  assert.equal((await s.call("GET", `/v1/threads/${s.thread.id}/attach?cols=0&rows=30`)).status, 400, "a bad query is refused as the upgrade refuses it");
});

test("a non-Claude worker's attach lands in the terminal of its own harness session", async (t) => {
  const s = await withThread(t, { attachTiming: fastAttach });
  const started = await s.call("POST", "/v1/threads", { project: "acme", title: "Codex worker", agent: "codex", message: "fix it" });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const codex = { ...s, thread: started.body as Thread };
  const codexSession = "codex-session-1";
  claudeWorkerAt(s.registry, codex.thread.id, "started", { session: codexSession });
  observeRunning(codex, {});
  s.registry.threads.apply({
    record: "sessions",
    pylonId: codex.thread.pylonId,
    sessions: [
      { id: "t1", state: "running", terminal: "t1", harness: "claude-code", harnessSessionId: codexSession, status: "idle", title: "wrong harness", message: null },
      { id: "t4", state: "running", terminal: "t4", harness: "codex", harnessSessionId: codexSession, status: "idle", title: "codex", message: null },
    ],
  });
  s.probePipes(async (argv) => argv[0] === "python3" ? fakePipe().stream : processStream("true", [], () => {}));
  const a = await attachTo(s.port, attachPathOf(codex.thread.id));
  assert.ok("ws" in a);
  await until("attached", () => a.received.length === 1);
  a.ws.close();
  await a.closed;
  assert.deepEqual(s.streams.findLast(([, argv]) => argv[0] === "python3")![1].slice(8), ["sh", "-c", attachScript, "attach", "t4"]);
});
