// Turn A runs a 15 s command. Four seconds in, turn B is sent to the same session while A still runs.
import { client, init, text, update } from "./acp.mjs";
const [scratch, out] = process.argv.slice(2);
const width = Number(process.env.WIDTH ?? 300);
const c = client(scratch, out);
await init(c);
const s = await c.request("session/new", { cwd: scratch, mcpServers: [] });
const sessionId = s.result.sessionId;
console.log("sessionId", sessionId);
c.on((msg) => {
  const u = update(msg);
  if (u !== null) {
    const { sessionUpdate, ...rest } = u;
    if (sessionUpdate === "available_commands_update" || sessionUpdate === "agent_thought_chunk" || sessionUpdate === "usage_update") return;
    const shown = sessionUpdate.startsWith("tool_call") ? { toolCallId: rest.toolCallId, name: rest.name, status: rest.status, rawOutput: rest.rawOutput } : rest;
    console.log(`${String(c.ms()).padStart(6)}ms update ${sessionUpdate} ${JSON.stringify(shown).slice(0, width)}`);
  } else if (msg.method !== undefined) {
    console.log(`${String(c.ms()).padStart(6)}ms AGENT ${msg.id === undefined ? "notification" : "request"} ${msg.method}`);
  }
});
const stamp = (label) => (r) => { console.log(`${String(c.ms()).padStart(6)}ms ${label} session/prompt ->`, JSON.stringify(r.result ?? r.error)); return r; };
const started = c.waitFor((msg) => msg.method === "session/request_permission", 60_000);
const a = c.request("session/prompt", { sessionId, prompt: text("run the shell command `sleep 15; echo alpha` and then tell me what it printed") }).then(stamp("turn A"));
await started;
await new Promise((res) => setTimeout(res, 4000));
console.log(`${String(c.ms()).padStart(6)}ms >>> turn B sent while A runs`);
const b = c.request("session/prompt", { sessionId, prompt: text("say beta") }).then(stamp("turn B"));
const done = await Promise.race([Promise.all([a, b]), new Promise((res) => setTimeout(() => res(null), 90_000))]);
if (done === null) console.log(`${String(c.ms()).padStart(6)}ms not both answered within 90 s`);
await new Promise((res) => setTimeout(res, 3000));
await c.close();
