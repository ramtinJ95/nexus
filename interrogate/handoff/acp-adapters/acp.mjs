// A throwaway ACP client for S0, grown from ../../acp-worker/acp.mjs. It spawns one adapter and appends every
// message in and out to a JSON-lines log as {ms, dir, msg}. `dir` is "out", "in", "stderr", "exit" or "note".
// What reaches the log or the console passes through scrub() first, because the logs are committed.
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const secrets = (() => {
  const found = ["GH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "NEXUS_CHATGPT_TOKEN"].map((k) => process.env[k]);
  try {
    const pi = JSON.parse(readFileSync(`${process.env.S0_REAL_HOME ?? "/home/user"}/.pi/agent/auth.json`, "utf8"));
    for (const cred of Object.values(pi)) found.push(cred?.access, cred?.refresh);
  } catch {}
  return found.filter((s) => typeof s === "string" && s.length >= 8);
})();

/** Cuts each UUID to its first 8 characters and masks tokens, so a log names no session in full and holds no secret. */
export function scrub(text) {
  let out = String(text);
  for (const s of secrets) out = out.split(s).join("<secret>");
  return out
    .replace(/(?<![0-9a-f])([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/gi, "$1…")
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*/g, "<jwt>")
    .replace(/\b(Bearer)\s+[^\s"'\\]+/gi, "$1 <secret>")
    .replace(/\bsk-[A-Za-z0-9_-]{10,}/g, "<secret>")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<email>");
}

export const say = (...parts) => console.log(scrub(parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ")));

/** The PIDs and command lines of every process below `pid`. */
export function descendants(pid) {
  const rows = execFileSync("ps", ["-e", "-o", "pid=,ppid=,args="], { encoding: "utf8" }).trim().split("\n").map((l) => {
    const m = l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    return { pid: Number(m[1]), ppid: Number(m[2]), args: m[3] };
  });
  const out = [];
  const walk = (p) => { for (const r of rows.filter((r) => r.ppid === p)) { out.push(r); walk(r.pid); } };
  walk(pid);
  return out;
}

export const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

export function client(argv, { cwd, env, log }) {
  const t0 = Date.now();
  const write = (dir, msg) => appendFileSync(log, scrub(JSON.stringify({ ms: Date.now() - t0, dir, msg })) + "\n");
  const child = spawn(argv[0], argv.slice(1), { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  const listeners = new Set();
  let nextId = 1;
  child.stderr.on("data", (d) => write("stderr", String(d).slice(0, 4000)));
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => { write("exit", { code, signal }); resolve({ code, signal }); }));
  createInterface({ input: child.stdout }).on("line", (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { write("in-raw", line.slice(0, 4000)); return; }
    write("in", msg);
    if (msg.method !== undefined && msg.id !== undefined) {
      // The pylon is the sandbox, so the probe allows as the bridge does.
      if (msg.method === "session/request_permission") {
        const options = msg.params?.options ?? [];
        const pick = options.find((o) => o.kind === "allow_once") ?? options.find((o) => o.kind === "allow_always");
        send({ jsonrpc: "2.0", id: msg.id, result: { outcome: pick === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId: pick.optionId } } });
      } else {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
      }
    } else if (msg.id !== undefined && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
    for (const l of listeners) l(msg);
  });
  function send(msg) {
    write("out", msg);
    child.stdin.write(JSON.stringify(msg) + "\n");
  }
  child.stdin.on("error", () => {});
  return {
    child, exited, ms: () => Date.now() - t0,
    note: (what, data = {}) => write("note", { what, ...data }),
    /** Resolves with the answer, or with {timeout: ms} when none comes in time. */
    request(method, params, ms = 120_000) {
      const id = nextId++;
      const answer = new Promise((resolve) => pending.set(id, resolve));
      send({ jsonrpc: "2.0", id, method, params });
      return Promise.race([answer, new Promise((res) => setTimeout(() => res({ timeout: ms }), ms))]);
    },
    notify(method, params) { send({ jsonrpc: "2.0", method, params }); },
    on(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    waitFor(test, ms) {
      return new Promise((resolve) => {
        const timer = setTimeout(() => { off(); resolve(null); }, ms);
        const off = this.on((msg) => { if (test(msg)) { clearTimeout(timer); off(); resolve(msg); } });
      });
    },
    async close() {
      child.stdin.end();
      const r = await Promise.race([exited, new Promise((res) => setTimeout(() => res(null), 5000))]);
      if (r === null) child.kill("SIGKILL");
      return r;
    },
  };
}

export const init = (c) => c.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
export const text = (t) => [{ type: "text", text: t }];
export const update = (msg) => (msg.method === "session/update" ? msg.params.update : null);
