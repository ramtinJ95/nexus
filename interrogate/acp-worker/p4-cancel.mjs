// Turn A runs a long command and gets session/cancel mid-tool. Then turn B in the same session.
import { execFileSync } from "node:child_process";
import { client, init, text, update } from "./acp.mjs";
const [scratch, out] = process.argv.slice(2);
const width = Number(process.env.WIDTH ?? 300);
const sleeping = () => { try { return execFileSync("pgrep", ["-af", "^sleep 41$"], { encoding: "utf8" }).trim(); } catch { return "(none)"; } };
const c = client(scratch, out);
await init(c);
const s = await c.request("session/new", { cwd: scratch, mcpServers: [] });
const sessionId = s.result.sessionId;
console.log("sessionId", sessionId);
c.on((msg) => {
  const u = update(msg);
  if (u !== null) {
    const { sessionUpdate, ...rest } = u;
    if (sessionUpdate === "available_commands_update" || sessionUpdate === "agent_thought_chunk") return;
    const shown = sessionUpdate.startsWith("tool_call") ? { toolCallId: rest.toolCallId, name: rest.name, status: rest.status, rawOutput: rest.rawOutput } : rest;
    console.log(`${String(c.ms()).padStart(6)}ms update ${sessionUpdate} ${JSON.stringify(shown).slice(0, width)}`);
  } else if (msg.method !== undefined) {
    console.log(`${String(c.ms()).padStart(6)}ms AGENT ${msg.id === undefined ? "notification" : "request"} ${msg.method}`);
  }
});
const started = c.waitFor((msg) => msg.method === "session/request_permission", 60_000);
const a = c.request("session/prompt", { sessionId, prompt: text("run the shell command `sleep 41` and then say done") });
await started;
await new Promise((res) => setTimeout(res, 3000));
console.log(`${String(c.ms()).padStart(6)}ms sleep processes before cancel: ${sleeping()}`);
console.log(`${String(c.ms()).padStart(6)}ms >>> session/cancel`);
c.notify("session/cancel", { sessionId });
const ra = await Promise.race([a, new Promise((res) => setTimeout(() => res(null), 60_000))]);
console.log(`${String(c.ms()).padStart(6)}ms turn A session/prompt ->`, ra === null ? "NO RESPONSE in 60 s" : JSON.stringify(ra.result ?? ra.error));
await new Promise((res) => setTimeout(res, 1000));
console.log(`${String(c.ms()).padStart(6)}ms sleep processes after cancel: ${sleeping()}`);
console.log(`${String(c.ms()).padStart(6)}ms >>> turn B`);
const rb = await Promise.race([c.request("session/prompt", { sessionId, prompt: text("say ok") }), new Promise((res) => setTimeout(() => res(null), 60_000))]);
console.log(`${String(c.ms()).padStart(6)}ms turn B session/prompt ->`, rb === null ? "NO RESPONSE in 60 s" : JSON.stringify(rb.result ?? rb.error));
await new Promise((res) => setTimeout(res, 1500));
await c.close();
console.log(`sleep processes after close: ${sleeping()}`);
