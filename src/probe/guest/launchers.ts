/**
 * How the probe starts the agent of each session kind in its terminal, and how a pylon signs it in at boot: the
 * behaviour of protocol/harnesses.ts's definitions that cannot be data, keyed by the same IDs. A kind whose sessions
 * take a prompt has the hooks for its receipt here, and one with no session has no launcher.
 */
import { randomUUID } from "node:crypto";
import type { Guest } from "../../backends/backend.ts";
import { codexProvider, harnesses, harnessIds, isHarness, type HarnessDefinitions, type HarnessId, type HarnessSession, type SessionHarness } from "../../protocol/harnesses.ts";
import { defaultClaudeModel, defaultHarnessModel } from "../../protocol/models.ts";
import { antigravityTokenGrant, chatgptTokenGrant } from "../../protocol/secret-grants.ts";
import { shellQuote as q } from "../../shell.ts";
import { callTimeoutMs, onClaudeTranscript } from "../../guest-contract.ts";
import { checkoutDir, claudeManagedSettings, claudeProjects, home, piSessions, pylonInfoFile } from "../../../images/pylon/nexus-contract.ts";

/** The behaviour of a harness whose sessions start in a terminal. */
interface Slots {
  /** The launch arguments that resume a harness session ID, and whether the session already took a prompt, which a prompted launch must not repeat. */
  resume(guest: Guest, id: string): Promise<{ args: readonly string[]; hasHistory: boolean }>;
  fresh(): readonly string[];
  /**
   * Launch arguments for the agent's hooks, which label its terminal with its session and, given `receipt`, run that
   * command as it takes its first prompt.
   */
  hooks?(receipt?: string): readonly string[];
  /** Runs before a start. It is idempotent, so one run serves every start after it. */
  seed?(guest: Guest): Promise<void>;
  /** A shell command that runs as user on every boot of a pylon granted one of its kind's sign-in grants, after the dotfiles pull. */
  login?: string;
}

export type Launcher = HarnessSession & Slots;

type SessionOf<H extends SessionHarness> = (typeof harnesses)[H]["session"];
/** A kind with no session starts nothing. One has the prompt receipt's hooks exactly when its launches take a prompt. */
type SlotsOf<H extends SessionHarness> = SessionOf<H> extends null ? null : Slots
  & (SessionOf<H> extends { prompt: true } ? Required<Pick<Slots, "hooks">> : { hooks?: never });

/**
 * Sets pi's `openai` entry in ~/.pi/agent/auth.json, keeping every other provider's, to a ChatGPT sign-in whose access
 * token is the chatgpt login's placeholder, which the host swaps for the real token toward api.openai.com only. With no
 * refresh token and an expiry in 2100, pi never tries a refresh. It then trusts the checkout in ~/.pi/agent/trust.json,
 * so a pi that starts there asks nothing first.
 */
const piChatgptLogin = [
  "import json,os,sys",
  "d=os.path.join(os.environ['HOME'],'.pi','agent')",
  "f=os.path.join(d,'auth.json')",
  `a=os.environ.get(${JSON.stringify(chatgptTokenGrant.name)})`,
  "if not a:",
  ` print(${JSON.stringify(`pi: ${chatgptTokenGrant.name} is not set, so ~/.pi/agent/auth.json is left as it is`)})`,
  " sys.exit(1)",
  "def load(f):",
  " try:",
  "  with open(f,'r',encoding='utf-8') as fh: v=json.load(fh)",
  " except FileNotFoundError: return {}",
  " except Exception: v=None",
  " if not isinstance(v,dict):",
  "  print('pi: ~/.pi/agent/'+os.path.basename(f)+' is not a readable JSON object, so it is left as it is')",
  "  sys.exit(1)",
  " return v",
  "def put(f,v):",
  " os.makedirs(d,mode=0o700,exist_ok=True)",
  " os.chmod(d,0o700)",
  " tmp=f+'.nexus-tmp'",
  " fd=os.open(tmp,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600)",
  " with os.fdopen(fd,'w',encoding='utf-8') as fh: fh.write(json.dumps(v,indent=2)+'\\n')",
  " os.chmod(tmp,0o600)",
  " os.replace(tmp,f)",
  "auth=load(f)",
  "auth['openai']={'type':'oauth','access':a,'refresh':'','expires':4102444800000}",
  "put(f,auth)",
  `print("pi: signed in to ChatGPT as its openai provider")`,
  `c=os.path.realpath(${JSON.stringify(checkoutDir)})`,
  "if c==os.path.dirname(c) or c==os.path.realpath(os.environ['HOME']):",
  ` print("pi: refusing to trust root or HOME")`,
  " sys.exit(1)",
  "t=os.path.join(d,'trust.json')",
  "trust=load(t)",
  "if trust.get(c) is not True:",
  " trust[c]=True",
  " put(t,trust)",
  `print("pi: trusts the checkout")`,
].join("\n");

/**
 * Writes agy's token file with the Antigravity login's placeholder as its access token, which the host swaps for the real
 * token toward the grant's hosts only. With no refresh token and an expiry in 2100, agy never refreshes the file. It then
 * adds each folder its arguments name, the checkout first, to trustedWorkspaces in ~/.gemini/antigravity-cli/settings.json
 * as named, not resolved, since agy asks about a link by the link's own path. It keeps the file's other keys, so an agy
 * that starts in one of them asks nothing first.
 */
export const agyLoginScript = [
  "import json,os,sys",
  `a=os.environ.get(${JSON.stringify(antigravityTokenGrant.name)})`,
  "if not a:",
  ` print(${JSON.stringify(`agy: ${antigravityTokenGrant.name} is not set, so ~/.gemini/antigravity-cli/antigravity-oauth-token is left as it is`)})`,
  " sys.exit(1)",
  "d=os.path.join(os.environ['HOME'],'.gemini','antigravity-cli')",
  "def put(f,v):",
  " os.makedirs(d,mode=0o700,exist_ok=True)",
  " tmp=f+'.nexus-tmp'",
  " fd=os.open(tmp,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600)",
  " with os.fdopen(fd,'w',encoding='utf-8') as fh: json.dump(v,fh)",
  " os.chmod(tmp,0o600)",
  " os.replace(tmp,f)",
  "put(os.path.join(d,'antigravity-oauth-token'),{'token':{'access_token':a,'token_type':'Bearer','expiry':'2100-01-01T00:00:00Z'},'auth_method':'consumer'})",
  `print("agy: signed in to Google through ${antigravityTokenGrant.name}")`,
  "t=[os.path.abspath(c) for c in sys.argv[1:]]",
  "for c in map(os.path.realpath,t):",
  " if c==os.path.dirname(c) or c==os.path.realpath(os.environ['HOME']):",
  `  print("agy: refusing to trust root or HOME")`,
  "  sys.exit(1)",
  "f=os.path.join(d,'settings.json')",
  "try:",
  " with open(f,'r',encoding='utf-8') as fh: s=json.load(fh)",
  "except FileNotFoundError: s={}",
  "except Exception: s=None",
  "w=s.get('trustedWorkspaces',[]) if isinstance(s,dict) else None",
  "if not isinstance(w,list):",
  " print('agy: ~/.gemini/antigravity-cli/settings.json is not a JSON object with a list of trustedWorkspaces, so it is left as it is')",
  " sys.exit(1)",
  "v=w+[c for i,c in enumerate(t) if c not in w and c not in t[:i]]",
  "if v!=w:",
  " s['trustedWorkspaces']=v",
  " put(f,s)",
  `print("agy: trusts the checkout"+"".join(" and "+c for c in t[1:]))`,
].join("\n");
export const agyLogin = `python3 -S -c ${q(agyLoginScript)} ${q(checkoutDir)}`;

/** The model Codex runs on: one that Sign in with ChatGPT's token offers, which Codex's own default is not. */
export const codexModel = defaultHarnessModel.modelId;

const codexSessionLabel = harnesses.codex.session.sessionLabel;
const claudeSessionLabel = harnesses["claude-code"].session.sessionLabel;
/**
 * The session ID in the JSON a SessionStart hook reads on its stdin, as a shell substitution: jq where the image has it,
 * else Python without site.py, either far quicker to start than Node.
 */
const hookSessionId = `$(if command -v jq >/dev/null 2>&1; then jq -r .session_id; else python3 -S -c 'import json,sys;print(json.load(sys.stdin)["session_id"],end="")'; fi)`;

/**
 * Codex's SessionStart hook, which it runs as a session takes its first prompt: labels its terminal with the session,
 * which `codex resume` takes. Outside a Herdr Core terminal it does nothing.
 */
const labelCodexSession = `test -z "$HC_TERMINAL_ID" || herdr-core label "$HC_TERMINAL_ID" "${codexSessionLabel}=${hookSessionId}" >/dev/null 2>&1; exit 0`;

/**
 * Writes Nexus's part of ~/.codex/config.toml between marker lines, keeping the rest of the file, and drops the keys and
 * tables of the same names from the rest, which TOML would refuse twice. It reads the file as TOML does, so a line
 * inside a multi-line string or array is never taken for a key or a table, and a table is known by its name however it
 * is quoted or commented. Codex then reads a file that changed and holds the person's own TOML, and one it refuses is
 * put back as it was. Codex takes the chatgpt
 * login's placeholder as an API key, which the host swaps for the real token toward api.openai.com only, so it never
 * signs in and never refreshes. The checkout is trusted, so Codex asks nothing before its first prompt.
 */
const codexLogin = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const dir = path.join(process.env.HOME, ".codex");
const file = path.join(dir, "config.toml");
if (!process.env.${chatgptTokenGrant.name}) {
  console.log("codex: ${chatgptTokenGrant.name} is not set, so ~/.codex/config.toml is left as it is");
  process.exit(1);
}
let text = null;
try {
  text = fs.readFileSync(file, "utf8");
} catch (error) {
  if (error.code !== "ENOENT") {
    console.log("codex: ~/.codex/config.toml cannot be read, so it is left as it is");
    process.exit(1);
  }
}
const begin = "# >>> nexus", end = "# <<< nexus";
const ownKeys = new Set(["model", "model_provider", "check_for_update_on_startup"]);
const ownTables = new Set(["model_providers.${codexProvider}", ${JSON.stringify(`projects.${checkoutDir}`)}]);
function tableName(line) {
  const inner = line.replace(/#[^"']*$/, "").trim().replace(/^\[\[?/, "").replace(/\]\]?$/, "");
  const parts = [];
  let part = "", quote = null;
  for (const c of inner) {
    if (quote !== null) { if (c === quote) quote = null; else part += c; }
    else if (c === '"' || c === "'") quote = c;
    else if (c === ".") { parts.push(part.trim()); part = ""; }
    else part += c;
  }
  parts.push(part.trim());
  return parts.join(".");
}
let multiline = null, depth = 0;
function scan(line) {
  for (let i = 0; i < line.length;) {
    if (multiline !== null) {
      const close = line.indexOf(multiline, i);
      if (close < 0) return;
      i = close + 3;
      multiline = null;
      continue;
    }
    const c = line[i];
    if (c === "#") return;
    if (line.startsWith('"""', i) || line.startsWith("'''", i)) { multiline = line.slice(i, i + 3); i += 3; continue; }
    if (c === '"') { i++; while (i < line.length && line[i] !== '"') i += line[i] === "\\" ? 2 : 1; i++; continue; }
    if (c === "'") { const close = line.indexOf("'", i + 1); i = close < 0 ? line.length : close + 1; continue; }
    if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") depth--;
    i++;
  }
}
const kept = [];
let inBlock = false, skippingTable = false, droppingKey = false, rootTable = true;
for (const line of (text ?? "").split("\n")) {
  const top = multiline === null && depth === 0;
  if (top && line.startsWith(begin)) { inBlock = true; continue; }
  if (top && line.startsWith(end)) { inBlock = false; continue; }
  if (inBlock) continue;
  if (top) {
    droppingKey = false;
    if (/^\s*\[/.test(line)) {
      rootTable = false;
      skippingTable = ownTables.has(tableName(line));
    } else if (rootTable) {
      const key = /^\s*(?:"([^"]*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*=/.exec(line);
      droppingKey = key !== null && ownKeys.has(key[1] ?? key[2] ?? key[3]);
    }
  }
  scan(line);
  if (!skippingTable && !droppingKey) kept.push(line);
}
const rest = kept.join("\n").trim();
const head = [begin + ": written at every boot, so an edit inside is lost", 'model = "${codexModel}"', 'model_provider = "${codexProvider}"', "check_for_update_on_startup = false", end];
const tail = [begin, "[model_providers.${codexProvider}]", 'name = "ChatGPT via the Nexus edge"', 'base_url = "https://${chatgptTokenGrant.hosts[0]}/v1"',
  'env_key = "${chatgptTokenGrant.name}"', 'wire_api = "responses"', "requires_openai_auth = false", "",
  ${JSON.stringify(`[projects."${checkoutDir}"]`)}, 'trust_level = "trusted"', "",
  "[[hooks.SessionStart]]", "[[hooks.SessionStart.hooks]]", 'type = "command"', "command = '''" + ${JSON.stringify(labelCodexSession)} + "'''", end];
const put = (content) => {
  fs.writeFileSync(file + ".nexus-tmp", content, { mode: 0o600 });
  fs.renameSync(file + ".nexus-tmp", file);
};
const content = [...head, ...rest === "" ? [] : ["", rest], "", ...tail, ""].join("\n");
// A file already as this boot would write it was written and read by Codex at an earlier boot, and a file with nothing
// of the person's holds only Nexus's part, so neither starts Codex, which takes about 100 ms, to read it.
if (content !== text) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  put(content);
  if (rest !== "") {
    try {
      execFileSync("codex", ["features", "list"], { stdio: "ignore", timeout: 30000 });
    } catch (error) {
      if (error.code !== "ENOENT") {
        put(text);
        console.log("codex: Codex refuses ~/.codex/config.toml with Nexus's part in it, so the file is left as it was");
        process.exit(1);
      }
    }
  }
}
console.log("codex: its model provider sends ${chatgptTokenGrant.name}, so it runs on the ChatGPT login");
`;

/**
 * Claude's SessionStart hook: labels its terminal with the session it runs, as it starts and after a /clear or a
 * /resume, under the label shepherdr uses. Outside a Herdr Core terminal it does nothing.
 */
export const labelClaudeSession = `test -z "$HC_TERMINAL_ID" || herdr-core label "$HC_TERMINAL_ID" "${claudeSessionLabel}=${hookSessionId}" >/dev/null 2>&1; exit 0`;

const claudeHook = (command: string) => [{ hooks: [{ type: "command", command }] }];

const slots = {
  "claude-code": {
    resume: claudeResume,
    // Claude's SessionStart hook does not run while Claude waits at its login or trust screen, nor again once the
    // human is past it. So every Claude Code start names its ID, which recordSessions reads back from the terminal's
    // command line while it has no label.
    fresh: () => ["--session-id", randomUUID()],
    hooks: (receipt) => ["--settings", JSON.stringify({ hooks: { SessionStart: claudeHook(labelClaudeSession), ...receipt === undefined ? {} : { UserPromptSubmit: claudeHook(receipt) } } })],
    seed: seedClaude,
  },
  // pi 1.4.0 opens a missing --session path as a new session that it first writes there on its first
  // message, so unlike a Claude Code ID the path needs no check, and its history is not looked for. A fresh session
  // gets a path of its own, which its command line names until pi-shepherdr labels the terminal with it.
  pi: {
    resume: async (_guest, sessionFile) => ({ args: ["--session", sessionFile], hasHistory: true }),
    fresh: () => ["--session", `${piSessions}/nexus-${randomUUID()}.jsonl`],
    login: `python3 -S -c ${q(piChatgptLogin)}`,
  },
  // Codex names a session only as it takes its first prompt, through the SessionStart hook its login writes, so an
  // unprompted session comes back fresh.
  codex: {
    resume: async (_guest, id) => ({ args: ["resume", id], hasHistory: true }),
    fresh: () => [],
    login: `node -e ${q(codexLogin)}`,
  },
  antigravity: { resume: async () => ({ args: [], hasHistory: false }), fresh: () => [], login: agyLogin },
  shell: null,
} satisfies { [H in SessionHarness]: SlotsOf<H> };

function launcherOf(harness: SessionHarness): Launcher | null {
  const session = harnesses[harness].session, own = slots[harness];
  return session === null || own === null ? null : { ...session, ...own };
}

export const launchers = Object.fromEntries(harnessIds.map((h) => [h, launcherOf(h)])) as { readonly [H in SessionHarness]: SessionOf<H> extends null ? null : Launcher };
export const claudeCode: Launcher = launchers["claude-code"];

/**
 * The launcher of a definition control.json added, which is data only: it starts with no arguments of its own, and
 * resumes a session by naming its ID after the first of its `sessionFlags`, without which it starts afresh.
 */
function addedLauncher(session: HarnessSession): Launcher {
  const [flag] = session.sessionFlags ?? [];
  return { ...session, fresh: () => [], resume: async (_guest, id) => flag === undefined ? { args: [], hasHistory: false } : { args: [flag, id], hasHistory: true } };
}

/** The launcher of harness `id` among `known`: null for one with no session, and undefined for one `known` lacks. */
export function launcherIn(known: HarnessDefinitions, id: HarnessId): Launcher | null | undefined {
  if (isHarness(id)) return launchers[id];
  const session = known[id]?.session;
  return session == null ? session : addedLauncher(session);
}

/**
 * Claude Code writes no transcript until its first prompt, and `--resume` of an ID without one exits, so
 * a session that was opened but never prompted would not come back. `--session-id` starts it fresh under
 * the same ID instead.
 */
async function claudeResume(guest: Guest, id: string): Promise<{ args: readonly string[]; hasHistory: boolean }> {
  const argv = ["sh", "-c", onClaudeTranscript(":", 1), id, claudeProjects];
  const { exitCode, output } = guest.directExec !== undefined
    ? await guest.directExec(argv, { timeoutMs: callTimeoutMs })
    : await guest.exec(argv, { cwd: home, timeoutMs: callTimeoutMs });
  if (exitCode === 0) return { args: ["--resume", id], hasHistory: true };
  if (exitCode === 1) return { args: ["--session-id", id], hasHistory: false };
  throw new Error(`looking for Claude Code transcript ${id} failed with exit ${exitCode}: ${output}`);
}

async function seedClaude(guest: Guest): Promise<void> {
  const argv = ["node", "-e", seedClaudeState, checkoutDir, pylonInfoFile, claudeManagedSettings];
  const seeded = guest.directExec !== undefined
    ? await guest.directExec(argv, { timeoutMs: callTimeoutMs })
    : await guest.exec(argv, { cwd: home, timeoutMs: callTimeoutMs });
  if (seeded.exitCode !== 0) throw new Error(`seeding Claude state failed: ${seeded.output}`);
}

/**
 * Runs in the guest before Claude starts, preserving credentials and unrelated user state. Its arguments are the
 * checkout, pylon.json and Claude Code's managed settings. The seat in pylon.json sets Claude's model and effort. Without
 * one, a synced model stays unless the managed settings deny it, by deniedEntry's rule in src/protocol/models.ts, and a
 * synced effort stays, and each that is missing gets the default.
 *
 * It also answers Claude Code's one-time "Autocompact now defaults to 400k tokens" notice as Esc does, keeping the
 * window, so a worker never waits at it. Esc records the account UUID, or without one the local userID (a random
 * 64-hex ID Claude Code makes on first start and keeps once one exists), in three lists of ~/.claude.json, and Claude
 * Code draws no notice for an ID in lowerAutoWindowAskedOf. These keys are undocumented and were checked against
 * Claude Code 2.1.337; should a later one show the notice anyway, the session reads blocked and `nexus send` refuses
 * by naming the prompt.
 */
export const seedClaudeState = `
const fs = require('node:fs');
const path = require('node:path');
const home = process.env.HOME;
const cwd = fs.realpathSync(process.argv[1]);
if (cwd === path.parse(cwd).root || cwd === fs.realpathSync(home)) {
  throw new Error('refusing to grant Claude trust to root or HOME');
}
const seat = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')).claude;
// Claude Code takes no managed settings as a policy that denies nothing, as in an image without the file.
const denied = JSON.parse(snapshot(process.argv[3]).text ?? '{}').deniedModels ?? [];
const deniedModel = model => denied.some(entry =>
  new RegExp('^(?:claude-)?' + entry.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&') + '(?:$|[-[])', 'i').test(model.trim()));
function snapshot(file) {
  try { return { text: fs.readFileSync(file, 'utf8'), mode: fs.statSync(file).mode & 0o7777 }; }
  catch (err) { if (err.code !== 'ENOENT') throw err; return { text: null, mode: 0o600 }; }
}
function merge(file, update) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const before = snapshot(file);
    const state = before.text === null ? {} : JSON.parse(before.text);
    const original = JSON.stringify(state);
    update(state);
    if (JSON.stringify(state) === original) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.' + process.pid + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\\n', { mode: before.mode });
      fs.chmodSync(tmp, before.mode);
      const current = snapshot(file);
      if (current.text !== before.text || current.mode !== before.mode) continue;
      fs.renameSync(tmp, file);
      return;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }
  throw new Error('Claude state kept changing while seeding ' + file);
}
merge(path.join(home, '.claude.json'), state => {
  state.hasCompletedOnboarding = true;
  state.projects ??= {};
  state.projects[cwd] ??= {};
  state.projects[cwd].hasTrustDialogAccepted = true;
  const id = state.oauthAccount?.accountUuid ?? (state.userID ??= require('node:crypto').randomBytes(32).toString('hex'));
  for (const key of ['lowerAutoWindowAskedOf', 'lowerAutoWindowAnsweredBy', 'lowerAutoWindowToldTo']) {
    state[key] ??= [];
    if (!state[key].includes(id)) state[key].push(id);
  }
});
merge(path.join(home, '.claude/settings.json'), state => {
  state.theme ??= 'dark';
  if (seat !== undefined) {
    state.model = seat.model;
    state.effortLevel = seat.effort;
  } else {
    if (typeof state.model !== 'string' || deniedModel(state.model)) state.model = '${defaultClaudeModel}';
    state.effortLevel ??= 'high';
  }
  state.attribution = { ...state.attribution, commit: '', pr: '' };
  state.skipDangerousModePermissionPrompt = true;
});
`;
