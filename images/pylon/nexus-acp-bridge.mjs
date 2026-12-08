/**
 * Runs one agent's Agent Client Protocol server over stdio as a thread's worker, and serves the probe's `acp` driver
 * (src/probe/guest/acp-driver.ts). One bridge serves one Nexus session, on an abstract socket that is also its lock.
 *
 *   send <session> <text-file> --workers <dir> [--request <id>] [--model <model>] [--load <agent session>] -- <agent argv>
 *     Sends the file's text, then removes the file. It starts the session's bridge when none serves it, and prints
 *     {"outcome":"sent"|"queued","resumed":<whether it started one>}. `--load` names an agent session that a handoff
 *     placed, which the session's first start loads in place of a new one. A later start loads the one its state names.
 *   cancel <session> --workers <dir>
 *     Prints `interrupted` when a prompt ran, `idle` when none did, and `not-running` when no bridge serves the session.
 *   serve <session> --workers <dir> [--model <model>] [--load <agent session>] -- <agent argv>
 *     The bridge itself, which `send` starts detached.
 *   recorded <agent session> -- <agent argv>
 *     Prints the folder the agent session started in, as the agent's `session/list` gives it, and nothing when the
 *     agent does not offer `session/list`. It fails when the agent lists no such session.
 *
 * The agent's ACP session is its own: an agent ignores an ID the caller picks, so the session ID that `session/new`
 * returns, or the one `--load` names, is kept in <dir>/<session>.json and loaded on every later start. The bridge
 * appends WorkerEntry lines (src/contract/worker-entry.ts) to <dir>/<session>.jsonl and reports turns through the
 * outbox. What the agent sends is the pylon's own output, so only fields of the expected types become entries, cut to
 * the limits that src/control/claude-transcript.ts's textLimits sets for a Claude transcript.
 * docs/explorations/plug-and-play.md, "What the bridge must do", gives the reason for each rule below.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { heartbeatIntervalMs } from "./nexus-heartbeat.ts";
import { enqueue, startSender } from "./nexus-outbox.ts";

/** The folder of each session's files, which the driver names from the contract's workersDir. The control plane reads that folder, so the home of whoever runs the bridge must not move it. */
const workers = argsOf(process.argv.slice(4)).flag("--workers");
const limits = { prompt: 32 << 10, reply: 64 << 10, input: 4 << 10, output: 8 << 10, summary: 500 };
/** In W0, `session/new` took up to 1.4 s and `session/load` 1.1 s. The rest is room for a refresh of an expired sign-in, after which a turn took 11.6 s to its first chunk. */
const startMs = 45_000;
const envHeartbeatMs = Number(process.env.NEXUS_ACP_HEARTBEAT_MS);
const heartbeatMs = Number.isFinite(envHeartbeatMs) && envHeartbeatMs > 0 ? envHeartbeatMs : heartbeatIntervalMs;
/** The request IDs a bridge remembers, so that a send the probe repeats after a restart sends nothing. */
const keptRequests = 200;
const maxRequestBytes = 8 << 20;

const files = (session) => ({ log: join(workers, `${session}.jsonl`), state: join(workers, `${session}.json`), errors: join(workers, `${session}.bridge.log`) });
/** The kernel frees an abstract socket when its process dies, so no stale socket or lock outlives a bridge. */
const address = (session) => `\0nexus-acp-${createHash("sha256").update(join(workers, session)).digest("hex").slice(0, 24)}`;
const isFields = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
/** The updates a load replays of the conversation itself, beside the commands, usage and title an agent sends of any session. */
const turnUpdates = new Set(["user_message_chunk", "agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "plan"]);

function cut(text, limit) {
  if (text.length <= limit) return text;
  let end = limit - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last < 0xdc00) end--;
  return `${text.slice(0, end)}…`;
}

function cutStrings(value) {
  if (typeof value === "string") return cut(value, limits.input);
  if (Array.isArray(value)) return value.map(cutStrings);
  if (isFields(value)) return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, cutStrings(v)]));
  return value;
}

/** The tokens a prompt's answer counts, or null when it counts none that can be read. */
function tokensOf(usage) {
  const count = (v) => Number.isSafeInteger(v) && v >= 0 ? v : null;
  if (!isFields(usage) || count(usage.inputTokens) === null || count(usage.outputTokens) === null) return null;
  return { input: usage.inputTokens, output: usage.outputTokens, cacheWrite: count(usage.cachedWriteTokens) ?? 0, cacheRead: count(usage.cachedReadTokens) ?? 0 };
}

/** A finished tool call's text output, and the files it edited, after `streamed`, the terminal output its updates carried. */
function outputOf(update, streamed) {
  return [streamed, ...(Array.isArray(update.content) ? update.content : []).flatMap((c) => {
    if (isFields(c) && c.type === "content" && isFields(c.content) && c.content.type === "text" && typeof c.content.text === "string") return [c.content.text];
    if (isFields(c) && c.type === "diff" && typeof c.path === "string") return [`edited ${c.path}`];
    return [];
  })].filter((text) => text !== "").join("\n");
}

/** The command output an update carries outside its content, as codex-acp sends it. */
const terminalOutputOf = (update) => typeof update._meta?.terminal_output_delta?.data === "string" ? update._meta.terminal_output_delta.data : "";

function readState(path) {
  let state;
  try {
    state = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return { requests: [], held: [] };
    throw new Error(`the bridge's state ${path} cannot be read: ${err.message}`);
  }
  return {
    ...typeof state.agentSession === "string" ? { agentSession: state.agentSession } : {},
    ...typeof state.model === "string" ? { model: state.model } : {},
    requests: Array.isArray(state.requests) ? state.requests : [],
    held: Array.isArray(state.held) ? state.held.filter((text) => typeof text === "string") : [],
  };
}

function writeState(path, state) {
  writeFileSync(`${path}.tmp`, JSON.stringify(state));
  renameSync(`${path}.tmp`, path);
}

async function serve(session, agent, model, load) {
  mkdirSync(workers, { recursive: true });
  const { log, state: stateFile } = files(session);
  const state = readState(stateFile);
  const server = createServer();
  const listening = await new Promise((resolve, reject) => {
    server.once("error", (err) => err.code === "EADDRINUSE" ? resolve(false) : reject(err));
    server.listen(address(session), () => resolve(true));
  });
  // Another bridge took the session first, and the send that started this one reaches that one.
  if (!listening) return;

  const entry = (e) => appendFileSync(log, `${JSON.stringify(e)}\n`);
  const report = (kind, at, more = {}) => enqueue({ kind, at, session, ...more }).catch(() => {}).then(startSender);

  const child = spawn(agent[0], agent.slice(1), { stdio: ["pipe", "pipe", "inherit"] });
  const pending = new Map();
  let nextId = 1;
  let started = false;
  let agentSession = null;
  /**
   * The ID of the `session/load` that has not answered. A load replays the conversation as updates before its answer,
   * which the log holds already or, for a handoff's, the conversation's own history does. `replayed` counts those of
   * its turns.
   */
  let loading = null;
  let replayed = 0;
  /**
   * The text of consecutive `agent_message_chunk` updates. A turn's start and end flush it, so text inside a turn
   * becomes its `reply` and text outside one, such as an agent's warning about its own config, an info `notice`.
   */
  let reply = null;
  /** At most one prompt is in flight, since an agent answers a running prompt early when a second arrives. */
  let running = false;
  let lastBeat = 0;
  /**
   * The running turn's tool calls that have not finished, each with the terminal output its updates carried so far. A
   * call that outlives its turn, as a command Codex lets finish after a cancel, writes nothing into a later one.
   */
  const tools = new Map();

  const write = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    if (method === "session/load") loading = id;
    pending.set(id, { method, resolve, reject });
    write({ id, method, params });
  });
  const flush = () => {
    if (reply !== null) entry(running ? { kind: "reply", at: Date.now(), text: cut(reply, limits.reply) } : { kind: "notice", at: Date.now(), tone: "info", text: cut(reply, limits.output) });
    reply = null;
  };

  function onUpdate(params) {
    if (!isFields(params) || params.sessionId !== agentSession || !isFields(params.update)) return;
    if (loading !== null) {
      if (turnUpdates.has(params.update.sessionUpdate)) replayed++;
      return;
    }
    const u = params.update;
    if (u.sessionUpdate === "tool_call_update" && !tools.has(u.toolCallId)) return;
    if (running) {
      const now = Date.now();
      if (now - lastBeat >= heartbeatMs) {
        lastBeat = now;
        void report("session.heartbeat", now);
      }
    }
    if (u.sessionUpdate === "agent_message_chunk" && isFields(u.content) && u.content.type === "text" && typeof u.content.text === "string") {
      reply = (reply ?? "") + u.content.text;
      return;
    }
    flush();
    const at = Date.now();
    if (u.sessionUpdate === "tool_call" && typeof u.toolCallId === "string") {
      const name = [u.name, u.kind, u.title].find((n) => typeof n === "string" && n !== "") ?? "tool";
      entry({ kind: "tool", at, id: cut(u.toolCallId, limits.summary), name: cut(name, limits.summary), input: isFields(u.rawInput) ? cutStrings(u.rawInput) : {} });
      tools.set(u.toolCallId, "");
    } else if (u.sessionUpdate === "tool_call_update") {
      const streamed = cut(tools.get(u.toolCallId) + terminalOutputOf(u), limits.output);
      tools.set(u.toolCallId, streamed);
      if (u.status !== "completed" && u.status !== "failed") return;
      tools.delete(u.toolCallId);
      entry({ kind: "result", at, toolUseId: cut(u.toolCallId, limits.summary), output: cut(outputOf(u, streamed), limits.output), isError: u.status === "failed" });
    }
  }

  /** The pylon is the sandbox, so every permission request is allowed. */
  function onRequest(message) {
    if (message.method !== "session/request_permission") {
      return write({ id: message.id, error: { code: -32601, message: `the Nexus bridge serves no ${message.method}` } });
    }
    const options = Array.isArray(message.params?.options) ? message.params.options.filter(isFields) : [];
    const allow = options.find((o) => o.kind === "allow_once") ?? options.find((o) => o.kind === "allow_always");
    write({ id: message.id, result: { outcome: typeof allow?.optionId === "string" ? { outcome: "selected", optionId: allow.optionId } : { outcome: "cancelled" } } });
  }

  createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      message = null;
    }
    if (!isFields(message)) return entry({ kind: "record", at: Date.now(), type: "invalid", summary: cut(line, limits.summary) });
    if (typeof message.method === "string") {
      if ("id" in message) return onRequest(message);
      if (message.method === "session/update") onUpdate(message.params);
      return;
    }
    const call = pending.get(message.id);
    if (call === undefined) return;
    pending.delete(message.id);
    if (message.id === loading) loading = null;
    if ("error" in message) {
      const why = isFields(message.error) && typeof message.error.message === "string" ? message.error.message : JSON.stringify(message.error);
      call.reject(Object.assign(new Error(`the agent answered ${call.method} with an error: ${cut(why ?? "none given", limits.summary)}`), { answered: true }));
    } else {
      call.resolve(message.result);
    }
  });

  function prompt(text) {
    flush();
    const at = Date.now();
    running = true;
    lastBeat = at;
    entry({ kind: "prompt", at, text: cut(text, limits.prompt), from: "person" });
    void report("session.turn-started", at, { promptSha256: createHash("sha256").update(text).digest("hex") });
    call("session/prompt", { sessionId: agentSession, prompt: [{ type: "text", text }] }).then((answer) => ended(at, answer, null), (err) => ended(at, null, err));
  }

  function ended(at, answer, err) {
    flush();
    const now = Date.now();
    const tokens = tokensOf(answer?.usage);
    if (tokens !== null) entry({ kind: "usage", at: now, ...tokens });
    const stop = isFields(answer) && typeof answer.stopReason === "string" ? answer.stopReason : null;
    if (err !== null || stop === null) entry({ kind: "notice", at: now, tone: "error", text: cut(err?.message ?? `the agent answered the prompt without a stop reason: ${JSON.stringify(answer)}`, limits.output) });
    else if (stop !== "end_turn") entry({ kind: "notice", at: now, tone: "info", text: `the turn ended: ${cut(stop, limits.summary)}` });
    entry({ kind: "turn", at: now, durationMs: now - at });
    void report("session.turn-ended", now);
    running = false;
    tools.clear();
    sendHeld();
  }

  /** Sends the oldest held text. The state keeps the texts held, so a bridge that starts again sends what one that died held. */
  function sendHeld() {
    const next = state.held.shift();
    if (next === undefined) return;
    writeState(stateFile, state);
    entry({ kind: "queue", at: Date.now(), op: "dequeue", text: cut(next, limits.prompt) });
    prompt(next);
  }

  /** Sends `text` now, or holds it while a prompt runs. A request ID it has taken before sends nothing. */
  function sendOrHold({ text, requestId }) {
    const seen = requestId === undefined ? undefined : state.requests.find(([id]) => id === requestId);
    if (seen !== undefined) return seen[1];
    const outcome = running ? "queued" : "sent";
    if (outcome === "sent") {
      prompt(text);
    } else {
      state.held.push(text);
      entry({ kind: "queue", at: Date.now(), op: "enqueue", text: cut(text, limits.prompt) });
    }
    if (requestId !== undefined) state.requests = [...state.requests, [requestId, outcome]].slice(-keptRequests);
    writeState(stateFile, state);
    return outcome;
  }

  function cancel() {
    if (!running) return "idle";
    write({ method: "session/cancel", params: { sessionId: agentSession } });
    return "interrupted";
  }

  async function start() {
    await call("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
    const where = { cwd: process.cwd(), mcpServers: [] };
    let opened;
    if (state.agentSession === undefined && load === undefined) {
      opened = await call("session/new", where);
      if (!isFields(opened) || typeof opened.sessionId !== "string") throw new Error(`the agent answered session/new without a session ID: ${cut(JSON.stringify(opened), limits.summary)}`);
      agentSession = opened.sessionId;
    } else {
      agentSession = state.agentSession ?? load;
      opened = await call("session/load", { sessionId: agentSession, ...where });
      // A conversation that did not arrive loads as an empty one, which only its replay tells apart.
      if (state.agentSession === undefined && replayed === 0) throw new Error(`the agent replayed nothing when it loaded session ${agentSession}, so the conversation the handoff placed did not arrive`);
    }
    const models = Array.isArray(opened?.models?.availableModels) ? opened.models.availableModels.flatMap((m) => isFields(m) && typeof m.modelId === "string" ? [m.modelId] : []) : null;
    // An agent whose sign-in failed opens a session with no models, and answers each prompt `end_turn` with an error as its reply.
    if (models === null) throw new Error("the agent opened its session without a model list, which is how it answers when its sign-in failed");
    const wanted = model ?? state.model;
    if (wanted !== undefined) {
      if (!models.includes(wanted)) throw new Error(`the agent offers no model ${wanted}. It offers ${models.join(", ")}`);
      // A loaded session comes back on the agent's default model, so the model is set after every load as after every new session.
      await call("session/set_model", { sessionId: agentSession, modelId: wanted });
    } else {
      // An agent can send text just after it opens a session, and the bridge would read it only after a prompt sent
      // at once. The agent writes that text before it answers a later request, so one answered request keeps the text
      // out of the first turn. Setting the model is that request when a model is wanted. Otherwise it is a method no
      // agent knows, whose error answer serves as well. An agent that answers no unknown request fails the start when
      // startMs runs out.
      await call("_nexus/barrier", {}).catch((err) => { if (!err.answered) throw err; });
    }
    Object.assign(state, { agentSession, ...wanted === undefined ? {} : { model: wanted } });
    writeState(stateFile, state);
    started = true;
    sendHeld();
  }

  child.stdin.on("error", () => {});
  child.on("error", (err) => { for (const p of pending.values()) p.reject(err); });
  child.on("close", (code, signal) => {
    const why = new Error(`${agent[0]} exited with ${signal ?? code}`);
    if (!started) {
      for (const p of pending.values()) p.reject(why);
      return;
    }
    flush();
    entry({ kind: "notice", at: Date.now(), tone: "error", text: why.message });
    void report("session.ended", Date.now()).then(() => process.exit(0));
  });

  const late = sleep(startMs, undefined, { ref: false }).then(() => { throw new Error(`the agent did not open its session within ${startMs / 1000} s`); });
  const ready = Promise.race([start(), late]);
  server.on("connection", (socket) => {
    readLine(socket).then(async (line) => {
      const request = JSON.parse(line);
      await ready;
      const outcome = request.op === "send" ? sendOrHold(request) : cancel();
      socket.end(`${JSON.stringify({ outcome })}\n`);
    }).catch((err) => socket.end(`${JSON.stringify({ error: err.message })}\n`));
  });
  await ready.catch((err) => {
    process.stderr.write(`nexus-acp-bridge: ${err.message}\n`);
    child.kill("SIGKILL");
    // The sends that wait are answered with the error, and then the bridge ends.
    server.close(() => process.exit(1));
  });
}

function readLine(socket) {
  return new Promise((resolve, reject) => {
    let text = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      text += chunk;
      const end = text.indexOf("\n");
      if (end !== -1) resolve(text.slice(0, end));
      else if (text.length > maxRequestBytes) socket.destroy(new Error("the request is too long"));
    });
    socket.on("error", reject);
    socket.on("end", () => reject(new Error("the connection closed before a whole line came")));
  });
}

/** The bridge's answer to `request`, or null when no bridge serves the session. */
function ask(session, request) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(address(session));
    socket.once("error", (err) => err.code === "ECONNREFUSED" || err.code === "ENOENT" ? resolve(null) : reject(err));
    socket.once("connect", () => {
      socket.write(`${JSON.stringify(request)}\n`);
      readLine(socket).then((line) => {
        socket.destroy();
        const answer = JSON.parse(line);
        if (typeof answer.error === "string") reject(new Error(answer.error));
        else resolve(answer);
      }, reject);
    });
  });
}

/** Starts a bridge for `session`, and sends `request` once it listens. */
async function startAndAsk(session, request, agent, model, load) {
  mkdirSync(workers, { recursive: true });
  const { errors } = files(session);
  const from = (() => { try { return statSync(errors).size; } catch { return 0; } })();
  const stderr = openSync(errors, "a");
  const args = [import.meta.filename, "serve", session, "--workers", workers, ...model === undefined ? [] : ["--model", model], ...load === undefined ? [] : ["--load", load], "--", ...agent];
  const child = spawn(process.execPath, args, { detached: true, stdio: ["ignore", "ignore", stderr] });
  closeSync(stderr);
  let exit = null;
  child.on("exit", (code, signal) => { exit = signal ?? code; });
  child.unref();
  const deadline = Date.now() + startMs;
  for (;;) {
    const answer = await ask(session, request);
    if (answer !== null) return answer;
    if (exit !== null) {
      const said = readFileSync(errors).subarray(from).toString("utf8").trim();
      throw new Error(said === "" ? `the bridge exited with ${exit} as it started` : said);
    }
    if (Date.now() > deadline) throw new Error(`the bridge did not listen within ${startMs / 1000} s`);
    await sleep(20);
  }
}

/** The folder `agent` says its session `agentSession` started in, from its `session/list`, or null when it offers none. */
async function recorded(agentSession, agent) {
  const child = spawn(agent[0], agent.slice(1), { stdio: ["pipe", "pipe", "inherit"] });
  const closed = new Promise((resolve) => child.on("close", resolve));
  const pending = new Map();
  let nextId = 1;
  const write = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { method, resolve, reject });
    write({ id, method, params });
  });
  const failAll = (err) => { for (const p of pending.values()) p.reject(err); pending.clear(); };
  child.stdin.on("error", () => {});
  child.on("error", failAll);
  child.on("close", (code, signal) => failAll(new Error(`${agent[0]} exited with ${signal ?? code}`)));
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!isFields(message)) return;
    if (typeof message.method === "string") {
      if ("id" in message) write({ id: message.id, error: { code: -32601, message: `the Nexus bridge serves no ${message.method}` } });
      return;
    }
    const answered = pending.get(message.id);
    if (answered === undefined) return;
    pending.delete(message.id);
    if ("error" in message) answered.reject(new Error(`the agent answered ${answered.method} with an error: ${cut(JSON.stringify(message.error), limits.summary)}`));
    else answered.resolve(message.result);
  });
  const late = sleep(startMs, undefined, { ref: false }).then(() => { throw new Error(`the agent did not list its sessions within ${startMs / 1000} s`); });
  async function find() {
    const init = await call("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
    if (!isFields(init?.agentCapabilities?.sessionCapabilities?.list)) return null;
    for (let cursor; ;) {
      const page = await call("session/list", cursor === undefined ? {} : { cursor });
      const sessions = isFields(page) && Array.isArray(page.sessions) ? page.sessions.filter(isFields) : [];
      const listed = sessions.find((s) => s.sessionId === agentSession);
      if (listed !== undefined) {
        if (typeof listed.cwd !== "string" || !/^\/[^\0-\x1f]*$/.test(listed.cwd)) throw new Error(`the agent lists session ${agentSession} in ${cut(JSON.stringify(listed.cwd), limits.summary)}, which is not an absolute path`);
        return listed.cwd;
      }
      if (typeof page?.nextCursor !== "string") throw new Error(`the agent lists no session ${agentSession}`);
      cursor = page.nextCursor;
    }
  }
  try {
    return await Promise.race([find(), late]);
  } finally {
    child.kill();
    await closed;
  }
}

function argsOf(rest) {
  const dash = rest.indexOf("--");
  const own = dash === -1 ? rest : rest.slice(0, dash);
  const flag = (name) => { const i = own.indexOf(name); return i === -1 ? undefined : own[i + 1]; };
  return { positional: own.filter((a, i) => !a.startsWith("--") && !own[i - 1]?.startsWith("--")), flag, agent: dash === -1 ? [] : rest.slice(dash + 1) };
}

if (import.meta.main) {
  const [mode, session, ...rest] = process.argv.slice(2);
  const { positional, flag, agent } = argsOf(rest);
  try {
    if (!/^[A-Za-z0-9-]{1,200}$/.test(session ?? "")) throw new Error(`expected a session ID, not ${JSON.stringify(session)}`);
    if (workers === undefined && mode !== "recorded") throw new Error("expected the folder of the session's files after --workers");
    if ((mode === "send" || mode === "serve" || mode === "recorded") && agent.length === 0) throw new Error("expected the agent's command after --");
    const load = flag("--load");
    if (load !== undefined && !/^[A-Za-z0-9-]{1,200}$/.test(load)) throw new Error(`expected an agent session ID after --load, not ${JSON.stringify(load)}`);
    if (mode === "serve") {
      await serve(session, agent, flag("--model"), load);
    } else if (mode === "send") {
      const [textFile] = positional;
      if (textFile === undefined) throw new Error("expected the file that holds the text");
      const text = readFileSync(textFile, "utf8");
      rmSync(textFile, { force: true });
      const request = { op: "send", text, ...flag("--request") === undefined ? {} : { requestId: flag("--request") } };
      const answer = await ask(session, request);
      const resumed = answer === null;
      const { outcome } = answer ?? await startAndAsk(session, request, agent, flag("--model"), load);
      process.stdout.write(`${JSON.stringify({ outcome, resumed })}\n`);
    } else if (mode === "recorded") {
      const cwd = await recorded(session, agent);
      if (cwd !== null) process.stdout.write(`${cwd}\n`);
    } else if (mode === "cancel") {
      const answer = await ask(session, { op: "cancel" });
      process.stdout.write(`${answer?.outcome ?? "not-running"}\n`);
    } else {
      throw new Error(`expected send, cancel, serve or recorded, not ${JSON.stringify(mode)}`);
    }
  } catch (err) {
    process.stderr.write(`nexus-acp-bridge: ${err.message}\n`);
    process.exit(1);
  }
}
