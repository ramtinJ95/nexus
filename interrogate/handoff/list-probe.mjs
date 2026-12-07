// Throwaway: asks an ACP server for session/list and prints the shape of what it returns. No prompt, no new session.
// usage: node list-probe.mjs <cwd filter or ""> -- <argv of the ACP server>
import { spawn } from "node:child_process";
const sep = process.argv.indexOf("--");
const filter = process.argv[2] === "--" ? "" : process.argv[2];
const argv = process.argv.slice(sep + 1);
const child = spawn(argv[0], argv.slice(1), { stdio: ["pipe", "pipe", "ignore"] });
let buffer = "";
const waiting = new Map();
let next = 1;
child.stdout.on("data", (chunk) => {
  buffer += chunk;
  for (let at = buffer.indexOf("\n"); at !== -1; at = buffer.indexOf("\n")) {
    const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
    let message; try { message = JSON.parse(line); } catch { continue; }
    if (message.id !== undefined && waiting.has(message.id)) { waiting.get(message.id)(message); waiting.delete(message.id); }
  }
});
const call = (method, params) => new Promise((resolve) => {
  const id = next++;
  waiting.set(id, resolve);
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
});
const timer = setTimeout(() => { console.log("timeout"); child.kill(); process.exit(1); }, 30000);
await call("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
const answer = await call("session/list", filter === "" ? {} : { cwd: filter });
if (answer.error) console.log("error:", JSON.stringify(answer.error));
else {
  const sessions = answer.result?.sessions ?? [];
  console.log("result keys:", Object.keys(answer.result ?? {}).join(","), "| sessions:", sessions.length, "| nextCursor:", answer.result?.nextCursor === undefined ? "none" : "set");
  console.log("session keys:", [...new Set(sessions.flatMap((s) => Object.keys(s)))].join(","));
  const cwds = new Map();
  for (const s of sessions) cwds.set(s.cwd, (cwds.get(s.cwd) ?? 0) + 1);
  for (const [cwd, n] of [...cwds].slice(0, 12)) console.log(`  cwd ${cwd}: ${n}`);
}
clearTimeout(timer);
child.kill();
process.exit(0);
