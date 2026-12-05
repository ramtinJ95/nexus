// ACP probe client for spike W0: drives `agy acp` over stdio and records every message.
// Usage: node interrogate/acp-worker/probe.mjs <scenario> [arg]
// Each run writes out/<scenario>-<stamp>.jsonl. A line is {t, dir, msg} for a JSON-RPC message
// (dir ">" sent, "<" received) or {t, note} for what the client measured or decided.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, appendFileSync, readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { redact } from "./redact.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "out");
const sessionsFile = join(outDir, "sessions.json");
const agy = process.env.AGY_BIN ?? join(homedir(), ".local/bin/agy");
const workDir = process.env.ACP_WORK_DIR ?? join(homedir(), "acp-work");
const agyLogDir = process.env.AGY_LOG_DIR ?? "/tmp/acp-agy-logs";
const turnTimeoutMs = 180_000;

const [scenario, arg] = process.argv.slice(2);
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const runName = `${scenario}-${stamp}`;
mkdirSync(outDir, { recursive: true });
mkdirSync(workDir, { recursive: true });
mkdirSync(agyLogDir, { recursive: true });
const logPath = join(outDir, `${runName}.jsonl`);
writeFileSync(logPath, "");

const t0 = performance.now();
const now = () => Math.round(performance.now() - t0);
const record = (entry) => appendFileSync(logPath, JSON.stringify({ t: now(), ...entry }) + "\n");
const note = (text, data) => {
  record({ note: text, ...(data === undefined ? {} : { data }) });
  console.log(`${String(now()).padStart(7)}ms ${text}${data === undefined ? "" : " " + JSON.stringify(data)}`);
};

// agy's own log goes outside ~/.gemini and outside the repository: it may name the account.
const child = spawn(agy, ["acp", "--log-file", join(agyLogDir, `${runName}.log`)], {
  cwd: workDir,
  stdio: ["pipe", "pipe", "pipe"],
});
child.stderr.on("data", (d) => appendFileSync(join(agyLogDir, `${runName}.stderr`), d));
const exited = new Promise((resolve) =>
  child.on("exit", (code, signal) => {
    note("agy exited", { code, signal });
    resolve();
  }),
);

let nextId = 1;
const pending = new Map();
const updateListeners = new Set();

const send = (msg) => {
  record({ dir: ">", msg });
  child.stdin.write(JSON.stringify(msg) + "\n");
};

function request(method, params) {
  const id = nextId++;
  const sentAt = now();
  send({ jsonrpc: "2.0", id, method, params });
  return new Promise((resolve) => pending.set(id, { resolve, method, sentAt }));
}

const notify = (method, params) => send({ jsonrpc: "2.0", method, params });

function answerAgentRequest(msg) {
  if (msg.method === "session/request_permission") {
    const options = msg.params.options ?? [];
    const pick =
      options.find((o) => o.kind === "allow_always") ??
      options.find((o) => o.kind === "allow_once") ??
      options[0];
    note("permission allowed", { optionId: pick?.optionId, kind: pick?.kind });
    send({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "selected", optionId: pick.optionId } } });
    return;
  }
  note("agent request not supported", { method: msg.method });
  send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `client does not implement ${msg.method}` } });
}

let buffer = "";
child.stdout.on("data", (chunk) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      record({ dir: "<", raw: line });
      continue;
    }
    record({ dir: "<", msg: redact(structuredClone(msg)) });
    if (msg.id !== undefined && msg.method === undefined) {
      const p = pending.get(msg.id);
      if (!p) continue;
      pending.delete(msg.id);
      p.resolve({ ...msg, latencyMs: now() - p.sentAt, answeredAt: now() });
    } else if (msg.id !== undefined) {
      answerAgentRequest(msg);
    } else if (msg.method === "session/update") {
      for (const listener of updateListeners) listener(msg.params, now());
    }
  }
});

// Counts the updates a prompt receives and stamps its first agent_message_chunk.
function watchTurn(sessionId) {
  const counts = {};
  let firstChunkAt;
  const listener = (params, at) => {
    if (params.sessionId !== sessionId) return;
    const kind = params.update?.sessionUpdate ?? "unknown";
    counts[kind] = (counts[kind] ?? 0) + 1;
    if (kind === "agent_message_chunk" && firstChunkAt === undefined) firstChunkAt = at;
  };
  updateListeners.add(listener);
  return { stop: () => updateListeners.delete(listener), counts, firstChunkAt: () => firstChunkAt };
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve({ timedOut: label }), ms).unref()),
  ]);
}

async function prompt(sessionId, text, label) {
  const watch = watchTurn(sessionId);
  const sentAt = now();
  note(`prompt ${label} sent`);
  const res = await withTimeout(
    request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }),
    turnTimeoutMs,
    label,
  );
  watch.stop();
  const first = watch.firstChunkAt();
  note(`prompt ${label} answered`, {
    stopReason: res.result?.stopReason,
    error: res.error,
    timedOut: res.timedOut,
    turnMs: now() - sentAt,
    firstChunkMs: first === undefined ? null : first - sentAt,
    updates: watch.counts,
  });
  return res;
}

async function initialize() {
  const res = await request("initialize", {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  });
  note("initialize answered", { latencyMs: res.latencyMs, error: res.error });
  return res;
}

async function newSession(extra = {}) {
  const res = await request("session/new", { cwd: workDir, mcpServers: [], ...extra });
  const models = res.result?.models;
  note("session/new answered", {
    latencyMs: res.latencyMs,
    sessionId: res.result?.sessionId,
    currentModelId: models?.currentModelId,
    availableModels: models?.availableModels?.map((m) => m.modelId),
    error: res.error,
  });
  return res;
}

const readSessions = () => (existsSync(sessionsFile) ? JSON.parse(readFileSync(sessionsFile, "utf8")) : {});
const saveSession = (key, value) =>
  writeFileSync(sessionsFile, JSON.stringify({ ...readSessions(), [key]: value }, null, 2) + "\n");

const scenarios = {
  // Needs no sign-in: initialize, then a session/new that shows the unsigned answer.
  async init() {
    await initialize();
    await newSession();
  },

  // The smallest turn: one word back. Used to show a sign-in works.
  async hello() {
    await initialize();
    const { result } = await newSession();
    if (result) await prompt(result.sessionId, "Reply with the single word: ok", "hello");
  },

  // Turn 1 edits a file and runs a command. Turn 2 is cancelled mid-command. Turn 3 shows the session goes on.
  async tool() {
    await initialize();
    const { result } = await newSession();
    const sessionId = result.sessionId;
    saveSession("first", { sessionId, runName, cwd: workDir });
    await prompt(
      sessionId,
      "Create a file named w0-note.txt in the current directory containing the single line `pylon-w0`. Then run the shell command `wc -c w0-note.txt` and tell me its output in one short sentence.",
      "edit-and-run",
    );
    const watch = watchTurn(sessionId);
    const cancelled = prompt(sessionId, "Run the shell command `sleep 30 && echo slept` and report its output.", "to-cancel");
    const deadline = now() + 60_000;
    while (!watch.counts.tool_call && now() < deadline) await new Promise((r) => setTimeout(r, 200));
    watch.stop();
    await new Promise((r) => setTimeout(r, 1500));
    note("sending session/cancel", { sawToolCall: Boolean(watch.counts.tool_call) });
    notify("session/cancel", { sessionId });
    await cancelled;
    await prompt(sessionId, "Reply with the single word: ready", "after-cancel");
  },

  // Two prompts in flight: the second arrives while the first runs a command.
  async overlap() {
    await initialize();
    const { result } = await newSession();
    const sessionId = result.sessionId;
    const first = prompt(sessionId, "Run the shell command `sleep 10 && echo first-done` and report its output in one line.", "first");
    const watch = watchTurn(sessionId);
    const deadline = now() + 60_000;
    while (!watch.counts.tool_call && now() < deadline) await new Promise((r) => setTimeout(r, 200));
    watch.stop();
    await new Promise((r) => setTimeout(r, 1000));
    const second = prompt(sessionId, "Reply with the single word: second", "second");
    await Promise.all([first, second]);
    // Let the first prompt's command finish so its late updates land in the log.
    await new Promise((r) => setTimeout(r, 15_000));
    note("overlap wait over");
  },

  // A long reply, to count how it is chunked.
  async chunk() {
    await initialize();
    const { result } = await newSession();
    await prompt(
      result.sessionId,
      "Without using any tools, write the integers from 1 to 150, separated by single spaces, on one line. Nothing else.",
      "long-reply",
    );
  },

  // Loads a saved session in a fresh process, counts the replay, then asks about the first turn.
  async load() {
    await initialize();
    const saved = readSessions()[arg ?? "first"];
    const watch = watchTurn(saved.sessionId);
    const res = await request("session/load", { sessionId: saved.sessionId, cwd: saved.cwd, mcpServers: [] });
    watch.stop();
    note("session/load answered", { latencyMs: res.latencyMs, error: res.error, replayedUpdates: watch.counts, currentModelId: res.result?.models?.currentModelId });
    if (res.error) return;
    await prompt(
      saved.sessionId,
      "Without using any tools, answer from memory in one short sentence: what did I ask you in my first message of this conversation, and what did you answer?",
      "recall",
    );
  },

  // Sets a model that is not the session's default, then runs a turn on it.
  async setmodel() {
    await initialize();
    const { result } = await newSession();
    const { sessionId, models } = result;
    const ids = models.availableModels.map((m) => m.modelId);
    const target = arg ?? ids.find((id) => id !== models.currentModelId);
    note("model chosen", { from: models.currentModelId, to: target });
    const set = await request("session/set_model", { sessionId, modelId: target });
    note("session/set_model answered", { result: set.result, error: set.error });
    await prompt(sessionId, "Without using tools, name the model family you are (for example Gemini or Claude) in one word.", "on-set-model");
    saveSession("setmodel", { sessionId, runName, cwd: workDir, from: models.currentModelId, to: target });
  },

  // Asks for a session ID of the caller's choice: in session/new, in its _meta, and by session/load.
  async newid() {
    await initialize();
    const wanted = "00000000-0000-4000-8000-000000000042";
    const top = await newSession({ sessionId: wanted });
    note("top-level sessionId honoured", { wanted, got: top.result?.sessionId, same: top.result?.sessionId === wanted });
    const meta = await newSession({ _meta: { sessionId: wanted, conversationId: wanted } });
    note("_meta sessionId honoured", { wanted, got: meta.result?.sessionId, same: meta.result?.sessionId === wanted });
    const load = await request("session/load", { sessionId: wanted, cwd: workDir, mcpServers: [] });
    note("session/load of an unknown chosen ID", { result: load.result, error: load.error });
  },
};

if (!scenarios[scenario]) {
  console.error(`usage: node probe.mjs <${Object.keys(scenarios).join("|")}> [arg]`);
  process.exit(2);
}
note("run", { scenario, arg: arg ?? null });
try {
  await scenarios[scenario]();
} catch (err) {
  note("probe error", { message: String(err?.message ?? err) });
}
child.stdin.end();
setTimeout(() => child.kill("SIGTERM"), 3000).unref();
await exited;
console.log(`log: ${logPath}`);
