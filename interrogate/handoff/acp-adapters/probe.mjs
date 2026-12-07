// S0's scenarios, one per run: node probe.mjs <adapter> <scenario>. run.sh wraps it with a timeout and a log of the console.
// Each run writes out/<adapter>-<scenario>.jsonl. Its "note" lines are what the README cites.
// Scenarios: init, nosignin, tool, cancel, overlap, kill, setmodel, handoff, bridge, bridgemodel.
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, relative } from "node:path";
import { alive, client, descendants, init, say, scrub, text, update } from "./acp.mjs";

const here = dirname(new URL(import.meta.url).pathname);
const root = process.env.S0_ROOT ?? "/tmp/s0";
const realHome = process.env.S0_REAL_HOME ?? "/home/user";
const bridge = join(here, "../../../images/pylon/nexus-acp-bridge.mjs");
const adapters = {
  "pi-acp": { agent: "pi", argv: [`${root}/pi-acp/node_modules/.bin/pi-acp`] },
  "geohar-pi-acp": { agent: "pi", argv: [`${root}/geohar-pi-acp/node_modules/.bin/pi-acp`] },
  "codex-acp": { agent: "codex", argv: [`${root}/codex-acp/node_modules/.bin/codex-acp`] },
  // P1's adapter of Nexus's own, from this checkout.
  "nexus-pi-acp": { agent: "pi", argv: [process.execPath, join(here, "../../../images/pylon/nexus-pi-acp.mjs")] },
};
const [name, scenario] = process.argv.slice(2);
const adapter = adapters[name];
// Each adapter sleeps for a slightly different time, so runs of two adapters at once never see each other's sleep.
const tag = { "pi-acp": ".1", "geohar-pi-acp": ".2", "codex-acp": ".3", "nexus-pi-acp": ".4" }[name];
if (adapter === undefined) throw new Error(`expected one of ${Object.keys(adapters).join(", ")}`);
const outDir = join(here, "out");
mkdirSync(outDir, { recursive: true });
// S0_RUN names a second run of one scenario, so that it keeps its own log and its own scratch folders.
const runLabel = process.env.S0_RUN;
const log = join(outDir, `${name}-${scenario}${runLabel ? `-${runLabel}` : ""}.jsonl`);
rmSync(log, { force: true });

// The pylon's own Codex provider, as Nexus writes it into ~/.codex/config.toml, without the rest of that file.
const codexConfig = `model = "gpt-6-astra"
model_provider = "nexus-chatgpt"
model_reasoning_effort = "low"
approval_policy = "never"
sandbox_mode = "danger-full-access"
check_for_update_on_startup = false

[model_providers.nexus-chatgpt]
name = "ChatGPT via the Nexus edge"
base_url = "https://api.openai.com/v1"
env_key = "NEXUS_CHATGPT_TOKEN"
wire_api = "responses"
requires_openai_auth = false
`;

/** A scratch home holding only the sign-in. Pi's is a link to the pylon's auth.json; Codex's is the provider above. */
function freshHome(label) {
  const home = join(root, "homes", `${name}-${label}${runLabel ? `-${runLabel}` : ""}`);
  rmSync(home, { recursive: true, force: true });
  if (adapter.agent === "pi") {
    mkdirSync(join(home, ".pi/agent"), { recursive: true });
    symlinkSync(join(realHome, ".pi/agent/auth.json"), join(home, ".pi/agent/auth.json"));
  } else {
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex/config.toml"), codexConfig);
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|GH_TOKEN|AI_AGENT|PI_SESSION|PI_CODING|CODEX_THREAD|CODEX_SESSION)/.test(k)));
  Object.assign(env, { HOME: home }, adapter.agent === "codex" ? { CODEX_HOME: join(home, ".codex") } : {});
  return { home, env, store: join(home, adapter.agent === "pi" ? ".pi" : ".codex") };
}

function freshDir(label) {
  const dir = join(root, "work", `${name}-${label}${runLabel ? `-${runLabel}` : ""}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

function filesUnder(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() || e.isSymbolicLink()).map((e) => join(e.parentPath, e.name));
}

/** A list of paths, or past 20 of them a count per folder two levels deep, since Codex clones plugins and skills into its home. */
function summary(paths) {
  if (paths.length <= 20) return paths;
  const byFolder = {};
  for (const p of paths) { const k = p.split("/").slice(0, 2).join("/"); byFolder[k] = (byFolder[k] ?? 0) + 1; }
  return { files: paths.length, byFolder };
}

const sessionFiles = (store) => filesUnder(join(store, adapter.agent === "pi" ? "agent/sessions" : "sessions")).filter((f) => f.endsWith(".jsonl"));
const lines = (file) => readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));

function sleeping(pattern) {
  try { return execFileSync("pgrep", ["-af", pattern], { encoding: "utf8" }).trim().split("\n").filter((l) => !l.includes("pgrep")).map((l) => l.slice(0, 160)).join(" | ") || "(none)"; } catch { return "(none)"; }
}
async function until(test, ms, every = 250) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (test()) return true; await new Promise((r) => setTimeout(r, every)); }
  return false;
}
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

/** Prints each update as it comes, without the noisy kinds. */
function watch(c, label = "") {
  c.on((msg) => {
    const u = update(msg);
    if (u !== null) {
      const { sessionUpdate, ...rest } = u;
      if (["available_commands_update", "agent_thought_chunk", "usage_update"].includes(sessionUpdate)) return;
      const shown = sessionUpdate.startsWith("tool_call") ? { toolCallId: rest.toolCallId, title: rest.title, kind: rest.kind, status: rest.status } : rest;
      say(`${label}${String(c.ms()).padStart(7)}ms update ${sessionUpdate} ${JSON.stringify(shown).slice(0, 300)}`);
    } else if (msg.method !== undefined) {
      say(`${label}${String(c.ms()).padStart(7)}ms AGENT ${msg.id === undefined ? "notification" : "request"} ${msg.method}`);
    }
  });
}

function outputOf(u) {
  return (Array.isArray(u.content) ? u.content : []).flatMap((c) => (c?.type === "content" && c.content?.type === "text" ? [c.content.text] : c?.type === "diff" ? [`edited ${c.path}`] : [])).join("\n");
}

/** Sends one prompt and gathers what arrives for the session until it answers. */
function turn(c, sessionId, prompt, ms = 240_000) {
  const sentMs = c.ms();
  let firstChunkMs = null;
  let reply = "";
  const tools = new Map();
  const kinds = {};
  const off = c.on((msg) => {
    const u = update(msg);
    if (u === null || msg.params.sessionId !== sessionId) return;
    kinds[u.sessionUpdate] = (kinds[u.sessionUpdate] ?? 0) + 1;
    if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") {
      firstChunkMs ??= c.ms() - sentMs;
      reply += u.content.text;
    }
    if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
      const t = tools.get(u.toolCallId) ?? { toolCallId: u.toolCallId, statuses: [] };
      t.statuses.push(`${u.sessionUpdate === "tool_call" ? "new:" : ""}${u.status ?? "-"}`);
      t.title ??= u.title;
      t.kind ??= u.kind;
      if (u.rawInput !== undefined) t.rawInput = u.rawInput;
      if (u.status === "completed" || u.status === "failed") { t.output = outputOf(u).slice(0, 400); t.endMs = c.ms(); }
      tools.set(u.toolCallId, t);
    }
  });
  return c.request("session/prompt", { sessionId, prompt: text(prompt) }, ms).then((answer) => {
    off();
    const r = { prompt, sentMs, answeredMs: c.ms(), firstChunkMs, answer: answer.timeout ? `NO ANSWER in ${ms} ms` : answer.result ?? { error: answer.error }, reply, updates: kinds, tools: [...tools.values()] };
    c.note("turn", r);
    say(`${String(c.ms()).padStart(7)}ms turn answered`, { answer: r.answer, firstChunkMs, reply: reply.slice(0, 300), tools: r.tools.map((t) => [t.title, t.statuses.join(">")]) });
    return r;
  });
}

const start = (home, cwd, label = "") => {
  const c = client(adapter.argv, { cwd, env: home.env, log });
  watch(c, label);
  return c;
};

async function open(c, cwd) {
  const t = c.ms();
  const i = await init(c);
  const initMs = c.ms() - t;
  const t2 = c.ms();
  const s = await c.request("session/new", { cwd, mcpServers: [] });
  const r = s.result ?? {};
  c.note("opened", { initializeMs: initMs, sessionNewMs: c.ms() - t2, error: s.error ?? s.timeout, sessionId: r.sessionId, currentModelId: r.models?.currentModelId, models: (r.models?.availableModels ?? []).length });
  return { i, s, sessionId: r.sessionId, models: r.models };
}

/** Kills what an adapter left behind, and says what that was. */
function reap(c, label, before) {
  const left = before.filter((p) => alive(p.pid));
  c.note("left-behind", { label, processes: left.map((p) => p.args.slice(0, 200)) });
  say(`${label}: processes left behind:`, left.map((p) => p.args.slice(0, 120)));
  for (const p of left) { try { process.kill(p.pid, "SIGKILL"); } catch {} }
}

async function closeAndReap(c, label) {
  const below = descendants(c.child.pid);
  const r = await c.close();
  await pause(1500);
  c.note("closed", { label, exit: r });
  reap(c, label, below);
}

/** The bridges a scenario started, which the run stops however it ends. */
const rigs = [];
const stopAll = () => Promise.all(rigs.map((r) => r.stop()));

/** The real bridge over this adapter, in a scratch home, with its turn events sent to a recorder. */
async function bridgeRig(label) {
  const h = freshHome(label);
  const cwd = freshDir(label);
  const workers = join(h.home, "workers");
  const session = `s0-${name}`;
  const note = (what, data = {}) => { writeFileSync(log, scrub(JSON.stringify({ ms: Date.now() - t0, dir: "note", msg: { what, ...data } })) + "\n", { flag: "a" }); say(what, data); };
  const t0 = Date.now();
  // The bridge's turn events go to this recorder, not to the control plane.
  const server = createServer((req, res) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => { try { const e = JSON.parse(b); note("outbox event", { kind: e.kind, session: e.session }); } catch {} res.end("{}"); }); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const env = { ...h.env, NEXUS_API: `http://127.0.0.1:${server.address().port}` };
  const entries = () => (existsSync(join(workers, `${session}.jsonl`)) ? lines(join(workers, `${session}.jsonl`)) : []);
  const turns = () => entries().filter((e) => e.kind === "turn").length;
  const run = (args) => new Promise((resolve) => {
    const p = spawn(process.execPath, [bridge, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("exit", (code) => resolve({ code, out: out.trim() }));
  });
  const send = async (msg, extra = []) => {
    const f = join(h.home, `send-${Date.now()}.txt`);
    writeFileSync(f, msg);
    const r = await run(["send", session, f, "--workers", workers, ...extra, "--", ...adapter.argv]);
    note("send", { text: msg, ...r });
    return r;
  };
  const serving = () => execFileSync("ps", ["-e", "-o", "pid=,args="], { encoding: "utf8" }).trim().split("\n").map((l) => l.trim().match(/^(\d+)\s+(.*)$/)).filter((m) => m[2].includes(`serve ${session} `) && m[2].includes(workers)).map((m) => ({ pid: Number(m[1]), args: m[2] }));
  const stop = async () => { for (const s of serving()) { const d = descendants(s.pid); try { process.kill(s.pid, "SIGKILL"); } catch {} for (const p of d) { try { process.kill(p.pid, "SIGKILL"); } catch {} } } await pause(3000); server.close(); };
  const waitTurns = async (n, ms = 240_000) => { const ok = await until(() => turns() >= n, ms, 500); if (!ok) note("hang", { what: `fewer than ${n} turn entries after ${ms} ms` }); };
  const rig = { h, workers, session, note, run, send, entries, turns, serving, stop, waitTurns };
  rigs.push(rig);
  return rig;
}

const scenarios = {
  async init() {
    const home = freshHome("init");
    const cwd = freshDir("init");
    for (let n = 1; n <= 3; n++) {
      const c = client(adapter.argv, { cwd, env: home.env, log });
      const t = c.ms();
      const i = await init(c);
      c.note("initialize", { run: n, ms: c.ms() - t });
      say(`run ${n}: initialize answered in ${c.ms() - t} ms`);
      if (n < 3) { await closeAndReap(c, `init ${n}`); continue; }
      say("initialize ->", { protocolVersion: i.result?.protocolVersion, agentInfo: i.result?.agentInfo, agentCapabilities: i.result?.agentCapabilities, authMethods: (i.result?.authMethods ?? []).map((m) => m.id) });
      const t2 = c.ms();
      const s = await c.request("session/new", { cwd, mcpServers: [] });
      const r = s.result ?? {};
      c.note("session/new", { ms: c.ms() - t2, error: s.error ?? s.timeout, keys: Object.keys(r), currentModelId: r.models?.currentModelId, availableModels: (r.models?.availableModels ?? []).map((m) => m.modelId), modes: r.modes, configOptions: (r.configOptions ?? []).map((o) => ({ id: o.id, currentValue: o.currentValue })) });
      say(`session/new answered in ${c.ms() - t2} ms`, { error: s.error, keys: Object.keys(r), currentModelId: r.models?.currentModelId, availableModels: (r.models?.availableModels ?? []).map((m) => m.modelId), modes: r.modes?.availableModes?.map((m) => m.id), configOptions: (r.configOptions ?? []).map((o) => o.id) });
      if (r.sessionId !== undefined) {
        const m = await c.request("session/set_model", { sessionId: r.sessionId, modelId: r.models?.currentModelId });
        c.note("set_model to the current model", { answer: m.result ?? m.error ?? m });
        const l = await c.request("session/list", {});
        c.note("session/list", { answer: l.result ?? l.error ?? l });
        say("session/list ->", l.result ?? l.error);
      }
      await closeAndReap(c, "init 3");
    }
  },

  // The bridge fails a start whose session/new answers without models, which is how agy answers with a refused sign-in.
  async nosignin() {
    const home = freshHome("nosignin");
    rmSync(join(home.store, adapter.agent === "pi" ? "agent/auth.json" : "config.toml"), { force: true });
    const cwd = freshDir("nosignin");
    const c = start(home, cwd);
    const t = c.ms();
    const i = await init(c);
    c.note("initialize", { ms: c.ms() - t, authMethods: (i.result?.authMethods ?? []).map((m) => m.id) });
    const s = await c.request("session/new", { cwd, mcpServers: [] }, 60_000);
    const r = s.result ?? {};
    c.note("session/new without a sign-in", { error: s.error ?? s.timeout, keys: Object.keys(r), hasModels: Array.isArray(r.models?.availableModels), models: (r.models?.availableModels ?? []).length, currentModelId: r.models?.currentModelId });
    if (r.sessionId !== undefined) await turn(c, r.sessionId, "Reply with the single word ok.", 90_000);
    await closeAndReap(c, "nosignin");
  },

  async tool() {
    const home = freshHome("tool");
    const cwd = freshDir("tool");
    const c = start(home, cwd);
    const { sessionId } = await open(c, cwd);
    for (let n = 1; n <= 3; n++) await turn(c, sessionId, "Reply with the single word ready.");
    const r = await turn(c, sessionId, `Create a file named s0-note.txt in the current folder that holds the line s0-${name}, then run the shell command \`wc -c s0-note.txt\` and tell me the number it printed.`);
    const file = join(cwd, "s0-note.txt");
    c.note("tool turn checked", { stopReason: r.answer?.stopReason, usage: r.answer?.usage ?? null, fileExists: existsSync(file), fileText: existsSync(file) ? readFileSync(file, "utf8") : null, terminalStatuses: r.tools.map((t) => t.statuses.at(-1)) });
    await closeAndReap(c, "tool");
  },

  async cancel() {
    const home = freshHome("cancel");
    const cwd = freshDir("cancel");
    const c = start(home, cwd);
    const { sessionId } = await open(c, cwd);
    const a = turn(c, sessionId, `Run the shell command \`sleep 41${tag}\` and then say done.`);
    const ran = await until(() => sleeping(`sleep 41${tag}`) !== "(none)", 120_000);
    if (!ran) c.note("hang", { what: `no sleep 41${tag} process within 120 s` });
    await pause(3000);
    c.note("before cancel", { sleep: sleeping(`sleep 41${tag}`) });
    const cancelMs = c.ms();
    say(`${cancelMs}ms >>> session/cancel`);
    c.notify("session/cancel", { sessionId });
    const ra = await a;
    c.note("cancel answered", { msAfterCancel: ra.answeredMs - cancelMs, answer: ra.answer, toolStatuses: ra.tools.map((t) => t.statuses.join(">")) });
    await pause(1500);
    c.note("after cancel", { sleep: sleeping(`sleep 41${tag}`) });
    const gone = await until(() => sleeping(`sleep 41${tag}`) === "(none)", 60_000, 500);
    c.note("command gone", { gone, msAfterCancel: c.ms() - cancelMs });
    await turn(c, sessionId, "Say ok.");
    await closeAndReap(c, "cancel");
    c.note("after close", { sleep: sleeping(`sleep 41${tag}`) });
  },

  async overlap() {
    const home = freshHome("overlap");
    const cwd = freshDir("overlap");
    const c = start(home, cwd);
    const { sessionId } = await open(c, cwd);
    const a = turn(c, sessionId, `Run the shell command \`sleep 15${tag}; echo alpha\` and then tell me what it printed.`);
    const ran = await until(() => sleeping(`sleep 15${tag}`) !== "(none)", 120_000);
    if (!ran) c.note("hang", { what: `no sleep 15${tag} process within 120 s` });
    await pause(4000);
    const bMs = c.ms();
    c.note("turn B sent while A runs", { ms: bMs, sleep: sleeping(`sleep 15${tag}`) });
    const b = turn(c, sessionId, "Say beta.");
    const [ra, rb] = await Promise.all([a, b]);
    c.note("overlap outcome", { aAnsweredMsAfterB: ra.answeredMs - bMs, aAnswer: ra.answer, aReply: ra.reply, aToolEndMs: ra.tools.map((t) => t.endMs), bAnsweredMsAfterB: rb.answeredMs - bMs, bAnswer: rb.answer, bReply: rb.reply });
    await closeAndReap(c, "overlap");
  },

  async kill() {
    const home = freshHome("kill");
    const cwd = freshDir("kill");
    const one = start(home, cwd, "P1 ");
    const { sessionId } = await open(one, cwd);
    await turn(one, sessionId, "Remember the codeword KILN-7731. Reply only OK.");
    void turn(one, sessionId, `Run the shell command \`sleep 42${tag}\` and then say done.`);
    const ran = await until(() => sleeping(`sleep 42${tag}`) !== "(none)", 120_000);
    if (!ran) one.note("hang", { what: `no sleep 42${tag} process within 120 s` });
    await pause(3000);
    const below = descendants(one.child.pid);
    one.note("before kill", { processes: below.map((p) => p.args.slice(0, 200)) });
    one.child.kill("SIGKILL");
    one.note("killed", { exit: await one.exited });
    await pause(2000);
    reap(one, "after SIGKILL of the adapter", below);

    const two = start(home, cwd, "P2 ");
    const t = two.ms();
    await init(two);
    two.note("initialize", { ms: two.ms() - t });
    const replay = {};
    const offReplay = two.on((msg) => { const u = update(msg); if (u !== null) replay[u.sessionUpdate] = (replay[u.sessionUpdate] ?? 0) + 1; });
    const t2 = two.ms();
    const l = await two.request("session/load", { sessionId, cwd, mcpServers: [] }, 60_000);
    offReplay();
    two.note("session/load", { ms: two.ms() - t2, answerKeys: Object.keys(l.result ?? {}), hasModels: Array.isArray(l.result?.models?.availableModels), currentModelId: l.result?.models?.currentModelId, error: l.error ?? l.timeout, updatesBeforeAnswer: replay });
    if (l.result !== undefined) await turn(two, sessionId, "What codeword did I ask you to remember, and what was the last command you were asked to run? One line.");
    await closeAndReap(two, "P2");
  },

  async setmodel() {
    const home = freshHome("setmodel");
    const cwd = freshDir("setmodel");
    const c = start(home, cwd);
    const { sessionId, models } = await open(c, cwd);
    const ids = (models?.availableModels ?? []).map((m) => m.modelId);
    const current = models?.currentModelId;
    const wanted = process.env.S0_MODEL ?? ids.find((id) => id !== current && /mini/.test(id)) ?? ids.find((id) => id !== current);
    c.note("choice", { current, wanted, of: ids.length });
    const m = await c.request("session/set_model", { sessionId, modelId: wanted });
    c.note("session/set_model", { answer: m.result ?? m.error ?? m });
    if (m.result === undefined) {
      // The bridge calls session/set_model only. This says whether the adapter takes the model another way.
      const o = await c.request("session/set_config_option", { sessionId, configId: "model", value: wanted });
      c.note("session/set_config_option", { answer: o.result === undefined ? o.error ?? o : { currentValues: (o.result.configOptions ?? []).map((x) => [x.id, x.currentValue]) } });
    }
    await turn(c, sessionId, "Reply with the single word ok.");
    const files = sessionFiles(home.store);
    const seen = files.flatMap((f) => lines(f)).flatMap((l) => {
      if (l.type === "model_change") return [`model_change ${l.provider}/${l.modelId}`];
      if (l.type === "message" && l.message?.role === "assistant") return [`assistant ${l.message.provider}/${l.message.model} stopReason=${l.message.stopReason}${l.message.errorMessage ? ` errorMessage=${l.message.errorMessage}` : ""}`];
      if (l.type === "turn_context") return [`turn_context ${l.payload?.model}`];
      return [];
    });
    c.note("the agent's own file says", { files: files.length, seen });
    await closeAndReap(c, "setmodel");
    const two = start(home, cwd, "P2 ");
    await init(two);
    const l = await two.request("session/load", { sessionId, cwd, mcpServers: [] }, 60_000);
    two.note("model after session/load in a new process", { currentModelId: l.result?.models?.currentModelId, error: l.error ?? l.timeout });
    await closeAndReap(two, "setmodel P2");
  },

  async handoff() {
    const fact = `QUINCE-${4000 + Math.floor(Math.random() * 5000)}`;
    const laptop = join(freshDir("laptop"), "proj");
    mkdirSync(laptop);
    const checkout = join(freshDir("pylon"), "checkout");
    const a = freshHome("A");
    const prompt = `Remember the codeword ${fact}. Reply only OK.`;
    const say1 = (what, data) => { writeFileSync(log, scrub(JSON.stringify({ ms: 0, dir: "note", msg: { what, ...data } })) + "\n", { flag: "a" }); say(what, data); };
    // Plant the fact with the agent's own CLI, as a person's laptop session would.
    const planted = adapter.agent === "pi"
      ? execFileSync("pi", ["-p", prompt], { cwd: laptop, env: a.env, input: "", encoding: "utf8", timeout: 180_000 })
      : execFileSync("codex", ["exec", "--skip-git-repo-check", "--json", prompt], { cwd: laptop, env: a.env, input: "", encoding: "utf8", timeout: 180_000 })
        .split("\n").filter((l) => /thread\.started|agent_message|turn\.completed|"error"/.test(l) && !/deprecated|unrecognized/.test(l)).join("\n");
    const files = sessionFiles(a.store);
    if (files.length !== 1) throw new Error(`expected one session file in home A, found ${files.length}`);
    const [file] = files;
    const rel = relative(a.store, file);
    const content = lines(file);
    const head = content[0];
    const facts = adapter.agent === "pi"
      ? { sessionId: head.id, cwd: head.cwd, providers: content.filter((l) => l.type === "model_change").map((l) => `${l.provider}/${l.modelId}`) }
      : { sessionId: head.payload.id, cwd: head.payload.cwd, sessionMetaProvider: head.payload.model_provider, threadSettingsProvider: content.find((l) => l.payload?.type === "thread_settings_applied")?.payload?.thread_settings?.model_provider_id, cliVersion: head.payload.cli_version, originator: head.payload.originator };
    say1("planted", { fact, cli: planted.trim().slice(0, 600), file: rel, homeAFiles: summary(filesUnder(a.store).map((f) => relative(a.store, f))), ...facts });
    const { sessionId } = facts;
    const fileIdMatches = rel.includes(sessionId);
    say1("file name holds the ID", { fileIdMatches });

    // The laptop's folder does not exist in the pylon. The checkout sits elsewhere.
    renameSync(laptop, checkout);
    const copyTo = (label, edit = (s) => s) => {
      const h = freshHome(label);
      mkdirSync(dirname(join(h.store, rel)), { recursive: true });
      writeFileSync(join(h.store, rel), edit(readFileSync(file, "utf8")));
      return h;
    };
    const recall = `What codeword did I ask you to remember? Then run the shell command pwd and tell me what it printed. Two lines.`;

    async function resume(h, label, { spawnCwd, loadCwd }) {
      const before = filesUnder(h.home).map((f) => relative(h.home, f));
      const c = start(h, spawnCwd, `${label} `);
      const t = c.ms();
      await init(c);
      c.note("initialize", { label, ms: c.ms() - t });
      const l0 = await c.request("session/list", {}, 60_000);
      c.note("session/list before load", { label, answer: l0.result ?? l0.error ?? l0 });
      const l1 = await c.request("session/list", { cwd: loadCwd }, 60_000);
      c.note("session/list with the recorded cwd", { label, answer: l1.result ?? l1.error ?? l1 });
      const replay = {};
      const off = c.on((msg) => { const u = update(msg); if (u !== null) replay[u.sessionUpdate] = (replay[u.sessionUpdate] ?? 0) + 1; });
      const t2 = c.ms();
      const l = await c.request("session/load", { sessionId, cwd: loadCwd, mcpServers: [] }, 90_000);
      off();
      c.note("session/load", { label, sessionId, cwd: loadCwd, ms: c.ms() - t2, answerKeys: Object.keys(l.result ?? {}), hasModels: Array.isArray(l.result?.models?.availableModels), currentModelId: l.result?.models?.currentModelId, error: l.error ?? l.timeout, updatesBeforeAnswer: replay });
      let r = null;
      if (l.result !== undefined) {
        r = await turn(c, sessionId, recall);
        c.note("recalled", { label, fact, recalled: r.reply.includes(fact), reply: r.reply });
        const l2 = await c.request("session/list", {}, 60_000);
        c.note("session/list after the turn", { label, answer: l2.result ?? l2.error ?? l2 });
      }
      await closeAndReap(c, label);
      const after = filesUnder(h.home).map((f) => relative(h.home, f));
      const copied = join(h.store, rel);
      c.note("home after", { label, added: summary(after.filter((f) => !before.includes(f))), copyLines: existsSync(copied) ? lines(copied).length : null, copyLinesBefore: content.length });
      return r;
    }

    // For Codex: `codex exec` records source "exec", and the adapter's session/list asks Codex for cli, vscode, appServer and
    // unknown only. An interactive laptop session records "cli", so this copy says "cli" and changes nothing else.
    const asInteractive = (s) => s.split("\n").map((l) => {
      if (l.trim() === "") return l;
      const o = JSON.parse(l);
      if (o.type === "session_meta") o.payload.source = "cli";
      return JSON.stringify(o);
    }).join("\n");
    // 1. No link at the recorded folder.
    await resume(copyTo("B0"), "nolink", { spawnCwd: checkout, loadCwd: facts.cwd });
    if (adapter.agent === "codex") await resume(copyTo("D0", asInteractive), "source-cli-nolink", { spawnCwd: checkout, loadCwd: facts.cwd });
    // 2. A link at the recorded folder, to the checkout.
    symlinkSync(checkout, facts.cwd);
    await resume(copyTo("B"), "link", { spawnCwd: facts.cwd, loadCwd: facts.cwd });
    if (adapter.agent === "codex") {
      // 3. A laptop's file names the provider `openai` in both fields.
      const asLaptop = (s) => s.split("\n").map((l) => {
        if (l.trim() === "") return l;
        const o = JSON.parse(l);
        if (o.type === "session_meta") o.payload.model_provider = "openai";
        if (o.payload?.type === "thread_settings_applied" && o.payload.thread_settings) o.payload.thread_settings.model_provider_id = "openai";
        return JSON.stringify(o);
      }).join("\n");
      await resume(copyTo("C", asLaptop), "provider-openai", { spawnCwd: facts.cwd, loadCwd: facts.cwd });
      // 4. The copy that says "cli", with the link.
      await resume(copyTo("D", asInteractive), "source-cli", { spawnCwd: facts.cwd, loadCwd: facts.cwd });
    }
  },

  async bridge() {
    const { workers, session, note, run, send, entries, serving, stop, waitTurns } = await bridgeRig("bridge");
    const model = process.env.S0_BRIDGE_MODEL;
    await send("Reply with the single word ready.", model === undefined ? [] : ["--model", model]);
    await waitTurns(1);
    await send(`Run the shell command \`sleep 12${tag}; echo alpha\` and then tell me what it printed.`);
    await until(() => sleeping(`sleep 12${tag}`) !== "(none)", 120_000);
    await send("Say beta.");
    await waitTurns(3);
    await send(`Run the shell command \`sleep 43${tag}\` and then say done.`);
    await until(() => sleeping(`sleep 43${tag}`) !== "(none)", 120_000);
    await pause(2000);
    note("cancel", await run(["cancel", session, "--workers", workers]));
    await waitTurns(4, 60_000);
    await pause(1500);
    note("after cancel", { sleep: sleeping(`sleep 43${tag}`) });
    const [serve] = serving();
    const below = serve === undefined ? [] : descendants(serve.pid);
    note("before kill", { serve: serve?.args.slice(0, 200), processes: below.map((p) => p.args.slice(0, 200)) });
    if (serve !== undefined) process.kill(serve.pid, "SIGKILL");
    await pause(2000);
    const left = below.filter((p) => alive(p.pid));
    note("left behind after SIGKILL of the bridge", { processes: left.map((p) => p.args.slice(0, 200)) });
    for (const p of left) { try { process.kill(p.pid, "SIGKILL"); } catch {} }
    await send("What single word did you reply with in the first turn of this conversation? One word.");
    await waitTurns(5);
    note("worker log", { entries: entries().map((e) => ({ ...e, ...(typeof e.text === "string" ? { text: e.text.slice(0, 300) } : {}), ...(typeof e.output === "string" ? { output: e.output.slice(0, 300) } : {}) })) });
    note("bridge state", { state: JSON.parse(readFileSync(join(workers, `${session}.json`), "utf8")) });
    note("bridge stderr", { text: existsSync(join(workers, `${session}.bridge.log`)) ? readFileSync(join(workers, `${session}.bridge.log`), "utf8").slice(0, 3000) : "" });
  },

  // The bridge with --model on a first start, which is how a worker that names a model starts.
  async bridgemodel() {
    const { workers, session, note, send, entries, stop } = await bridgeRig("bridgemodel");
    const model = process.env.S0_BRIDGE_MODEL ?? (adapter.agent === "pi" ? "openai/gpt-4.1-mini" : "gpt-6.2-sol[low]");
    await send("Reply with the single word ready.", ["--model", model]);
    await until(() => entries().some((e) => e.kind === "turn"), 120_000, 500);
    note("worker log", { entries: entries().map((e) => ({ ...e, ...(typeof e.text === "string" ? { text: e.text.slice(0, 300) } : {}) })) });
    note("bridge stderr", { text: existsSync(join(workers, `${session}.bridge.log`)) ? readFileSync(join(workers, `${session}.bridge.log`), "utf8").slice(0, 3000) : "" });
  },
};

try {
  await scenarios[scenario]();
} finally {
  await stopAll();
}
process.exit(0);
