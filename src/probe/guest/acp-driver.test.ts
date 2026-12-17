/**
 * The `acp` driver and the pylon's ACP bridge (images/pylon/nexus-acp-bridge.mjs), with the fake agent
 * (src/test-support/fake-acp-agent.mjs) that replays spike W0's logs of `agy acp`. The guest runs each command on
 * this machine, with a home of its own, and a local server stands in for the host bridge that takes the turn events.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { Guest } from "../../backends/backend.ts";
import { unusedGuest } from "../../test-support/fake-guest.ts";
import type { WorkerEntry } from "../../contract/worker-entry.ts";
import { personWrote, type Conversation, type Message } from "../../control/agent-conversation.ts";
import { tokenBlocks } from "../../control/agent-protocol.ts";
import { until } from "../../test-support/kit.ts";
import { acpDriver } from "./acp-driver.ts";

const bridge = fileURLToPath(new URL("../../../images/pylon/nexus-acp-bridge.mjs", import.meta.url));
const fakeAgent = fileURLToPath(new URL("../../test-support/fake-acp-agent.mjs", import.meta.url));
const linuxOnly = { skip: process.platform !== "linux" && "the bridge listens on a Linux abstract socket" };

type Traced = { pid: number } | { t: number; dir: ">" | "<"; msg: Record<string, any>; busy?: true };

/** The texts that a fixture's prompts sent, in order. */
function recordedPrompts(scenario: string): string[] {
  const dir = new URL("../../test-support/acp-fixtures/", import.meta.url);
  const name = readdirSync(dir).find((n) => n.startsWith(`${scenario}-`))!;
  return readFileSync(new URL(name, dir), "utf8").trim().split("\n").map((l) => JSON.parse(l))
    .flatMap((l) => l.dir === ">" && l.msg.method === "session/prompt" ? [l.msg.params.prompt[0].text as string] : []);
}
const [edit, toCancel, ready] = recordedPrompts("tool") as [string, string, string];
/** An agent session no handoff placed, which a start that already has one ignores. */
const laptopSessionNotPlaced = "c0ffee00-0000-4000-8000-000000000000";

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const bridgeUp = (workers: string, id: string): Promise<boolean> => new Promise((resolve) => {
  const socket = createConnection(`\0nexus-acp-${createHash("sha256").update(join(workers, id)).digest("hex").slice(0, 24)}`);
  socket.once("connect", () => { socket.destroy(); resolve(true); });
  socket.once("error", () => resolve(false));
});

/** The processes whose HOME is `home`, such as an outbox sender a bridge started. */
const runningUnder = (home: string): string[] => readdirSync("/proc").filter((pid) => /^\d+$/.test(pid) && (() => {
  try { return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(`HOME=${home}`); } catch { return false; }
})());

/** A pylon with one ACP worker session: the driver, the guest it runs in, and what the bridge and the agent left. */
async function pylon(t: TestContext, env: NodeJS.ProcessEnv = {}) {
  const home = await mkdtemp(join(tmpdir(), "nexus-acp-"));
  const events: { kind: string; session?: string; promptSha256?: string }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    events.push(JSON.parse(body));
    res.writeHead(200).end();
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const trace = join(home, "trace.jsonl");
  const environment = {
    ...process.env, HOME: home, NEXUS_API: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    PATH: `${dirname(process.execPath)}:${process.env.PATH}`, NEXUS_FAKE_ACP_SPEED: "20", NEXUS_FAKE_ACP_TRACE: trace, ...env,
  };
  const traced = (): Traced[] => existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  t.after(async () => {
    const pids = traced().flatMap((line) => "pid" in line ? [line.pid] : []);
    for (const pid of pids) try { process.kill(pid, "SIGKILL"); } catch {}
    const sessions = new Set<string>([session]);
    if (existsSync(workers)) for (const name of readdirSync(workers)) if (name.endsWith(".jsonl") || name.endsWith(".json")) sessions.add(name.replace(/\.jsonl?$/, ""));
    // Each bridge ends once its agent has, freeing its abstract socket, and removing the home it ran under, which a test may
    // move out of `home`, stops the outbox sender it started. Removed any earlier, the bridge's last event writes it again.
    await until("bridges exit", async () => pids.every((pid) => !alive(pid)) && (await Promise.all([...sessions].map((id) => bridgeUp(workers, id)))).every((up) => !up), 5_000).catch(() => {});
    server.closeAllConnections();
    server.close();
    for (const dir of new Set([home, environment.HOME ?? home])) await rm(dir, { recursive: true, force: true, maxRetries: 10 });
  });
  const guest: Guest = {
    exec: (argv, { timeoutMs }) => new Promise((resolve) => {
      execFile(argv[0]!, argv.slice(1), { env: environment, cwd: home, timeout: timeoutMs, encoding: "utf8" }, (err, stdout, stderr) => {
        resolve({ exitCode: err === null ? 0 : typeof err.code === "number" ? err.code : null, output: stdout + stderr, truncated: false });
      });
    }),
    async writeFiles(files) {
      for (const f of files) {
        await mkdir(dirname(f.path), { recursive: true });
        await writeFile(f.path, f.content, { mode: f.mode });
      }
    },
    ...unusedGuest,
  };
  const workers = `${home}/.nexus/workers` as const;
  const session = randomUUID();
  const log = `${workers}/${session}.jsonl`;
  const entries = (): WorkerEntry[] => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  return {
    session, log, events, traced, entries,
    guest, driver: acpDriver([process.execPath, fakeAgent], { bridge, workers: workers as `/${string}` }),
    kinds: () => entries().map((e) => e.kind),
    /** The methods sent to the agent, by each agent process in turn. */
    sentByProcess: () => traced().reduce<string[][]>((all, l) => "pid" in l ? [...all, []] : l.dir === ">" && typeof l.msg.method === "string" ? [...all.slice(0, -1), [...all.at(-1)!, l.msg.method]] : all, []),
    turns: () => entries().filter((e) => e.kind === "turn").length,
  };
}

const conversationOf = (entries: readonly WorkerEntry[]): Conversation => ({
  messages: entries.flatMap((e): Message[] => e.kind === "reply" ? [{ role: "assistant", text: e.text }] : e.kind === "prompt" ? [{ role: "user", person: e.from === "person", at: e.at }] : []),
  failure: null,
});

test("a send writes a prompt, a reply, its tokens and a turn, and a repeat of its request ID writes nothing", linuxOnly, async (t) => {
  const p = await pylon(t);
  assert.deepEqual(await p.driver.send(p.guest, { session: p.session, text: ready, requestId: "r-1" }), { outcome: "sent", terminal: p.log, resumed: true });
  await until("the turn ends", () => p.turns() === 1);
  const [prompt, reply, usage] = p.entries();
  assert.deepEqual(p.kinds(), ["prompt", "reply", "usage", "turn"]);
  assert.deepEqual(prompt, { kind: "prompt", at: prompt!.at, text: ready, from: "person" });
  assert.deepEqual(reply, { kind: "reply", at: reply!.at, text: "ready" });
  assert.deepEqual(usage, { kind: "usage", at: usage!.at, input: 2597, output: 34, cacheWrite: 0, cacheRead: 8072 }, "the tokens the recorded answer counted");

  assert.deepEqual(await p.driver.send(p.guest, { session: p.session, text: ready, requestId: "r-1" }), { outcome: "sent", terminal: p.log, resumed: false });
  assert.equal(p.entries().length, 4, "the repeat wrote nothing");
  assert.equal(p.sentByProcess().flat().filter((m) => m === "session/prompt").length, 1, "and sent the agent nothing");

  await until("both turn events reach the host", () => p.events.length === 2);
  assert.deepEqual(p.events.map(({ kind, session, promptSha256 }) => ({ kind, session, promptSha256 })), [
    { kind: "session.turn-started", session: p.session, promptSha256: createHash("sha256").update(ready).digest("hex") },
    { kind: "session.turn-ended", session: p.session, promptSha256: undefined },
  ]);
});

test("the log is in the folder the driver names, not under the home of whoever runs the bridge, as on a Docker pylon whose commands run as root", linuxOnly, async (t) => {
  const rootHome = await mkdtemp(join(tmpdir(), "nexus-acp-root-"));
  const p = await pylon(t, { HOME: rootHome });
  // Registered after pylon's teardown, so it runs once the agent is killed and the bridge has reported its end.
  t.after(async () => {
    await until("nothing the test started runs under its home", () => runningUnder(rootHome).length === 0, 5_000);
    assert.equal(existsSync(rootHome), false, "no outbox was written into the home after the test removed it");
  });
  assert.deepEqual(await p.driver.send(p.guest, { session: p.session, text: ready }), { outcome: "sent", terminal: p.log, resumed: true });
  await until("the turn ends", () => p.turns() === 1, 15_000);
  assert.deepEqual(p.kinds(), ["prompt", "reply", "usage", "turn"]);
  assert.equal(existsSync(join(rootHome, ".nexus", "workers")), false);
});

test("a send during a turn is held as a queue entry, the agent gets one prompt at a time, and each turn ends after its own prompt's last update", linuxOnly, async (t) => {
  // The first turn takes 6 s at this pace, so the second send, a process start later, lands inside it even on a loaded machine.
  const p = await pylon(t, { NEXUS_FAKE_ACP_SPEED: "2" });
  assert.equal((await p.driver.send(p.guest, { session: p.session, text: edit })).outcome, "sent");
  assert.equal((await p.driver.send(p.guest, { session: p.session, text: ready })).outcome, "queued");
  await until("both turns end", () => p.turns() === 2);
  assert.deepEqual(p.kinds(), ["prompt", "queue", "tool", "result", "tool", "result", "reply", "usage", "turn", "queue", "prompt", "reply", "usage", "turn"]);
  const e = p.entries();
  assert.deepEqual([e[1], e[9]].map((q) => q!.kind === "queue" && [q.op, q.text]), [["enqueue", ready], ["dequeue", ready]]);
  assert.deepEqual(e[2], { kind: "tool", at: e[2]!.at, id: "call_17771639809232859783", name: "write_file", input: { Content: "pylon-w0\n", Overwrite: true, Path: "/home/user/acp-work/w0-note.txt" } });
  assert.deepEqual(e[5], { kind: "result", at: e[5]!.at, toolUseId: "call_12092584909454011514", output: "Command exited with code 0.\n\nCommand output:\n9 w0-note.txt\r\n", isError: false });
  assert.equal(e[6]!.kind === "reply" && e[6].text, "Created [w0-note.txt](file:///home/user/acp-work/w0-note.txt) and ran `wc -c w0-note.txt`, which output `9 w0-note.txt`.", "three chunks make one reply");
  assert.equal(e[11]!.kind === "reply" && e[11].text, "ready");

  const prompts = p.traced().filter((l) => "msg" in l && l.dir === ">" && l.msg.method === "session/prompt");
  assert.equal(prompts.length, 2);
  assert.ok(prompts.every((l) => !("busy" in l)), "no prompt reached the agent while another ran");
  const allowed = p.traced().filter((l) => "msg" in l && l.dir === ">" && l.msg.result?.outcome?.optionId === "allow");
  assert.equal(allowed.length, 2, "both permission requests were allowed");
});

test("an interrupt cancels the running turn, a second finds the agent idle, and the next send runs", linuxOnly, async (t) => {
  const p = await pylon(t);
  await p.driver.send(p.guest, { session: p.session, text: toCancel });
  await until("the command starts", () => p.kinds().includes("tool"));
  assert.equal(await p.driver.interrupt(p.guest, p.session), "interrupted");
  await until("the turn ends", () => p.turns() === 1);
  assert.deepEqual(p.kinds(), ["prompt", "tool", "result", "usage", "notice", "turn"]);
  const [, , result, , notice] = p.entries();
  assert.equal(result!.kind === "result" && result.isError, true);
  assert.match(result!.kind === "result" ? result.output : "", /^Command was terminated by signal or canceled/);
  assert.deepEqual(notice, { kind: "notice", at: notice!.at, tone: "info", text: "the turn ended: cancelled" });
  assert.equal(await p.driver.interrupt(p.guest, p.session), "idle");
  assert.equal(await p.driver.interrupt(p.guest, randomUUID()), "not-running", "no bridge serves another session");

  assert.equal((await p.driver.send(p.guest, { session: p.session, text: ready })).outcome, "sent");
  await until("the next turn ends", () => p.turns() === 2);
  assert.deepEqual(p.kinds().slice(6), ["prompt", "reply", "usage", "turn"]);
});

test("a killed agent reports session.ended, and a restart loads its session, sets its model again and writes none of the replay", linuxOnly, async (t) => {
  const p = await pylon(t);
  await p.driver.send(p.guest, { session: p.session, text: ready, model: "claude-sonnet-5-5-low" });
  await until("the turn ends", () => p.turns() === 1);
  const [{ pid }] = p.traced() as [{ pid: number }];
  process.kill(pid, "SIGKILL");
  await until("the bridge reports the session ended", () => p.events.some((e) => e.kind === "session.ended" && e.session === p.session));
  const before = p.entries();
  assert.deepEqual(before.at(-1), { kind: "notice", at: before.at(-1)!.at, tone: "error", text: `${process.execPath} exited with SIGKILL` });
  assert.equal(personWrote(conversationOf(before)), false);

  assert.deepEqual(await p.driver.send(p.guest, { session: p.session, text: ready }), { outcome: "sent", terminal: p.log, resumed: true });
  await until("the next turn ends", () => p.turns() === 2);
  const after = p.entries();
  assert.deepEqual(after.slice(0, before.length), before, "the load added nothing to the log");
  assert.deepEqual(after.slice(before.length).map((e) => e.kind), ["prompt", "reply", "usage", "turn"]);

  assert.deepEqual(p.sentByProcess(), [
    ["initialize", "session/new", "session/set_model", "session/prompt"],
    ["initialize", "session/load", "session/set_model", "session/prompt"],
  ], "the model is set again after the load, before the prompt");
  const lines = p.traced().filter((l): l is Extract<Traced, { msg: object }> => "msg" in l);
  const opened = lines.find((l) => l.dir === "<" && typeof l.msg.result?.sessionId === "string")!.msg.result.sessionId;
  const load = lines.find((l) => l.dir === ">" && l.msg.method === "session/load")!;
  assert.equal(load.msg.params.sessionId, opened, "the bridge loads the ID the agent made, not one of its own");
  const loadAnswer = lines.findIndex((l, i) => i > lines.indexOf(load) && l.dir === "<" && l.msg.id === load.msg.id);
  assert.ok(lines.slice(lines.indexOf(load), loadAnswer).some((l) => l.msg.params?.update?.sessionUpdate === "agent_message_chunk"), "the agent replayed the first turn before it answered the load");
  assert.equal(lines.find((l) => l.dir === ">" && l.msg.method === "session/set_model" && lines.indexOf(l) > loadAnswer)?.msg.params.modelId, "claude-sonnet-5-5-low");
});

test("text a restarted agent sends after its load answers, before it reads the prompt, is an info notice before the turn and no part of the reply", linuxOnly, async (t) => {
  const said = "Warning: 2 settings in config.toml are ignored.\n";
  const p = await pylon(t, { NEXUS_FAKE_ACP_ON_LOAD: said });
  await p.driver.send(p.guest, { session: p.session, text: ready });
  await until("the turn ends", () => p.turns() === 1);
  const [{ pid }] = p.traced() as [{ pid: number }];
  process.kill(pid, "SIGKILL");
  await until("the bridge reports the session ended", () => p.events.some((e) => e.kind === "session.ended"));
  const before = p.entries();

  await p.driver.send(p.guest, { session: p.session, text: ready });
  await until("the next turn ends", () => p.turns() === 2);
  const after = p.entries();
  assert.deepEqual(after.slice(0, before.length), before, "the load added nothing to the log");
  assert.deepEqual(after.slice(before.length).map((e) => e.kind), ["notice", "prompt", "reply", "usage", "turn"]);
  const [notice, , reply] = after.slice(before.length);
  assert.deepEqual(notice, { kind: "notice", at: notice!.at, tone: "info", text: said });
  assert.deepEqual(reply, { kind: "reply", at: reply!.at, text: "ready" });
});

test("a send held when the agent dies is sent when the bridge starts again, and a repeat of its request ID sends nothing more", linuxOnly, async (t) => {
  const p = await pylon(t);
  await p.driver.send(p.guest, { session: p.session, text: toCancel });
  assert.equal((await p.driver.send(p.guest, { session: p.session, text: ready, requestId: "r-held" })).outcome, "queued");
  const [{ pid }] = p.traced() as [{ pid: number }];
  process.kill(pid, "SIGKILL");
  await until("the bridge reports the session ended", () => p.events.some((e) => e.kind === "session.ended"));

  assert.deepEqual(await p.driver.send(p.guest, { session: p.session, text: ready, requestId: "r-held" }), { outcome: "queued", terminal: p.log, resumed: true });
  await until("the held send's turn ends", () => p.turns() === 1);
  assert.deepEqual(p.kinds().filter((k) => k !== "tool" && k !== "result"), ["prompt", "queue", "notice", "queue", "prompt", "reply", "usage", "turn"]);
  assert.deepEqual(p.entries().filter((e) => e.kind === "prompt").map((e) => e.kind === "prompt" && e.text), [toCancel, ready]);
  assert.deepEqual(p.sentByProcess()[1], ["initialize", "session/load", "_nexus/barrier", "session/prompt"], "the restarted agent got the held text once");
});

/** The agent session a bridge's state holds for `session`, which the bridge got from `session/new` or a load. */
const agentSessionOf = (log: string, session: string): string => JSON.parse(readFileSync(join(dirname(log), `${session}.json`), "utf8")).agentSession;
const entriesOf = (log: string, session: string): WorkerEntry[] => readFileSync(join(dirname(log), `${session}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));

/** A session made on "the laptop", whose first prompt holds a made-up word, and the agent session a handoff names. */
async function laptopSession(p: Awaited<ReturnType<typeof pylon>>): Promise<string> {
  await p.driver.send(p.guest, { session: p.session, text: "the word is lantern" });
  await until("the laptop's turn ends", () => p.turns() === 1);
  return agentSessionOf(p.log, p.session);
}

test("a handoff's first start loads the session it names, writes none of the replay, reports no turn for it, and its agent recalls the conversation", linuxOnly, async (t) => {
  const p = await pylon(t);
  const placed = await laptopSession(p);
  const handedOff = randomUUID();
  const launch = { session: handedOff, text: "recall", requestId: `launch:${handedOff}`, load: placed };
  assert.deepEqual(await p.driver.send(p.guest, launch), { outcome: "sent", terminal: join(dirname(p.log), `${handedOff}.jsonl`), resumed: true });
  await until("the handed-off turn ends", () => entriesOf(p.log, handedOff).some((e) => e.kind === "turn"));
  assert.deepEqual(entriesOf(p.log, handedOff).map((e) => e.kind === "reply" ? e.text : e.kind), ["prompt", "the word is lantern", "usage", "turn"], "the replay wrote nothing, and the agent answered from the loaded conversation");
  assert.equal(agentSessionOf(p.log, handedOff), placed, "the state holds the loaded session, as one from session/new");
  await until("the turn events reach the host", () => p.events.filter((e) => e.session === handedOff).length === 2);
  assert.deepEqual(p.events.filter((e) => e.session === handedOff).map((e) => e.kind), ["session.turn-started", "session.turn-ended"], "the replay reported no turn");
  assert.deepEqual(p.sentByProcess()[1], ["initialize", "session/load", "_nexus/barrier", "session/prompt"]);

  assert.deepEqual(await p.driver.send(p.guest, launch), { outcome: "sent", terminal: join(dirname(p.log), `${handedOff}.jsonl`), resumed: false });
  assert.equal(entriesOf(p.log, handedOff).length, 4, "a repeated launch request writes nothing");
  assert.equal(p.sentByProcess()[1]!.filter((m) => m === "session/prompt").length, 1, "and sends the agent nothing");
});

test("text a handoff's agent sends after the first start's load answers is an info notice before the turn, and the replay still writes nothing", linuxOnly, async (t) => {
  const said = "Warning: 2 settings in config.toml are ignored.\n";
  const p = await pylon(t, { NEXUS_FAKE_ACP_ON_LOAD: said });
  const placed = await laptopSession(p);
  const handedOff = randomUUID();
  await p.driver.send(p.guest, { session: handedOff, text: "recall", requestId: `launch:${handedOff}`, load: placed });
  await until("the handed-off turn ends", () => entriesOf(p.log, handedOff).some((e) => e.kind === "turn"));
  const entries = entriesOf(p.log, handedOff);
  assert.deepEqual(entries.map((e) => e.kind === "reply" ? e.text : e.kind), ["notice", "prompt", "the word is lantern", "usage", "turn"]);
  assert.deepEqual(entries[0], { kind: "notice", at: entries[0]!.at, tone: "info", text: said });
});

test("a handoff's load that replays nothing fails the start and names the session, since its conversation did not arrive", linuxOnly, async (t) => {
  const p = await pylon(t);
  await p.driver.send(p.guest, { session: p.session, text: toCancel });
  await until("the agent made its session", () => p.traced().some((l) => "msg" in l && l.msg.method === "session/prompt"));
  const empty = agentSessionOf(p.log, p.session);
  const [{ pid }] = p.traced() as [{ pid: number }];
  process.kill(pid, "SIGKILL");
  await until("the bridge reports the session ended", () => p.events.some((e) => e.kind === "session.ended"));

  const handedOff = randomUUID();
  await assert.rejects(p.driver.send(p.guest, { session: handedOff, text: "recall", requestId: `launch:${handedOff}`, load: empty }), {
    message: new RegExp(`nexus-acp-bridge: the agent replayed nothing when it loaded session ${empty}, so the conversation the handoff placed did not arrive`),
  });
  assert.deepEqual(p.sentByProcess()[1], ["initialize", "session/load"]);
  assert.ok(!existsSync(join(dirname(p.log), `${handedOff}.jsonl`)), "and writes no entry");
});

test("a handoff's load that replays only what an agent sends of any session, its commands, fails the start as one that replays nothing", linuxOnly, async (t) => {
  const p = await pylon(t);
  const agent = `require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method, params } = JSON.parse(line);
    const out = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
    if (method === "session/load") out({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "available_commands_update", availableCommands: [] } } });
    out({ id, result: { models: { availableModels: [{ modelId: "m" }] } } });
  });`;
  const driver = acpDriver([process.execPath, "-e", agent], { bridge, workers: dirname(p.log) as `/${string}` });
  await assert.rejects(driver.send(p.guest, { session: p.session, text: "recall", requestId: `launch:${p.session}`, load: "s-empty" }), {
    message: /nexus-acp-bridge: the agent replayed nothing when it loaded session s-empty, so the conversation the handoff placed did not arrive/,
  });
});

test("a restart after a handoff loads the session its state names, ignores --load, and a repeated launch request sends nothing", linuxOnly, async (t) => {
  const p = await pylon(t);
  const placed = await laptopSession(p);
  const handedOff = randomUUID();
  const launch = { session: handedOff, text: "recall", requestId: `launch:${handedOff}`, load: placed };
  await p.driver.send(p.guest, launch);
  await until("the handed-off turn ends", () => entriesOf(p.log, handedOff).some((e) => e.kind === "turn"));
  const pid = (p.traced().filter((l) => "pid" in l) as { pid: number }[])[1]!.pid;
  process.kill(pid, "SIGKILL");
  await until("the bridge reports the session ended", () => p.events.some((e) => e.kind === "session.ended" && e.session === handedOff));
  const before = entriesOf(p.log, handedOff);

  assert.deepEqual(await p.driver.send(p.guest, { ...launch, load: laptopSessionNotPlaced }), { outcome: "sent", terminal: join(dirname(p.log), `${handedOff}.jsonl`), resumed: true });
  assert.deepEqual(entriesOf(p.log, handedOff), before, "the restart's load and the repeated request added no entry");
  assert.deepEqual(p.sentByProcess()[2], ["initialize", "session/load", "_nexus/barrier"], "and sent no prompt");
  const loads = p.traced().filter((l): l is Extract<Traced, { msg: object }> => "msg" in l && l.dir === ">" && l.msg.method === "session/load");
  assert.deepEqual(loads.map((l) => l.msg.params.sessionId), [placed, placed], "the restart loads what the state names, not what --load names");
});

test("recorded prints the folder the agent lists a session in, nothing for an agent without session/list, and fails for a session it does not list", linuxOnly, async (t) => {
  const recorded = (p: Awaited<ReturnType<typeof pylon>>, session: string) => p.guest.exec([process.execPath, bridge, "recorded", session, "--", process.execPath, fakeAgent], { cwd: "/", timeoutMs: 30_000 });
  const p = await pylon(t);
  const placed = await laptopSession(p);
  const home = dirname(dirname(dirname(p.log)));
  assert.deepEqual(await recorded(p, placed), { exitCode: 0, output: `${home}\n`, truncated: false }, "the bridge's agent started in the guest's folder, its home here");
  const unlisted = randomUUID();
  assert.deepEqual(await recorded(p, unlisted), { exitCode: 1, output: `nexus-acp-bridge: the agent lists no session ${unlisted}\n`, truncated: false });

  const q = await pylon(t, { NEXUS_FAKE_ACP_NO_LIST: "1" });
  assert.deepEqual(await recorded(q, await laptopSession(q)), { exitCode: 0, output: "", truncated: false });
});

test("a verdict block that the agent splits over chunks is one reply entry, in which tokenBlocks finds one answer", linuxOnly, async (t) => {
  const p = await pylon(t);
  const token = "th-0123456789ab:5f1e2d3c4b5a";
  const verdict = `Reviewed.\n\n\`\`\`verdict\n${JSON.stringify({ token, verdict: "approve", findings: [] })}\n\`\`\``;
  await p.driver.send(p.guest, { session: p.session, text: verdict });
  await until("the turn ends", () => p.turns() === 1);
  const chunks = p.traced().filter((l) => "msg" in l && l.msg.params?.update?.sessionUpdate === "agent_message_chunk");
  assert.ok(chunks.length > 3, `the agent sent ${chunks.length} chunks`);
  const replies = p.entries().flatMap((e) => e.kind === "reply" ? [e.text] : []);
  assert.deepEqual(replies, [verdict]);
  assert.equal(tokenBlocks(replies, "verdict", z.object({ token: z.string(), verdict: z.string() }), token).length, 1);
});

test("a start with a model the agent does not offer fails and lists the ones it does", linuxOnly, async (t) => {
  const p = await pylon(t);
  await assert.rejects(p.driver.send(p.guest, { session: p.session, text: ready, model: "no-such-model" }), {
    message: /: nexus-acp-bridge: the agent offers no model no-such-model\. It offers gemini-4-neon-high, gemini-4-neon-xhigh, .*, claude-sonnet-5-5-low,/,
  });
  assert.deepEqual(p.sentByProcess(), [["initialize", "session/new"]]);
  assert.deepEqual(p.entries(), []);
});

test("a session that opens without models is a failed sign-in, so the start fails and runs no turn", linuxOnly, async (t) => {
  const p = await pylon(t, { NEXUS_FAKE_ACP_SIGNED_OUT: "1" });
  await assert.rejects(p.driver.send(p.guest, { session: p.session, text: ready }), { message: /the agent opened its session without a model list/ });
  assert.deepEqual(p.sentByProcess(), [["initialize", "session/new"]]);
  assert.deepEqual(p.entries(), []);
});

test("the fake agent answers a running prompt end_turn when a second arrives and goes on with the first one's updates, as agy does", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "nexus-fake-acp-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const agent = spawn(process.execPath, [fakeAgent], { env: { ...process.env, HOME: home, NEXUS_FAKE_ACP_SPEED: "5" }, stdio: ["pipe", "pipe", "inherit"] });
  t.after(() => agent.kill("SIGKILL"));
  const got: Record<string, any>[] = [];
  const send = (msg: object) => agent.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
  createInterface({ input: agent.stdout }).on("line", (line) => {
    const msg = JSON.parse(line);
    got.push(msg);
    if (msg.method === "session/request_permission") send({ id: msg.id, result: { outcome: { outcome: "selected", optionId: "allow" } } });
  });
  const answered = (id: number): Record<string, any> | undefined => got.find((m) => m.id === id && !("method" in m));
  send({ id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
  send({ id: 2, method: "session/new", params: { cwd: home, mcpServers: [] } });
  await until("the session opens", () => answered(2) !== undefined);
  const sessionId = answered(2)!.result.sessionId;
  send({ id: 3, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: edit }] } });
  await until("the first prompt's command starts", () => got.some((m) => m.params?.update?.sessionUpdate === "tool_call"));
  send({ id: 4, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: ready }] } });
  await until("the second prompt answers", () => answered(4) !== undefined);

  const [first, second] = [answered(3)!, answered(4)!];
  assert.equal(first.result.stopReason, "end_turn");
  const late = got.slice(got.indexOf(first) + 1, got.indexOf(second)).map((m) => m.params?.update);
  assert.ok(late.some((u) => u?.sessionUpdate === "tool_call_update" && u.status === "completed"), "the first prompt's command finishes after its answer");
  assert.equal(late.filter((u) => u?.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join(""),
    "Created [w0-note.txt](file:///home/user/acp-work/w0-note.txt) and ran `wc -c w0-note.txt`, which output `9 w0-note.txt`.ready",
    "so the first prompt's reply lands inside the second turn");
});

/**
 * An agent that sends a command's output and a cancelled command's end as codex-acp 2.13.0 does, in spike S0's
 * recorded messages (interrogate/handoff/acp-adapters/out/codex-acp-tool.jsonl:49 and codex-acp-cancel.jsonl:34 at f68a8d34): the
 * output only in `_meta.terminal_output_delta`, over two updates, and after a cancel the command's `completed` update
 * between the next prompt's reply chunks.
 */
const codexShapedAgent = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.env.NEXUS_FAKE_ACP_TRACE) appendFileSync(process.env.NEXUS_FAKE_ACP_TRACE, JSON.stringify({ pid: process.pid }) + "\\n");
const out = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
const update = (sessionId, u) => out({ method: "session/update", params: { sessionId, update: u } });
const delta = (id, data) => ({ terminal_output_delta: { data, terminal_id: id } });
const exit = (id) => ({ terminal_exit: { exit_code: 0, signal: null, terminal_id: id } });
const usage = { totalTokens: 22392, inputTokens: 426, cachedReadTokens: 21888, cachedWriteTokens: 0, outputTokens: 78, thoughtTokens: 0 };
let cancelled = null;
let late = null;
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") return out({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  if (method === "session/new") return out({ id, result: { sessionId: "codex-1", models: { currentModelId: "gpt-6-astra", availableModels: [{ modelId: "gpt-6-astra", name: "6 Astra" }] } } });
  if (method === "session/cancel") {
    out({ id: cancelled, result: { stopReason: "cancelled", usage } });
    return;
  }
  if (method !== "session/prompt") return out({ id, error: { code: -32601, message: "Method not found" } });
  const { sessionId, prompt: [{ text }] } = params;
  const tool = (call, command) => update(sessionId, { sessionUpdate: "tool_call", toolCallId: call, name: "exec_command", kind: "execute", title: command, status: "in_progress", content: [{ type: "terminal", terminalId: call }], rawInput: { command }, _meta: { terminal_info: { terminal_id: call } } });
  if (text.startsWith("sleep")) {
    tool("exec-sleep", text);
    cancelled = id;
    late = "exec-sleep";
    return;
  }
  if (text.startsWith("echo")) {
    tool("exec-echo", text);
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "exec-echo", _meta: delta("exec-echo", "al") });
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "exec-echo", status: "completed", _meta: { ...delta("exec-echo", "pha\\n"), ...exit("exec-echo") } });
  }
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "o" } });
  if (late !== null) {
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: late, name: "exec_command", status: "completed", _meta: { ...delta(late, "late\\n"), ...exit(late) } });
    late = null;
  }
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "k" } });
  out({ id, result: { stopReason: "end_turn", usage } });
});
`;

/** The pylon of `pylon`, with a driver whose agent is codexShapedAgent. */
async function codexPylon(t: TestContext) {
  const p = await pylon(t);
  const script = join(dirname(dirname(dirname(p.log))), "codex-shaped-agent.mjs");
  await writeFile(script, codexShapedAgent);
  return { ...p, driver: acpDriver([process.execPath, script], { bridge, workers: dirname(p.log) as `/${string}` }) };
}

test("a command's output that the agent sends only as terminal output deltas is its result entry's output", linuxOnly, async (t) => {
  const p = await codexPylon(t);
  await p.driver.send(p.guest, { session: p.session, text: "echo alpha" });
  await until("the turn ends", () => p.turns() === 1);
  assert.deepEqual(p.kinds(), ["prompt", "tool", "result", "reply", "usage", "turn"]);
  const result = p.entries()[2]!;
  assert.deepEqual(result, { kind: "result", at: result.at, toolUseId: "exec-echo", output: "alpha\n", isError: false });
});

test("a cancelled command that finishes during the next turn writes nothing into it, splits none of its reply and opens no turn", linuxOnly, async (t) => {
  const p = await codexPylon(t);
  await p.driver.send(p.guest, { session: p.session, text: "sleep 43" });
  await until("the command starts", () => p.kinds().includes("tool"));
  assert.equal(await p.driver.interrupt(p.guest, p.session), "interrupted");
  await until("the turn ends", () => p.turns() === 1);
  await p.driver.send(p.guest, { session: p.session, text: "Say ok." });
  await until("the next turn ends", () => p.turns() === 2);
  assert.deepEqual(p.kinds(), ["prompt", "tool", "usage", "notice", "turn", "prompt", "reply", "usage", "turn"], "the late update of the cancelled command writes no result");
  const reply = p.entries()[6]!;
  assert.equal(reply.kind === "reply" && reply.text, "ok", "and splits no reply");
  await until("the second turn's end reaches the host", () => p.events.filter((e) => e.kind === "session.turn-ended").length === 2);
  assert.deepEqual(p.events.map((e) => e.kind), ["session.turn-started", "session.turn-ended", "session.turn-started", "session.turn-ended"]);
});

test("a prompt in flight past the heartbeat interval reports session.heartbeat while the agent sends updates", linuxOnly, async (t) => {
  const p = await pylon(t, { NEXUS_ACP_HEARTBEAT_MS: "100" });
  await p.driver.send(p.guest, { session: p.session, text: edit });
  await until("the turn ends", () => p.turns() === 1);
  await until("the turn end reaches the host", () => p.events.some((e) => e.kind === "session.turn-ended"));
  assert.equal(p.events[0]?.kind, "session.turn-started");
  assert.equal(p.events[0]?.session, p.session);
  assert.equal(p.events.at(-1)?.kind, "session.turn-ended");
  assert.equal(p.events.at(-1)?.session, p.session);
  const middle = p.events.slice(1, -1);
  assert.ok(middle.length >= 1, `expected at least one heartbeat between turn start and end, got ${JSON.stringify(p.events)}`);
  assert.ok(middle.every((e) => e.kind === "session.heartbeat" && e.session === p.session), JSON.stringify(middle));
});

test("a prompt in flight with a silent agent reports no session.heartbeat", linuxOnly, async (t) => {
  const p = await pylon(t, { NEXUS_ACP_HEARTBEAT_MS: "50" });
  const silentAgent = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.env.NEXUS_FAKE_ACP_TRACE) appendFileSync(process.env.NEXUS_FAKE_ACP_TRACE, JSON.stringify({ pid: process.pid }) + "\\n");
const out = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
let inflight = null;
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (method === "initialize") return out({ id, result: { protocolVersion: 1 } });
  if (method === "session/new") return out({ id, result: { sessionId: "silent-1", models: { availableModels: [{ modelId: "m" }] } } });
  if (method === "session/prompt") { inflight = id; return; }
  if (method === "session/cancel") { if (inflight !== null) { out({ id: inflight, result: { stopReason: "cancelled" } }); inflight = null; } return; }
  out({ id, error: { code: -32601, message: "Method not found" } });
});
`;
  const script = join(dirname(dirname(dirname(p.log))), "silent-agent.mjs");
  await writeFile(script, silentAgent);
  const driver = acpDriver([process.execPath, script], { bridge, workers: dirname(p.log) as `/${string}` });
  await driver.send(p.guest, { session: p.session, text: "hang" });
  await until("the turn start reaches the host", () => p.events.some((e) => e.kind === "session.turn-started"));
  assert.equal(await driver.interrupt(p.guest, p.session), "interrupted");
  await until("the turn end reaches the host", () => p.events.some((e) => e.kind === "session.turn-ended"));
  assert.deepEqual(p.events.map(({ kind, session }) => ({ kind, session })), [
    { kind: "session.turn-started", session: p.session },
    { kind: "session.turn-ended", session: p.session },
  ]);
});
