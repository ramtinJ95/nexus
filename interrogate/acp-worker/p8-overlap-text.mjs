// Turn A streams a long text reply. After its first chunk, turn B is sent to the same session.
import { client, init, text, update } from "./acp.mjs";
const [scratch, out] = process.argv.slice(2);
const c = client(scratch, out);
await init(c);
const s = await c.request("session/new", { cwd: scratch, mcpServers: [] });
const sessionId = s.result.sessionId;
console.log("sessionId", sessionId);
c.on((msg) => {
  const u = update(msg);
  if (u?.sessionUpdate === "agent_message_chunk") console.log(`${String(c.ms()).padStart(6)}ms update agent_message_chunk ${JSON.stringify(u.content.text).slice(0, 90)}`);
  else if (u !== null && u.sessionUpdate.startsWith("tool_call")) console.log(`${String(c.ms()).padStart(6)}ms update ${u.sessionUpdate} ${u.name} ${u.status}`);
});
const stamp = (label) => (r) => { console.log(`${String(c.ms()).padStart(6)}ms ${label} session/prompt ->`, JSON.stringify(r.result ?? r.error)); return r; };
const first = c.waitFor((msg) => update(msg)?.sessionUpdate === "agent_message_chunk", 60_000);
const a = c.request("session/prompt", { sessionId, prompt: text("Write the numbers from 1 to 300 as English words, one per line, and nothing else.") }).then(stamp("turn A"));
await first;
await new Promise((res) => setTimeout(res, 700));
console.log(`${String(c.ms()).padStart(6)}ms >>> turn B sent while A streams`);
const b = c.request("session/prompt", { sessionId, prompt: text("say beta") }).then(stamp("turn B"));
const done = await Promise.race([Promise.all([a, b]), new Promise((res) => setTimeout(() => res(null), 120_000))]);
if (done === null) console.log(`${String(c.ms()).padStart(6)}ms not both answered within 120 s`);
await new Promise((res) => setTimeout(res, 2000));
await c.close();
