// No turn: initialize and session/new, print capabilities, models and modes, then try to pick a model.
import { client, init } from "./acp.mjs";
const [scratch, out] = process.argv.slice(2);
const c = client(scratch, out);
const i = await init(c);
console.log("initialize ->", JSON.stringify(i.result ?? i.error));
const s = await c.request("session/new", { cwd: scratch, mcpServers: [] });
const r = s.result ?? {};
console.log("session/new keys ->", Object.keys(r));
console.log("sessionId ->", r.sessionId);
console.log("models.currentModelId ->", r.models?.currentModelId, "available ->", (r.models?.availableModels ?? []).map((m) => m.modelId).join(","));
console.log("modes ->", JSON.stringify(r.modes));
console.log("configOptions ->", JSON.stringify(r.configOptions)?.slice(0, 1500));
for (const [method, params] of [
  ["session/set_model", { sessionId: r.sessionId, modelId: r.models?.currentModelId }],
  ["session/set_config_option", { sessionId: r.sessionId, configId: "model", value: r.models?.currentModelId }],
]) {
  const a = await c.request(method, params);
  console.log(method, "->", JSON.stringify(a.result ?? a.error).slice(0, 600));
}
await c.close();
