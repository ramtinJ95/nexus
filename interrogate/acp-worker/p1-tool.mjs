// One turn. Prints each update's kind and shape, each request the agent makes, and the prompt's result.
// usage: node p1-tool.mjs <scratch> <out.jsonl> [prompt | @promptfile] ; LINGER=ms keeps listening after the result.
import { readFileSync } from "node:fs";
import { client, init, text, update } from "./acp.mjs";
const [scratch, out, given = "create a file named a.txt that holds hi, then run cat a.txt"] = process.argv.slice(2);
const prompt = given.startsWith("@") ? readFileSync(given.slice(1), "utf8").trimEnd() : given;
const width = Number(process.env.WIDTH ?? 700);
const c = client(scratch, out);
await init(c);
const s = await c.request("session/new", { cwd: scratch, mcpServers: [] });
const sessionId = s.result.sessionId;
console.log("sessionId", sessionId);
c.on((msg) => {
  const u = update(msg);
  if (u !== null) {
    const { sessionUpdate, ...rest } = u;
    if (sessionUpdate === "available_commands_update") return;
    console.log(`${String(c.ms()).padStart(6)}ms update ${sessionUpdate} ${JSON.stringify(rest).slice(0, width)}`);
  } else if (msg.method !== undefined) {
    console.log(`${String(c.ms()).padStart(6)}ms AGENT ${msg.id === undefined ? "notification" : "request"} ${msg.method} ${JSON.stringify(msg.params).slice(0, width)}`);
  }
});
const r = await c.request("session/prompt", { sessionId, prompt: text(prompt) });
console.log(`${String(c.ms()).padStart(6)}ms session/prompt ->`, JSON.stringify(r.result ?? r.error));
await new Promise((res) => setTimeout(res, Number(process.env.LINGER ?? 1500)));
console.log(`${String(c.ms()).padStart(6)}ms closing`);
await c.close();
