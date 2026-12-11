#!/usr/bin/env node
/**
 * A stand-in for `pi --mode rpc` that a test installs as `pi` on PATH, with the records Pi 1.5.0 sends
 * (interrogate/handoff/pi.md at f68a8d34). A prompt's text scripts its turn:
 *
 * - `run: <command>` runs the command with `sh -c` as a `bash` tool call, then replies with what it printed.
 * - `fail: <text>` ends the model call with `stopReason: "error"` and the text as its `errorMessage`.
 * - Any other prompt is answered `ok from <provider>/<model>`.
 *
 * Each model call reports `usage` of 100 input, 10 output and 50 cache-read tokens. `abort` kills a running command.
 * A second `prompt` during a run is refused, as Pi refuses one without `streamingBehavior`. Sessions are files under
 * ~/.pi/agent/sessions, written as Pi writes them, so a new process opens one with `--session <file>`, and refuses a
 * file whose recorded folder is gone. With NEXUS_FAKE_PI_SIGNED_OUT=1 it has no models, as Pi with no sign-in. Each
 * process appends its PID to ~/fake-pi.pids, so a test can end what it started.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const models = process.env.NEXUS_FAKE_PI_SIGNED_OUT === "1" ? [] : [
  { provider: "openai", id: "gpt-6.1-sol", name: "GPT-6.1 Sol" },
  { provider: "openai", id: "gpt-5-mini", name: "GPT-5 mini" },
];
appendFileSync(join(homedir(), "fake-pi.pids"), `${process.pid}\n`);
const unknown = { provider: "unknown", id: "unknown", name: "unknown" };
const args = process.argv.slice(2);
const sessionFlag = args.indexOf("--session");

let session;
if (sessionFlag === -1) {
  const id = randomUUID();
  const dir = join(homedir(), ".pi/agent/sessions", `--${process.cwd().slice(1).replaceAll("/", "-")}--`);
  session = { id, file: join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}_${id}.jsonl`), cwd: process.cwd(), messages: [], written: false };
} else {
  const file = args[sessionFlag + 1];
  const [head, ...entries] = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  if (!existsSync(head.cwd)) {
    process.stderr.write(`Stored session working directory does not exist: ${head.cwd}\n`);
    process.exit(1);
  }
  session = { id: head.id, file, cwd: head.cwd, messages: entries.flatMap((e) => e.type === "message" ? [e.message] : []), written: true };
}
let model = models[0] ?? unknown;
let run = null;

const out = (record) => process.stdout.write(`${JSON.stringify(record)}\n`);
const respond = (id, command, data) => out({ id, type: "response", command, success: true, ...data === undefined ? {} : { data } });
const refuse = (id, command, error) => out({ id, type: "response", command, success: false, error });

function keep(message) {
  session.messages.push(message);
  if (!session.written) {
    mkdirSync(join(session.file, ".."), { recursive: true });
    appendFileSync(session.file, `${JSON.stringify({ type: "session", version: 3, id: session.id, timestamp: new Date().toISOString(), cwd: session.cwd })}\n`);
    session.written = true;
  }
  appendFileSync(session.file, `${JSON.stringify({ type: "message", id: randomUUID().slice(0, 8), message })}\n`);
}

function assistant(content, more = {}) {
  const message = { role: "assistant", content, provider: model.provider, model: model.id, usage: { input: 100, output: 10, cacheRead: 50, cacheWrite: 0, totalTokens: 160 }, stopReason: "stop", ...more };
  out({ type: "message_start", message: { ...message, content: [], stopReason: "pending" } });
  for (const c of content) {
    if (c.type === "text") out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: c.text } });
  }
  out({ type: "message_end", message });
  keep(message);
}

function settle(aborted) {
  out({ type: "agent_end", messages: [], willRetry: false });
  out({ type: "agent_settled", aborted });
  const done = run;
  run = null;
  done.onSettled?.();
}

function runTurn(text) {
  run = { aborted: false, child: null };
  out({ type: "agent_start" });
  keep({ role: "user", content: [{ type: "text", text }] });
  if (text.startsWith("fail: ")) {
    assistant([], { stopReason: "error", errorMessage: text.slice("fail: ".length), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } });
    return settle(false);
  }
  if (!text.startsWith("run: ")) {
    assistant([{ type: "text", text: `ok from ${model.provider}/${model.id}` }]);
    return settle(false);
  }
  const command = text.slice("run: ".length);
  const id = `call_${randomUUID().slice(0, 8)}`;
  assistant([{ type: "toolCall", id, name: "bash", arguments: { command } }], { stopReason: "toolUse" });
  out({ type: "tool_execution_start", toolCallId: id, toolName: "bash", args: { command } });
  let printed = "";
  const child = spawn("sh", ["-c", command], { stdio: ["ignore", "pipe", "pipe"], detached: true });
  run.child = child;
  child.stdout.on("data", (chunk) => { printed += chunk; });
  child.on("close", () => {
    const aborted = run.aborted;
    const content = [{ type: "text", text: aborted ? "Command aborted" : printed }];
    out({ type: "tool_execution_end", toolCallId: id, toolName: "bash", result: { content }, isError: aborted });
    keep({ role: "toolResult", toolCallId: id, toolName: "bash", content, isError: aborted });
    if (aborted) assistant([], { stopReason: "aborted", errorMessage: "The operation was aborted." });
    else assistant([{ type: "text", text: `it printed ${printed.trim()}` }]);
    settle(aborted);
  });
}

let rest = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  const lines = (rest + chunk).split("\n");
  rest = lines.pop();
  for (const line of lines) handle(JSON.parse(line));
});
process.stdin.on("end", () => {
  if (run?.child) process.kill(-run.child.pid, "SIGKILL");
  process.exit(0);
});

function handle({ id, type, ...command }) {
  switch (type) {
    case "get_state":
      return respond(id, type, { model, sessionId: session.id, sessionFile: session.file, isStreaming: run !== null, messageCount: session.messages.length });
    case "get_messages":
      return respond(id, type, { messages: session.messages });
    case "get_available_models":
      return respond(id, type, { models });
    case "set_model": {
      const found = models.find((m) => m.provider === command.provider && m.id === command.modelId);
      if (found === undefined) return refuse(id, type, `Model not found: ${command.provider}/${command.modelId}`);
      model = found;
      return respond(id, type, found);
    }
    case "prompt":
      if (run !== null) return refuse(id, type, "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.");
      respond(id, type, { disposition: "started" });
      return runTurn(command.message);
    case "abort":
      if (run === null) return respond(id, type);
      run.aborted = true;
      run.onSettled = () => respond(id, type);
      return run.child === null ? undefined : process.kill(-run.child.pid, "SIGTERM");
    default:
      return refuse(id, type, `Unknown command: ${type}`);
  }
}
