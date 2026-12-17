/**
 * Pi's ACP adapter (images/pylon/nexus-pi-acp.mjs) against the stand-in for `pi --mode rpc`
 * (src/test-support/fake-pi-rpc.mjs), on its own and under the pylon's bridge, so no test needs a model.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runningUnder, until } from "../test-support/kit.ts";

const adapter = fileURLToPath(new URL("../../images/pylon/nexus-pi-acp.mjs", import.meta.url));
const bridge = fileURLToPath(new URL("../../images/pylon/nexus-acp-bridge.mjs", import.meta.url));
const fakePi = fileURLToPath(new URL("../test-support/fake-pi-rpc.mjs", import.meta.url));

type Message = { id?: number; method?: string; params?: any; result?: any; error?: { code: number; message: string } };

/** A home whose PATH runs the stand-in as `pi`, and a checkout folder in it. Ends every Pi it started, then removes it. */
async function piHome(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "nexus-pi-acp-"));
  const bin = join(home, "bin");
  const cwd = join(home, "repo");
  await mkdir(bin);
  await mkdir(cwd);
  await symlink(fakePi, join(bin, "pi"));
  t.after(async () => {
    const pids = join(home, "fake-pi.pids");
    for (const pid of existsSync(pids) ? readFileSync(pids, "utf8").trim().split("\n") : []) try { process.kill(Number(pid), "SIGKILL"); } catch {}
    // A bridge over a Pi outlives the test that started it, and its last event starts an outbox sender, both under the
    // home, so they end before it goes and cannot write it again.
    await until("nothing the test started runs under its home", () => {
      const left = runningUnder(home);
      for (const pid of left) try { process.kill(Number(pid), "SIGKILL"); } catch {}
      return left.length === 0;
    }, 5_000);
    await rm(home, { recursive: true, force: true });
  });
  return { home, cwd, env: { HOME: home, PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin` } };
}

/** The adapter as an ACP client sees it: each message it sent, in order, and requests that answer by ID. */
function start(t: TestContext, { cwd, env }: { cwd: string; env: NodeJS.ProcessEnv }, more: NodeJS.ProcessEnv = {}) {
  const child = spawn(process.execPath, [adapter], { cwd, env: { ...env, ...more }, stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => child.kill("SIGKILL"));
  const seen: Message[] = [];
  const waiting = new Map<number, (m: Message) => void>();
  let next = 1;
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line) as Message;
    seen.push(message);
    if (message.method === undefined && message.id !== undefined) waiting.get(message.id)?.(message);
  });
  const request = (method: string, params: object = {}) => {
    const id = next++;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return new Promise<Message>((resolve) => waiting.set(id, resolve));
  };
  const notify = (method: string, params: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  const updates = () => seen.flatMap((m) => m.method === "session/update" ? [m.params.update] : []);
  const replies = () => updates().flatMap((u) => u.sessionUpdate === "agent_message_chunk" ? [u.content.text as string] : []).join("");
  const prompt = (sessionId: string, text: string) => request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
  const opened = async () => {
    await request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    return (await request("session/new", { cwd, mcpServers: [] })).result.sessionId as string;
  };
  return { child, seen, request, notify, updates, replies, prompt, opened, exited: once(child, "exit") };
}

test("a session opens under Pi's own ID with Pi's models, lists with its folder, and loads in a new process, replayed before the answer", async (t) => {
  const pi = await piHome(t);
  const one = start(t, pi);
  await one.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  const opened = (await one.request("session/new", { cwd: pi.cwd, mcpServers: [] })).result;
  assert.deepEqual(opened.models, {
    currentModelId: "openai/gpt-6.1-sol",
    availableModels: [{ modelId: "openai/gpt-6.1-sol", name: "GPT-6.1 Sol" }, { modelId: "openai/gpt-5-mini", name: "GPT-5 mini" }],
  });
  const sessionId = opened.sessionId as string;
  assert.deepEqual((await one.prompt(sessionId, "remember PLUM")).result.stopReason, "end_turn");
  assert.equal(one.replies(), "ok from openai/gpt-6.1-sol", "the first reply is the model's, with no banner before it");
  const listed = (await one.request("session/list", {})).result.sessions;
  assert.deepEqual(listed.map((s: { sessionId: string; cwd: string }) => [s.sessionId, s.cwd]), [[sessionId, pi.cwd]]);
  assert.deepEqual((await one.request("session/list", { cwd: "/elsewhere" })).result.sessions, []);
  one.child.stdin.end();
  assert.deepEqual(await one.exited, [0, null], "closing its input ends Pi and then the adapter");

  const two = start(t, pi);
  await two.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  const loaded = await two.request("session/load", { sessionId, cwd: pi.cwd, mcpServers: [] });
  assert.equal(loaded.result.models.currentModelId, "openai/gpt-6.1-sol");
  const answered = two.seen.findIndex((m) => m.id === 2);
  assert.deepEqual(two.seen.slice(0, answered).filter((m) => m.method === "session/update").map((m) => [m.params.sessionId, m.params.update.sessionUpdate, m.params.update.content.text]), [
    [sessionId, "user_message_chunk", "remember PLUM"],
    [sessionId, "agent_message_chunk", "ok from openai/gpt-6.1-sol"],
  ]);
  assert.match((await two.request("session/load", { sessionId, cwd: pi.cwd })).error!.message, /serves one session/);

  const three = start(t, pi);
  assert.deepEqual((await three.request("session/load", { sessionId: "01a2-none", cwd: pi.cwd })).error, { code: -32002, message: "Session not found: 01a2-none" });
  await rm(pi.cwd, { recursive: true });
  assert.match((await three.request("session/load", { sessionId, cwd: pi.cwd })).error!.message, /folder ".*repo" does not exist/);
  assert.match((await three.request("session/load", { sessionId, cwd: pi.home })).error!.message, /^pi exited with 1: Stored session working directory does not exist/, "Pi's own reason, for the folder its file recorded");
});

test("a tool call carries its command and output, and the prompt's answer counts each model call of the turn", async (t) => {
  const acp = start(t, await piHome(t));
  const sessionId = await acp.opened();
  const answer = await acp.prompt(sessionId, "run: echo alpha");
  assert.deepEqual(answer.result, { stopReason: "end_turn", usage: { inputTokens: 200, outputTokens: 20, cachedReadTokens: 100, cachedWriteTokens: 0, totalTokens: 320 } });
  const [call, result] = acp.updates().filter((u) => u.sessionUpdate.startsWith("tool_call"));
  assert.deepEqual([call.title, call.kind, call.rawInput], ["echo alpha", "execute", { command: "echo alpha" }]);
  assert.deepEqual([result.toolCallId, result.status, result.content], [call.toolCallId, "completed", [{ type: "content", content: { type: "text", text: "alpha\n" } }]]);
  assert.equal(acp.replies(), "it printed alpha");
});

test("a model call that fails fails the prompt with Pi's own error, never an empty end_turn", async (t) => {
  const acp = start(t, await piHome(t));
  const sessionId = await acp.opened();
  const why = 'OpenAI API error (400): {"code":"model_not_found"}';
  assert.deepEqual((await acp.prompt(sessionId, `fail: ${why}`)).error, { code: -32603, message: why });
  assert.equal((await acp.prompt(sessionId, "again")).result.stopReason, "end_turn", "the session goes on");
});

test("a prompt during a turn waits for it, and a cancel answers cancelled and ends the running command", async (t) => {
  const pi = await piHome(t);
  const acp = start(t, pi);
  const sessionId = await acp.opened();
  const first = acp.prompt(sessionId, "run: sleep 0.3; echo alpha");
  const second = acp.prompt(sessionId, "beta");
  const order: string[] = [];
  await Promise.all([first.then((m) => order.push(`first ${m.result.stopReason}`)), second.then((m) => order.push(`second ${m.result.stopReason}`))]);
  assert.deepEqual(order, ["first end_turn", "second end_turn"]);
  assert.equal(acp.replies(), "it printed alphaok from openai/gpt-6.1-sol");

  const pidFile = join(pi.home, "sleep.pid");
  const long = acp.prompt(sessionId, `run: echo $$ > ${pidFile}; exec sleep 30`);
  await until("the command runs", () => existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n"));
  const pid = Number(readFileSync(pidFile, "utf8"));
  acp.notify("session/cancel", { sessionId });
  assert.equal((await long).result.stopReason, "cancelled");
  assert.equal(acp.updates().filter((u) => u.sessionUpdate === "tool_call_update").at(-1).status, "failed");
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, "the command was stopped");
  assert.equal((await acp.prompt(sessionId, "after")).result.stopReason, "end_turn");
});

test("set_model sets the model of the next turn, and a model Pi lacks is refused with Pi's reason", async (t) => {
  const acp = start(t, await piHome(t));
  const sessionId = await acp.opened();
  assert.deepEqual((await acp.request("session/set_model", { sessionId, modelId: "openai/gpt-5-mini" })).result, {});
  await acp.prompt(sessionId, "which");
  assert.equal(acp.replies(), "ok from openai/gpt-5-mini");
  assert.equal((await acp.request("session/set_model", { sessionId, modelId: "openai/gpt-0" })).error!.message, "Model not found: openai/gpt-0");
  assert.match((await acp.request("session/set_model", { sessionId, modelId: "gpt-5-mini" })).error!.message, /provider\/model/);
});

test("with no sign-in, session/new fails and says so", async (t) => {
  const acp = start(t, await piHome(t), { NEXUS_FAKE_PI_SIGNED_OUT: "1" });
  await acp.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  assert.match((await acp.request("session/new", { cwd: "/", mcpServers: [] })).error!.message, /^Authentication required: /);
});

test("under the bridge, a Pi worker that names a model starts, its first reply entry is the model's, and a failed call is an error notice with Pi's text", { skip: process.platform !== "linux" && "the bridge listens on a Linux abstract socket" }, async (t) => {
  // Registered first, so a failed teardown after it cannot leave the server holding the test process open.
  const server = createServer((req, res) => { req.resume(); req.on("end", () => res.end("{}")); }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const pi = await piHome(t);
  // Registered after piHome's teardown, so it runs once that has ended the Pi under the bridge.
  t.after(async () => {
    await until("nothing the test started runs under its home", () => runningUnder(pi.home).length === 0, 5_000);
    assert.equal(existsSync(pi.home), false);
  });
  const env = { ...pi.env, NEXUS_API: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
  const workers = join(pi.home, "workers");
  const log = join(workers, "s-1.jsonl");
  const entries = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  const turns = () => entries().filter((e) => e.kind === "turn").length;
  const send = async (text: string, flags: string[] = []) => {
    const file = join(pi.home, `send-${turns()}.txt`);
    await writeFile(file, text);
    await promisify(execFile)(process.execPath, [bridge, "send", "s-1", file, "--workers", workers, ...flags, "--", process.execPath, adapter], { cwd: pi.cwd, env });
    await until(`turn ${text} ends`, () => turns() === entries().filter((e) => e.kind === "prompt").length);
  };
  await send("hello", ["--model", "openai/gpt-5-mini"]);
  await send("run: echo alpha");
  await send("fail: The 'gpt-4.1-mini' model is not supported");
  const shown = entries().map(({ at: _, durationMs: __, id: ___, toolUseId: ____, ...e }) => e);
  assert.deepEqual(shown, [
    { kind: "prompt", text: "hello", from: "person" },
    { kind: "reply", text: "ok from openai/gpt-5-mini" },
    { kind: "usage", input: 100, output: 10, cacheWrite: 0, cacheRead: 50 },
    { kind: "turn" },
    { kind: "prompt", text: "run: echo alpha", from: "person" },
    { kind: "tool", name: "execute", input: { command: "echo alpha" } },
    { kind: "result", output: "alpha\n", isError: false },
    { kind: "reply", text: "it printed alpha" },
    { kind: "usage", input: 200, output: 20, cacheWrite: 0, cacheRead: 100 },
    { kind: "turn" },
    { kind: "prompt", text: "fail: The 'gpt-4.1-mini' model is not supported", from: "person" },
    { kind: "notice", tone: "error", text: "the agent answered session/prompt with an error: The 'gpt-4.1-mini' model is not supported" },
    { kind: "turn" },
  ]);
});
