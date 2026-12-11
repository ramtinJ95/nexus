/**
 * A stand-in for `agy acp`, the Antigravity CLI's Agent Client Protocol server, that replays what spike W0 recorded
 * from agy 1.5.25 in a pylon. acp-fixtures/ holds those logs, copied unchanged from interrogate/acp-worker/out/ at f68a8d34. It
 * keeps each behaviour of agy's that a bridge has to handle:
 *
 * - A prompt whose text a log recorded replays that turn: each update and permission request at its recorded time,
 *   divided by NEXUS_FAKE_ACP_SPEED, waiting for the answer to each request. Any other prompt replays the recorded
 *   long reply's updates, with the prompt's own text as the reply, cut where that reply's chunks were cut.
 * - A prompt that arrives while another runs answers the running one `end_turn` at once, with its recorded usage. The
 *   running turn's updates go on, and the new turn's follow them.
 * - `session/cancel` fails the running tool call as the recorded cancel did, and answers the prompt `cancelled`. A
 *   recorded turn that only a cancel ended waits for one.
 * - `session/new` ignores a session ID the caller names. `session/load` of an ID it never made answers
 *   `Session not found`. A load replays the session's conversation as updates before it answers, and its answer
 *   names the default model, whatever `session/set_model` set before.
 * - With NEXUS_FAKE_ACP_ON_LOAD set, a load's answer is followed by that text as an `agent_message_chunk`, sent before
 *   the agent reads another message, as codex-acp 2.13.0 sends Codex's warning about its config. It waits 20 ms after
 *   the answer, so that a client that sends its prompt at once has sent it before the text.
 * - With NEXUS_FAKE_ACP_SIGNED_OUT=1, `session/new` answers without models, as with a refused sign-in, and each
 *   prompt gets the recorded error reply and `end_turn`. Set to a path instead, it is signed out until that file exists, and
 *   while signed out `session/list` answers `Authentication required`, as agy 1.5.25 does until its token file exists.
 * - `session/list` gives each session's ID and the `cwd` it was made in, as agy's does. With NEXUS_FAKE_ACP_NO_LIST=1
 *   it offers no `session/list`, as an agent without one does.
 * - The prompt `recall`, in a session this process loaded, replies with that session's first prompt, as an agent that
 *   remembers its conversation would.
 *
 * Its sessions are files under ~/.fake-acp-agent/, so a new process loads them: <id>.jsonl, a line of `{"cwd"}` and
 * then a line per turn, `{"prompt","reply","tools"}`. NEXUS_FAKE_ACP_TRACE names a file it appends each message to,
 * as a fixture line: `{"t","dir","msg"}`, with `>` for a message to it and `<` for one from it, `t` in Unix
 * milliseconds, and `busy` on a prompt that arrived while another ran. Its first line is `{"pid"}`.
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

const fixtures = new URL("./acp-fixtures/", import.meta.url);
/** Each log by its scenario, the start of its file name. */
const logs = Object.fromEntries(readdirSync(fixtures).map((name) => [name.split("-")[0], readFileSync(new URL(name, fixtures), "utf8").trim().split("\n").map((l) => JSON.parse(l))]));
const speed = Number(process.env.NEXUS_FAKE_ACP_SPEED ?? 1);
const signedOutAs = process.env.NEXUS_FAKE_ACP_SIGNED_OUT;
const signedInBy = signedOutAs === undefined || signedOutAs === "1" ? undefined : signedOutAs;
const listRefused = () => signedInBy !== undefined && !existsSync(signedInBy);
const signedOut = () => signedOutAs === "1" || listRefused();
const onLoad = process.env.NEXUS_FAKE_ACP_ON_LOAD;
const lists = process.env.NEXUS_FAKE_ACP_NO_LIST !== "1";
const trace = process.env.NEXUS_FAKE_ACP_TRACE;
const store = join(homedir(), ".fake-acp-agent");

const sentIn = (log, method) => log.find((l) => l.dir === ">" && l.msg.method === method);
const answerIn = (log, request) => log.find((l) => l.dir === "<" && l.msg.id === request.msg.id && !("method" in l.msg)).msg;
const updateOf = (event) => event.msg.params?.update;
const isChunk = (event) => updateOf(event)?.sessionUpdate === "agent_message_chunk";

/** Each prompt a log sent, with what the agent sent until it answered: before a cancel in `events`, after it in `cancel`. */
function turnsOf(log) {
  return log.flatMap((p, i) => {
    if (p.dir !== ">" || p.msg.method !== "session/prompt") return [];
    const events = [];
    let cancel = null;
    for (const l of log.slice(i + 1)) {
      if (l.dir === "<" && l.msg.id === p.msg.id && !("method" in l.msg)) return [{ text: p.msg.params.prompt[0].text, events, answer: l.msg.result, cancel }];
      if (l.dir === ">" && l.msg.method === "session/cancel") cancel = [];
      else if (l.dir === "<" && "method" in l.msg) (cancel ?? events).push({ t: l.t - p.t, msg: l.msg });
    }
    return [];
  });
}

const turns = new Map(["tool", "chunk", "load", "setmodel"].flatMap((s) => turnsOf(logs[s])).map((turn) => [turn.text, turn]));
const longReply = turnsOf(logs.chunk)[0];
const cancelled = turnsOf(logs.tool).find((turn) => turn.cancel !== null);
const signedOutTurn = turnsOf(logs.hello)[0];
const agyInitialized = answerIn(logs.tool, sentIn(logs.tool, "initialize")).result;
const { list: _, ...unlisted } = agyInitialized.agentCapabilities.sessionCapabilities;
const initialized = lists ? agyInitialized : { ...agyInitialized, agentCapabilities: { ...agyInitialized.agentCapabilities, sessionCapabilities: unlisted } };
const opened = answerIn(logs.tool, sentIn(logs.tool, "session/new")).result;
const openedSignedOut = answerIn(logs.hello, sentIn(logs.hello, "session/new")).result;
const loaded = answerIn(logs.load, sentIn(logs.load, "session/load")).result;
const modelSet = answerIn(logs.setmodel, sentIn(logs.setmodel, "session/set_model")).result;
const modelUpdate = logs.setmodel.find((l) => l.msg?.params?.update?.sessionUpdate === "config_option_update").msg;
const notFound = answerIn(logs.newid, sentIn(logs.newid, "session/load")).error;

/** The long reply's turn with `text` as its reply, in pieces as long as its chunks were, as far apart as they were. */
function echoTurn(text) {
  const chunks = longReply.events.filter(isChunk);
  const [first, last] = [chunks[0], chunks.at(-1)];
  const gap = (last.t - first.t) / (chunks.length - 1);
  const pieces = [];
  for (let at = 0; at < text.length;) {
    const size = updateOf(chunks[pieces.length % chunks.length]).content.text.length;
    pieces.push(text.slice(at, at + size));
    at += size;
  }
  const end = first.t + gap * (pieces.length - 1);
  const piece = (text, i) => ({ t: first.t + gap * i, msg: { ...first.msg, params: { ...first.msg.params, update: { ...updateOf(first), content: { type: "text", text } } } } });
  return {
    ...longReply,
    text,
    events: [
      ...longReply.events.slice(0, longReply.events.indexOf(first)),
      ...pieces.map(piece),
      ...longReply.events.slice(longReply.events.indexOf(last) + 1).map((e) => ({ ...e, t: e.t - last.t + end })),
    ],
  };
}

function out(msg) {
  if (trace !== undefined) appendFileSync(trace, `${JSON.stringify({ t: Date.now(), dir: "<", msg })}\n`);
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}
const forSession = (msg, sessionId) => ({ ...msg, params: { ...msg.params, sessionId } });

/** Each session read or made, by its ID: the folder it was made in, and its turns. */
const sessions = new Map();
/** The sessions this process loaded, whose `recall` replies with their first prompt. */
const loadedHere = new Set();
function read(id) {
  if (!sessions.has(id)) {
    try {
      const [header, ...turns] = readFileSync(join(store, `${id}.jsonl`), "utf8").trimEnd().split("\n").map((l) => JSON.parse(l));
      sessions.set(id, { cwd: header.cwd, turns });
    } catch {
      return undefined;
    }
  }
  return sessions.get(id);
}
const historyOf = (id) => read(id)?.turns;
function save(id) {
  const { cwd, turns } = sessions.get(id);
  mkdirSync(store, { recursive: true });
  writeFileSync(join(store, `${id}.jsonl`), [{ cwd }, ...turns].map((l) => `${JSON.stringify(l)}\n`).join(""));
}

/** Prompts in arrival order: the one whose updates play first, then those that wait for it. */
const runs = [];
const asked = new Map();
let nextRequest = 1;
let modelChanged = false;
/** Once a load has text to send after its answer, the chain every later message waits on, so none is handled before that text is out. */
let backlog = null;

function answer(run, result) {
  run.answered = true;
  out({ jsonrpc: "2.0", result, id: run.id });
}

function cancel(run) {
  run.cancelled = true;
  run.stop();
  if (run.openTool !== null) {
    const failed = cancelled.cancel.find((e) => updateOf(e)?.sessionUpdate === "tool_call_update");
    out(forSession({ ...failed.msg, params: { ...failed.msg.params, update: { ...updateOf(failed), toolCallId: run.openTool } } }, run.session));
  }
  if (!run.answered) answer(run, { stopReason: "cancelled", usage: cancelled.answer.usage });
}

/** Notes what the conversation keeps of an update, which a load replays. */
function keep(run, update) {
  if (update?.sessionUpdate === "agent_message_chunk") run.kept.reply += update.content.text;
  if (update?.sessionUpdate === "tool_call") run.openTool = update.toolCallId;
  if (update?.sessionUpdate === "tool_call_update" && (update.status === "completed" || update.status === "failed")) {
    if (run.openTool === update.toolCallId) run.openTool = null;
    run.kept.tools.push({ ...update, sessionUpdate: "tool_call" });
  }
}

async function play(run) {
  if (modelChanged) {
    modelChanged = false;
    out(forSession(modelUpdate, run.session));
  }
  let last = 0;
  for (const event of run.turn.events) {
    await Promise.race([sleep((event.t - last) / speed), run.stopped]);
    if (run.cancelled) break;
    last = event.t;
    if (event.msg.method === "session/request_permission") {
      const id = String(nextRequest++);
      out({ ...forSession(event.msg, run.session), id });
      await Promise.race([new Promise((resolve) => asked.set(id, resolve)), run.stopped]);
    } else {
      out(forSession(event.msg, run.session));
      keep(run, updateOf(event));
    }
  }
  if (!run.cancelled && run.turn.cancel !== null) await run.stopped;
  if (!run.answered) answer(run, run.turn.answer);
  historyOf(run.session).push(run.kept);
  save(run.session);
  runs.shift();
  if (runs.length > 0) void play(runs[0]);
}

function prompt(msg) {
  const { sessionId, prompt: [{ text }] } = msg.params;
  let stop;
  const run = {
    id: msg.id, session: sessionId, answered: false, cancelled: false, openTool: null,
    turn: signedOut() ? signedOutTurn : turns.get(text) ?? echoTurn(text === "recall" && loadedHere.has(sessionId) ? historyOf(sessionId)[0]?.prompt ?? text : text),
    kept: { prompt: text, reply: "", tools: [] },
    stopped: new Promise((resolve) => { stop = resolve; }),
  };
  run.stop = stop;
  const running = runs.find((r) => !r.answered);
  if (running !== undefined) answer(running, { stopReason: "end_turn", usage: running.turn.answer.usage });
  runs.push(run);
  if (runs.length === 1) void play(run);
}

function replay(sessionId, history) {
  const update = (u) => out({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
  for (const turn of history) {
    update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: turn.prompt } });
    for (const tool of turn.tools) update(tool);
    if (turn.reply !== "") update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: turn.reply } });
  }
}

function handle(msg) {
  const reply = (result) => out({ jsonrpc: "2.0", result, id: msg.id });
  const fail = (error) => out({ jsonrpc: "2.0", error, id: msg.id });
  if (msg.method === undefined) return asked.get(msg.id)?.(msg.result);
  switch (msg.method) {
    case "initialize":
      return reply(initialized);
    case "session/new": {
      const sessionId = randomUUID();
      sessions.set(sessionId, { cwd: msg.params.cwd, turns: [] });
      save(sessionId);
      return reply({ ...signedOut() ? openedSignedOut : opened, sessionId });
    }
    case "session/load": {
      const history = historyOf(msg.params.sessionId);
      if (history === undefined) return fail({ ...notFound, message: `Session not found: ${msg.params.sessionId}` });
      replay(msg.params.sessionId, history);
      loadedHere.add(msg.params.sessionId);
      reply({ ...loaded, sessionId: msg.params.sessionId });
      if (onLoad !== undefined) {
        const said = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: onLoad } };
        backlog = sleep(20).then(() => out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: said } }));
      }
      return;
    }
    case "session/list": {
      if (!lists) return fail({ code: -32601, message: `Method not found: ${msg.method}` });
      if (listRefused()) return fail({ code: -32000, message: "Authentication required" });
      const ids = (existsSync(store) ? readdirSync(store, { withFileTypes: true }) : []).flatMap((f) => f.isFile() && f.name.endsWith(".jsonl") ? [f.name.slice(0, -".jsonl".length)] : []);
      return reply({ sessions: ids.flatMap((id) => { const s = read(id); return s === undefined ? [] : [{ sessionId: id, cwd: s.cwd }]; }) });
    }
    case "session/set_model":
      modelChanged = true;
      return reply(modelSet);
    case "session/prompt":
      return prompt(msg);
    case "session/cancel": {
      const running = runs.findLast((r) => !r.answered);
      if (running !== undefined) cancel(running);
      return;
    }
    default:
      return fail({ code: -32601, message: `Method not found: ${msg.method}` });
  }
}

if (trace !== undefined) appendFileSync(trace, `${JSON.stringify({ pid: process.pid })}\n`);
createInterface({ input: process.stdin, crlfDelay: Infinity })
  .on("line", (line) => {
    const msg = JSON.parse(line);
    if (trace !== undefined) appendFileSync(trace, `${JSON.stringify({ t: Date.now(), dir: ">", msg, ...msg.method === "session/prompt" && runs.some((r) => !r.answered) ? { busy: true } : {} })}\n`);
    if (backlog === null) handle(msg);
    else backlog = backlog.then(() => handle(msg));
  })
  .on("close", () => process.exit(0));
