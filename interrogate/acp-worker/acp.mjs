// A throwaway ACP client for probing `agy acp`. Every message in and out is appended to a JSONL file.
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

export function client(scratch, outFile, { allow = true, args = ["acp"] } = {}) {
  const t0 = Date.now();
  const log = (dir, msg) => appendFileSync(outFile, JSON.stringify({ ms: Date.now() - t0, dir, msg }) + "\n");
  const child = spawn(process.env.AGY_BIN ?? join(homedir(), ".local/bin/agy"), args, { cwd: scratch, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  const listeners = new Set();
  let nextId = 1;
  child.stderr.on("data", (d) => log("stderr", String(d).slice(0, 2000)));
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => { log("exit", { code, signal }); resolve({ code, signal }); }));
  createInterface({ input: child.stdout }).on("line", (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { log("in-raw", line.slice(0, 2000)); return; }
    log("in", msg);
    if (msg.method !== undefined && msg.id !== undefined) {
      // A request from the agent.
      if (msg.method === "session/request_permission" && allow !== "ignore") {
        const options = msg.params?.options ?? [];
        const pick = allow ? options.find((o) => String(o.kind).startsWith("allow")) : options.find((o) => String(o.kind).startsWith("reject"));
        write({ jsonrpc: "2.0", id: msg.id, result: { outcome: pick === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId: pick.optionId } } });
      } else if (msg.method !== "session/request_permission") {
        write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
      }
    } else if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve } = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    }
    for (const l of listeners) l(msg);
  });
  function write(msg) {
    log("out", msg);
    child.stdin.write(JSON.stringify(msg) + "\n");
  }
  return {
    child, exited, ms: () => Date.now() - t0,
    request(method, params) {
      const id = nextId++;
      const p = new Promise((resolve) => pending.set(id, { resolve }));
      write({ jsonrpc: "2.0", id, method, params });
      return p;
    },
    notify(method, params) { write({ jsonrpc: "2.0", method, params }); },
    on(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    /** Resolves with the first message `test` accepts, or null after `ms`. */
    waitFor(test, ms) {
      return new Promise((resolve) => {
        const timer = setTimeout(() => { off(); resolve(null); }, ms);
        const off = this.on((msg) => { if (test(msg)) { clearTimeout(timer); off(); resolve(msg); } });
      });
    },
    async close() { child.stdin.end(); const r = await Promise.race([exited, new Promise((res) => setTimeout(() => res(null), 3000))]); if (r === null) child.kill("SIGKILL"); },
  };
}

export const init = (c) => c.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
export const text = (t) => [{ type: "text", text: t }];
export const update = (msg) => msg.method === "session/update" ? msg.params.update : null;
