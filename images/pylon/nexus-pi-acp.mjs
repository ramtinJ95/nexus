/**
 * Pi's Agent Client Protocol server: it speaks ACP on stdio to the pylon's bridge (nexus-acp-bridge.mjs), and runs
 * `pi --mode rpc` for the one session it opens. Spike S0 (interrogate/handoff/acp-adapters/README.md at f68a8d34) found that the
 * third-party adapters drop a failed model call's error and send Pi's banner as a reply, so Nexus owns this one.
 *
 * - The ACP session ID is Pi's own, which line 1 of its session file holds and its file name ends in, so `session/load`
 *   takes the ID of a file it did not make. A load replays the conversation as updates before it answers.
 * - `session/list` reads each session file's first line under Pi's session folder.
 * - A turn ends when Pi settles. One whose last model call failed is answered with Pi's error, not `end_turn`. Any
 *   other answer carries the turn's usage, summed over its model calls.
 * - A prompt that arrives during a turn waits for it. `session/cancel` aborts the turn and its running command.
 * - With no model Pi can call, which is how a missing sign-in looks, `session/new` fails.
 */
import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Pi's session folder, which its own variables move. */
const sessionsDir = process.env.PI_CODING_AGENT_SESSION_DIR ?? join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi/agent"), "sessions");
const kinds = { bash: "execute", read: "read", edit: "edit", write: "edit", grep: "search", find: "search", ls: "search" };
const isFields = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

class AcpError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** Calls `fn` with each line. A JSON string may hold U+2028, at which readline would also split. */
function eachLine(stream, fn) {
  let rest = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop();
    for (const line of lines) fn(line.endsWith("\r") ? line.slice(0, -1) : line);
  });
}

const parse = (line) => {
  try {
    const value = JSON.parse(line);
    return isFields(value) ? value : null;
  } catch {
    return null;
  }
};

const write = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const update = (sessionId, u) => write({ method: "session/update", params: { sessionId, update: u } });
const texts = (content) => typeof content === "string" ? [content] : Array.isArray(content) ? content.flatMap((c) => c?.type === "text" && typeof c.text === "string" ? [c.text] : []) : [];
const modelId = (model) => `${model.provider}/${model.id}`;

const toolCall = (id, name, args) => ({
  sessionUpdate: "tool_call", toolCallId: id, title: typeof args?.command === "string" ? args.command : name, kind: kinds[name] ?? "other", status: "in_progress", rawInput: isFields(args) ? args : {},
});
const toolResult = (id, content, isError) => ({
  sessionUpdate: "tool_call_update", toolCallId: id, status: isError ? "failed" : "completed", content: texts(content).map((text) => ({ type: "content", content: { type: "text", text } })),
});

/** `pi --mode rpc` in `cwd`: its commands answer by ID, and `on` hears its events. */
function startPi(args, cwd) {
  const child = spawn("pi", ["--mode", "rpc", ...args], { cwd, stdio: ["pipe", "pipe", "pipe"] });
  const waiting = new Map();
  const listeners = new Set();
  let next = 1;
  let said = "";
  let ended = null;
  const exited = new Promise((resolve) => {
    const end = (why) => {
      if (ended !== null) return;
      ended = new Error(`pi ${why}${said.trim() === "" ? "" : `: ${said.trim()}`}`);
      for (const w of waiting.values()) w.reject(ended);
      waiting.clear();
      resolve(ended);
    };
    child.on("error", (err) => end(`could not start: ${err.message}`));
    child.on("close", (code, signal) => end(`exited with ${signal ?? code}`));
  });
  child.stdin.on("error", () => {});
  child.stderr.on("data", (chunk) => {
    process.stderr.write(chunk);
    said = (said + chunk).slice(-2000);
  });
  eachLine(child.stdout, (line) => {
    const record = parse(line);
    if (record === null) return;
    if (record.type === "response" && waiting.has(record.id)) {
      const w = waiting.get(record.id);
      waiting.delete(record.id);
      if (record.success === true) w.resolve(record.data);
      else w.reject(new Error(typeof record.error === "string" ? record.error : `pi refused ${record.command}`));
    } else if (record.type === "extension_ui_request" && ["select", "confirm", "input", "editor"].includes(record.method)) {
      // A worker has no one to answer an extension's question.
      child.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: record.id, cancelled: true })}\n`);
    } else {
      for (const listener of listeners) listener(record);
    }
  });
  return {
    exited,
    command(type, fields = {}) {
      if (ended !== null) return Promise.reject(ended);
      const id = String(next++);
      return new Promise((resolve, reject) => {
        waiting.set(id, { resolve, reject });
        child.stdin.write(`${JSON.stringify({ id, type, ...fields })}\n`);
      });
    },
    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Closing its input is Pi's orderly shutdown. */
    close: () => child.stdin.end(),
  };
}

/** The first line of a session file, read without the rest. */
function header(path) {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(64 << 10);
    const text = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString("utf8");
    const end = text.indexOf("\n");
    return end === -1 ? null : parse(text.slice(0, end));
  } finally {
    closeSync(fd);
  }
}

function sessionFiles() {
  try {
    return readdirSync(sessionsDir, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".jsonl")).map((name) => join(sessionsDir, name));
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
}

function listSessions(cwd) {
  const sessions = sessionFiles().flatMap((path) => {
    const head = header(path);
    if (head?.type !== "session" || typeof head.id !== "string" || typeof head.cwd !== "string") return [];
    if (cwd !== undefined && head.cwd !== cwd) return [];
    return [{ sessionId: head.id, cwd: head.cwd, updatedAt: statSync(path).mtime.toISOString() }];
  });
  return { sessions: sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) };
}

/** Each update a conversation's messages make, as the turns that wrote them sent them. */
function replay(sessionId, messages) {
  for (const m of messages) {
    if (m?.role === "user") for (const text of texts(m.content)) update(sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text } });
    if (m?.role === "assistant" && Array.isArray(m.content)) {
      for (const c of m.content) {
        if (c?.type === "text" && typeof c.text === "string") update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: c.text } });
        if (c?.type === "toolCall" && typeof c.id === "string") update(sessionId, toolCall(c.id, c.name, c.arguments));
      }
    }
    if (m?.role === "toolResult" && typeof m.toolCallId === "string") update(sessionId, toolResult(m.toolCallId, m.content, m.isError === true));
  }
}

/** The one session this process serves, once `session/new` or `session/load` opened it. */
let open = null;
/** Turns run one at a time, so a prompt that arrives during one waits for it. */
let turns = Promise.resolve();
/** The client closed its end, and Pi is shutting down. */
let closing = false;

async function openSession(cwd, args, loaded) {
  if (open !== null) throw new AcpError(-32600, `this adapter serves one session, and ${open.sessionId} is open`);
  // Node names a missing working folder as a missing `pi`.
  if (typeof cwd !== "string" || !existsSync(cwd)) throw new AcpError(-32602, `the session's folder ${JSON.stringify(cwd)} does not exist`);
  const pi = startPi(args, cwd);
  try {
    const state = await pi.command("get_state");
    if (loaded !== undefined) {
      if (state.sessionId !== loaded) throw new Error(`pi opened session ${state.sessionId}, not ${loaded}`);
      replay(state.sessionId, (await pi.command("get_messages")).messages ?? []);
    }
    const { models } = await pi.command("get_available_models");
    if (models.length === 0) throw new AcpError(-32000, "Authentication required: pi has no model it can call, so it is not signed in to any provider");
    open = { sessionId: state.sessionId, pi, turn: null };
    // The client learns that Pi died when this process ends.
    void pi.exited.then((why) => {
      open.turn?.finish(why);
      if (!closing) process.stderr.write(`nexus-pi-acp: ${why.message}\n`);
      process.exit(closing ? 0 : 1);
    });
    return { sessionId: state.sessionId, models: { currentModelId: modelId(state.model), availableModels: models.map((m) => ({ modelId: modelId(m), name: m.name })) } };
  } catch (err) {
    pi.close();
    throw err;
  }
}

function sessionOf(params) {
  if (open === null || params?.sessionId !== open.sessionId) throw new AcpError(-32602, `no session ${params?.sessionId} is open`);
  return open;
}

/** Runs one prompt to Pi's settling, and answers request `id`. */
function runTurn(id, session, text) {
  return new Promise((resolve) => {
    const usage = { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0 };
    let last = null;
    const off = session.pi.on((record) => {
      if (record.type === "message_update") {
        const e = record.assistantMessageEvent;
        if (e?.type === "text_delta" && typeof e.delta === "string") update(session.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: e.delta } });
      } else if (record.type === "tool_execution_start") {
        update(session.sessionId, toolCall(record.toolCallId, record.toolName, record.args));
      } else if (record.type === "tool_execution_end") {
        update(session.sessionId, toolResult(record.toolCallId, record.result?.content, record.isError === true));
      } else if (record.type === "message_end" && record.message?.role === "assistant") {
        last = record.message;
        const u = record.message.usage ?? {};
        for (const [ours, pis] of [["inputTokens", "input"], ["outputTokens", "output"], ["cachedReadTokens", "cacheRead"], ["cachedWriteTokens", "cacheWrite"]]) {
          usage[ours] += Number.isSafeInteger(u[pis]) && u[pis] > 0 ? u[pis] : 0;
        }
      } else if (record.type === "agent_settled") {
        finish(null, record.aborted === true);
      }
    });
    const turn = { cancelled: false, finish: (err) => finish(err, false) };
    session.turn = turn;
    function finish(err, aborted) {
      if (session.turn !== turn) return;
      session.turn = null;
      off();
      if (turn.cancelled || aborted) {
        write({ id, result: { stopReason: "cancelled", usage: { ...usage, totalTokens: total(usage) } } });
      } else if (err !== null || last?.stopReason === "error") {
        write({ id, error: { code: -32603, message: err?.message ?? (typeof last.errorMessage === "string" ? last.errorMessage : "pi's model call failed and gave no reason") } });
      } else {
        write({ id, result: { stopReason: last?.stopReason === "length" ? "max_tokens" : "end_turn", usage: { ...usage, totalTokens: total(usage) } } });
      }
      resolve();
    }
    session.pi.command("prompt", { message: text }).then((data) => {
      if (data?.disposition === "handled") finish(null, false);
    }, (err) => finish(err, false));
  });
}

const total = (usage) => usage.inputTokens + usage.outputTokens + usage.cachedReadTokens + usage.cachedWriteTokens;

async function handle(method, params, id) {
  switch (method) {
    case "initialize":
      return {
        protocolVersion: 1,
        agentInfo: { name: "nexus-pi-acp", title: "Pi through Nexus" },
        agentCapabilities: { loadSession: true, promptCapabilities: { image: false, audio: false, embeddedContext: false }, sessionCapabilities: { list: {} } },
        authMethods: [],
      };
    case "session/new":
      return openSession(params?.cwd, []);
    case "session/load": {
      const path = sessionFiles().find((file) => file.endsWith(`_${params?.sessionId}.jsonl`));
      if (typeof params?.sessionId !== "string" || path === undefined) throw new AcpError(-32002, `Session not found: ${params?.sessionId}`);
      return openSession(params.cwd, ["--session", path], params.sessionId);
    }
    case "session/list":
      return listSessions(typeof params?.cwd === "string" ? params.cwd : undefined);
    case "session/set_model": {
      const { pi } = sessionOf(params);
      const slash = typeof params.modelId === "string" ? params.modelId.indexOf("/") : -1;
      if (slash <= 0) throw new AcpError(-32602, `expected a model as provider/model, not ${JSON.stringify(params.modelId)}`);
      await pi.command("set_model", { provider: params.modelId.slice(0, slash), modelId: params.modelId.slice(slash + 1) });
      return {};
    }
    case "session/prompt": {
      const session = sessionOf(params);
      const text = (Array.isArray(params.prompt) ? params.prompt : []).flatMap((block) => texts([block])).join("\n\n");
      turns = turns.then(() => runTurn(id, session, text));
      return undefined;
    }
    case "session/cancel": {
      const turn = open?.sessionId === params?.sessionId ? open.turn : null;
      if (turn !== null && !turn.cancelled) {
        turn.cancelled = true;
        open.pi.command("abort").catch(() => {});
      }
      return undefined;
    }
    default:
      throw new AcpError(-32601, `Method not found: ${method}`);
  }
}

eachLine(process.stdin, (line) => {
  const message = parse(line);
  if (message === null || typeof message.method !== "string") return;
  const { id, method, params } = message;
  handle(method, params, id).then((result) => {
    if (id !== undefined && result !== undefined) write({ id, result });
  }, (err) => {
    if (id !== undefined) write({ id, error: { code: err instanceof AcpError ? err.code : -32603, message: err.message } });
  });
});
process.stdin.on("end", () => {
  closing = true;
  if (open === null) process.exit(0);
  open.pi.close();
});
