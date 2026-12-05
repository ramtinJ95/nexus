// Process 1 runs a long command and is SIGKILLed mid-turn. Process 2 loads the session, then asks what was last asked.
import { execFileSync } from "node:child_process";
import { client, init, text, update } from "./acp.mjs";
const [scratch, out1, out2] = process.argv.slice(2);
const width = Number(process.env.WIDTH ?? 260);
const sleeping = () => { try { return execFileSync("pgrep", ["-af", "^sleep 42$"], { encoding: "utf8" }).trim(); } catch { return "(none)"; } };
const show = (c, label) => c.on((msg) => {
  const u = update(msg);
  if (u !== null) {
    const { sessionUpdate, ...rest } = u;
    if (sessionUpdate === "available_commands_update" || sessionUpdate === "usage_update") return;
    const shown = sessionUpdate.startsWith("tool_call") ? { toolCallId: rest.toolCallId, name: rest.name, status: rest.status, rawOutput: rest.rawOutput } : rest;
    console.log(`${label} ${String(c.ms()).padStart(6)}ms update ${sessionUpdate} ${JSON.stringify(shown).slice(0, width)}`);
  } else if (msg.method !== undefined) {
    console.log(`${label} ${String(c.ms()).padStart(6)}ms AGENT ${msg.id === undefined ? "notification" : "request"} ${msg.method}`);
  }
});

const one = client(scratch, out1);
show(one, "P1");
await init(one);
const s = await one.request("session/new", { cwd: scratch, mcpServers: [] });
const sessionId = s.result.sessionId;
console.log("sessionId", sessionId);
const started = one.waitFor((msg) => msg.method === "session/request_permission", 60_000);
void one.request("session/prompt", { sessionId, prompt: text("run the shell command `sleep 42` and then say done") });
await started;
await new Promise((res) => setTimeout(res, 3000));
console.log(`P1 ${String(one.ms()).padStart(6)}ms sleep processes before kill: ${sleeping()}`);
one.child.kill("SIGKILL");
console.log("P1 exited:", JSON.stringify(await one.exited));
await new Promise((res) => setTimeout(res, 1500));
console.log(`P1 sleep processes after the agent was killed: ${sleeping()}`);

const two = client(scratch, out2);
show(two, "P2");
await init(two);
const l = await Promise.race([two.request("session/load", { sessionId, cwd: scratch, mcpServers: [] }), new Promise((res) => setTimeout(() => res(null), 30_000))]);
console.log(`P2 ${String(two.ms()).padStart(6)}ms session/load ->`, l === null ? "NO RESPONSE in 30 s" : JSON.stringify(l.error ?? Object.keys(l.result ?? {})));
await new Promise((res) => setTimeout(res, 1500));
if (l !== null && l.error === undefined) {
  console.log(`P2 ${String(two.ms()).padStart(6)}ms >>> prompt`);
  const r = await Promise.race([two.request("session/prompt", { sessionId, prompt: text("In eight words or fewer: what was the last thing I asked you to do before this message?") }), new Promise((res) => setTimeout(() => res(null), 90_000))]);
  console.log(`P2 ${String(two.ms()).padStart(6)}ms session/prompt ->`, r === null ? "NO RESPONSE in 90 s" : JSON.stringify(r.result ?? r.error));
}
await new Promise((res) => setTimeout(res, 1500));
await two.close();
console.log(`sleep processes at the end: ${sleeping()}`);
