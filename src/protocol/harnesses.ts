/**
 * The built-in harness definitions: everything Nexus knows about each agent program a pylon runs, as data. The probe
 * starts each from its launcher (probe/guest/launchers.ts), which holds the behaviour that cannot be data, such as a
 * seed or a sign-in script, keyed by the same IDs. It loads no zod, so the CLI can name the harnesses.
 */
import { antigravityTokenGrant, chatgptAuthClaim as authClaim, chatgptCodexTokenGrant, chatgptTokenGrant, claudeGrants, codexLoginName, type SecretGrant, type SignInFlow } from "./secret-grants.ts";
import { defaultHarnessModel } from "./models.ts";
import type { BuildPins } from "./images.ts";
import { shellQuote as q } from "../foundation/shell.ts";
import { checkoutDir, helpersDir } from "../../images/pylon/nexus-contract.ts";

/** How a terminal session of a harness starts and resumes. */
export interface HarnessSession {
  /** The agent's executable, which its terminal's foreground process is, so the name a session's harness is read from. */
  command: string;
  /** Arguments every launch passes, after the session's and any model. */
  flags: readonly string[];
  /** The flag a launch passes a model with, which recordSessions reads back. A harness without one takes no model. */
  modelFlag?: string;
  /** The flags its command line names its session ID with, which recordSessions reads when its terminal has no session label. */
  sessionFlags?: readonly string[];
  /** The terminal label the session the agent runs now is under, which outlasts its command line, as after a /clear. */
  sessionLabel?: string;
  /**
   * A session runs in one terminal only. A relaunch brings it back in one and holds it from sends and launches
   * meanwhile, and a start that fails is kept while its terminal runs the agent, so the session is never started twice.
   */
  oneTerminal: boolean;
  /** Whether a launch takes a first prompt. Its receipt needs the launcher's hooks. */
  prompt: boolean;
  /** The variable its agent sets in the commands it runs, which holds the ID of the session that runs them. */
  sessionEnv?: string;
  /**
   * A variable its agent sets in every command it runs, also one it names no session to, as pi's tools other than bash
   * name none. A command that sees it and not `sessionEnv` runs in this agent, or in one it started, so another agent's
   * `sessionEnv` there is not this agent's session.
   */
  markEnv?: string;
}

/** A file of the person's home, or a folder whose `.md` files are, that `nexus setup sync` reads for a harness. */
export interface SetupFile { path: string; what: string; folder?: true }
/** The folders under the home `nexus setup sync` reads skills from, and the folder a pylon puts them in. */
export interface SkillFolder { readonly read: readonly string[]; readonly pylon: string }
/** The guest writes each file of an overlay up to 1 MiB, and the control plane reads a request body up to 1 MiB. */
export const maxSetupFileBytes = 1 << 20;

/**
 * How the pylon image gets a harness's program. loadImageRecipe (image/recipe.ts) renders the npm and archive entries
 * into the image's one install step.
 */
export type HarnessInstall =
  /** An npm package at the version a pin of images/pylon/pins.json names, which imagePins can override. */
  | { kind: "npm"; package: string; pin: keyof BuildPins }
  /** An npm package's registry tarball at a version, checked against its digest. */
  | { kind: "npm"; package: string; version: string; sha256: string }
  /** A tar archive checked against its digest and unpacked into a directory of its own, with `bin` in it linked onto PATH by its name. */
  | { kind: "archive"; url: string; sha256: string; bin: string }
  /** A hand-written step in images/pylon/Dockerfile, which Codex's two tarballs need. */
  | { kind: "recipe"; name: string }
  /** The image holds the program already. */
  | { kind: "none" };

export interface HarnessDefinition {
  /** Its name on the dashboard. */
  label: string;
  /** What a sentence calls it, as "Claude is working" does, where that is shorter than its label. */
  shortLabel?: string;
  /** The thread page's button that opens one, and its place among them. */
  menu: { text: string; place: number };
  /** What tells the control plane its agent is working: Herdr Core's status of the terminal, or the agent's own hooks. */
  activity: "herdr" | "hooks";
  /**
   * The secret grants that sign its agent in, any one of which serves. The control plane holds the value of a `held`
   * one and hands it to every probe, so no node's secret file sets it. `login` names the sign-in flow that grants it.
   * Without one, the first grant is a key in its variable, which a person stores with `nexus login <harness>`.
   * `credentialFile` names the file under the guest's home written by `loginCommand` on every boot of a granted pylon.
   */
  signIn: { readonly grants: readonly SecretGrant[]; readonly held: boolean; readonly login?: SignInFlow; readonly credentialFile?: string; readonly loginCommand?: string } | null;
  /** Null for a shell, which is its terminal's own login shell, so it starts nothing and resumes nothing. */
  session: HarnessSession | null;
  /** What `nexus setup sync` reads of the person's home for it, as paths under the home. */
  setup: { readonly files: readonly SetupFile[]; readonly skills?: SkillFolder; readonly keptFiles?: readonly string[] };
  /** Whether a shared install lets a person run this kind of session in a pylon. */
  shared: boolean;
  install: HarnessInstall;
  /** How the probe drives a thread's worker that runs it. A harness without one cannot be a worker. */
  worker?: WorkerDefinition;
  /** The family of models its agent runs, which a reviewer seat's other-family rule compares. One with none compares with nothing. */
  models?: { readonly family?: string };
  /** How a conversation of this harness is found on a person's machine and carried into a pylon. Without one, a handoff moves the checkout only. */
  conversation?: HarnessConversation;
}

export interface HarnessConversation {
  /** The folder under the home that holds its files, and the variable that moves that folder on a person's machine when it has one. */
  store: { path: string; env?: string };
  /**
   * The session's files, as paths under the store. `{id}` is the session's ID and `*` is one path segment.
   * Each lands at the same path under the store in the pylon.
   */
  files: readonly [ConversationFile, ...ConversationFile[]];
  /**
   * Its agent's ACP server answers `session/list`, which a handoff's seed asks, only once its pylon's boot signed it in.
   * agy 1.5.25 answers `Authentication required` until its token file exists (measured, FIX5).
   */
  listsSignedIn?: true;
}

/** `lines` is carried up to its last line break. `sqlite` is carried as a backup taken through SQLite. */
export interface ConversationFile { path: string; snapshot: "lines" | "sqlite" }

/** `terminal` types into the agent's Herdr Core terminal. `acp` runs `argv`, the agent's Agent Client Protocol server on stdio, through the pylon's bridge. */
export type WorkerDefinition = { driver: "terminal" } | { driver: "acp"; argv: readonly [string, ...string[]] };

const claudeSessionLabel = "claude.session_id";
const codexSessionLabel = "codex.session_id";
/** The model provider a pylon's Codex runs, which its boot login writes into ~/.codex/config.toml. */
export const codexProvider = "nexus-chatgpt";
/** The model Codex runs on: one that Sign in with ChatGPT's token offers, which Codex's own default is not. */
export const codexModel = defaultHarnessModel.modelId;

/**
 * The session ID in the JSON a SessionStart hook reads on its stdin, as a shell substitution: jq where the image has it,
 * else Python without site.py, either far quicker to start than Node.
 */
export const hookSessionId = `$(if command -v jq >/dev/null 2>&1; then jq -r .session_id; else python3 -S -c 'import json,sys;print(json.load(sys.stdin)["session_id"],end="")'; fi)`;

/**
 * Codex's SessionStart hook, which it runs as a session takes its first prompt: labels its terminal with the session,
 * which `codex resume` takes. Outside a Herdr Core terminal it does nothing.
 */
const labelCodexSession = `test -z "$HC_TERMINAL_ID" || herdr-core label "$HC_TERMINAL_ID" "${codexSessionLabel}=${hookSessionId}" >/dev/null 2>&1; exit 0`;

/**
 * Sets pi's `openai` entry in ~/.pi/agent/auth.json, keeping every other provider's, to a ChatGPT sign-in whose access
 * token is the chatgpt login's placeholder, which the host swaps for the real token toward api.openai.com only. pi's
 * `openai-codex` provider needs the install's Codex login instead, whose placeholder is a JWT naming its account as
 * another placeholder (src/pylon-vm/chatgpt-login.ts), which the entry also records as its accountId. A Codex
 * placeholder that names no account means the install has no Codex login, so the step leaves `openai-codex` out,
 * dropping an entry an earlier boot wrote but not one signed in some other way, and says how to sign it in. With no
 * refresh token and an expiry in 2100, pi never tries a refresh. It then trusts the checkout in ~/.pi/agent/trust.json,
 * so a pi that starts there asks nothing first.
 */
const piChatgptLogin = [
  "import base64,json,os,sys",
  "d=os.path.join(os.environ['HOME'],'.pi','agent')",
  "f=os.path.join(d,'auth.json')",
  `a=os.environ.get(${JSON.stringify(chatgptTokenGrant.name)})`,
  `k=os.environ.get(${JSON.stringify(chatgptCodexTokenGrant.name)})`,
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
  "def account(t):",
  " try:",
  "  p=t.split('.')[1]",
  `  v=json.loads(base64.urlsafe_b64decode(p+'='*(-len(p)%4)))[${JSON.stringify(authClaim)}]['chatgpt_account_id']`,
  "  return v if isinstance(v,str) and v else None",
  " except Exception: return None",
  "never=4102444800000",
  "auth['openai']={'type':'oauth','access':a,'refresh':'','expires':never}",
  "acct=account(k) if k else None",
  "old=auth.get('openai-codex')",
  "if acct: auth['openai-codex']={'type':'oauth','access':k,'refresh':'','expires':never,'accountId':acct}",
  "elif isinstance(old,dict) and old.get('refresh')=='' and old.get('expires')==never: del auth['openai-codex']",
  "put(f,auth)",
  `print("pi: signed in to ChatGPT as its openai provider")`,
  "if acct: print('pi: signed in to ChatGPT as its openai-codex provider, on the install\\'s Codex login')",
  `elif not k: print(${JSON.stringify(`pi: ${chatgptCodexTokenGrant.name} is not set, as this thread started without the Codex login's grant, so openai-codex is not signed in`)})`,
  `else: print(${JSON.stringify(`pi: openai-codex is not signed in, as the install has no Codex login. Its owner signs it in with nexus login ${codexLoginName}, which reaches this pylon at its next boot`)})`,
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

/**
 * Writes Nexus's part of ~/.codex/config.toml between marker lines, keeping the rest of the file, and drops the keys and
 * tables of the same names from the rest, which TOML would refuse twice. It reads the file as TOML does, so a line
 * inside a multi-line string or array is never taken for a key or a table, and a table is known by its name however it
 * is quoted or commented. Codex then reads a file that changed and holds the person's own TOML, and one it refuses is
 * put back as it was. Codex takes the chatgpt
 * login's placeholder as an API key and sends it to the grant's first host, api.openai.com. The host swaps it for the
 * real token toward the grant's hosts alone, so Codex never signs in and never refreshes. The checkout is trusted, so Codex asks nothing before its first prompt.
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

export const harnesses = {
  "claude-code": {
    label: "Claude Code", shortLabel: "Claude", menu: { text: "New Claude", place: 3 },
    // Herdr could keep a dead Claude's working status, so only its expiring hook lease keeps it awake.
    activity: "hooks",
    signIn: { grants: claudeGrants, held: false, login: "claude" },
    session: {
      command: "claude",
      flags: ["--permission-mode", "bypassPermissions"],
      modelFlag: "--model",
      sessionFlags: ["--session-id", "--resume"],
      sessionLabel: claudeSessionLabel,
      oneTerminal: true,
      prompt: true,
      sessionEnv: "CLAUDE_CODE_SESSION_ID",
      markEnv: "CLAUDECODE",
    },
    setup: {
      files: [
        { path: ".claude/CLAUDE.md", what: "Claude Code's memory for every project" },
        { path: ".claude/settings.json", what: "Claude Code's settings, less the keys setupLeftOut names" },
        { path: ".claude/rules", what: "Claude Code's rules, each .md file under the folder", folder: true },
        { path: ".claude/commands", what: "Claude Code's custom slash commands, each .md file under the folder", folder: true },
      ],
      skills: { read: [".claude/skills"], pylon: ".claude/skills" },
      keptFiles: [".claude/settings.json", ".claude/plugins/installed_plugins.json", ".claude/plugins/known_marketplaces.json"],
    },
    shared: true,
    install: { kind: "npm", package: "@anthropic-ai/claude-code", pin: "claudeCode" },
    worker: { driver: "terminal" },
    models: { family: "anthropic" },
    conversation: { store: { path: ".claude", env: "CLAUDE_CONFIG_DIR" }, files: [{ path: "projects/*/{id}.jsonl", snapshot: "lines" }] },
  },
  pi: {
    label: "pi", menu: { text: "New pi", place: 1 }, activity: "herdr",
    signIn: { grants: [chatgptTokenGrant, chatgptCodexTokenGrant], held: true, login: "chatgpt", credentialFile: ".pi/agent/auth.json", loginCommand: `python3 -S -c ${q(piChatgptLogin)}` },
    session: { command: "pi", flags: [], sessionFlags: ["--session"], sessionLabel: "pi.session_file", oneTerminal: false, prompt: false, sessionEnv: "PI_SESSION_ID", markEnv: "PI_CODING_AGENT" },
    setup: { files: [] },
    shared: false,
    install: { kind: "npm", package: "@earendil-works/pi-coding-agent", pin: "pi" },
    // Pi speaks no ACP, so Nexus's own adapter runs `pi --mode rpc` (interrogate/handoff/acp-adapters/README.md at f68a8d34).
    worker: { driver: "acp", argv: ["node", `${helpersDir}/nexus-pi-acp.mjs`] },
    models: { family: "openai" },
    conversation: { store: { path: ".pi" }, files: [{ path: "agent/sessions/*/*_{id}.jsonl", snapshot: "lines" }] },
  },
  // Its own sandbox is off, because the pylon is the sandbox.
  codex: {
    label: "Codex", menu: { text: "New Codex", place: 2 }, activity: "herdr",
    signIn: { grants: [chatgptTokenGrant], held: true, login: "chatgpt", credentialFile: ".codex/config.toml", loginCommand: `node -e ${q(codexLogin)}` },
    session: {
      command: "codex",
      flags: ["--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust"],
      sessionFlags: ["resume"],
      sessionLabel: codexSessionLabel,
      oneTerminal: true,
      prompt: false,
      sessionEnv: "CODEX_THREAD_ID",
      markEnv: "CODEX_CI",
    },
    setup: {
      files: [{ path: ".codex/config.toml", what: "Codex's config" }, { path: ".codex/AGENTS.md", what: "Codex's instructions for every project" }],
      skills: { read: [".codex/skills", ".agents/skills"], pylon: ".agents/skills" },
    },
    shared: true,
    install: { kind: "recipe", name: "codex" },
    // codex-acp 2.13.0, as spike S0 measured it (interrogate/handoff/acp-adapters/README.md at f68a8d34). CODEX_PATH runs the image's
    // Codex, since the image leaves out the one the adapter bundles, and its default mode would run each command in
    // Codex's own sandbox.
    worker: { driver: "acp", argv: ["env", "INITIAL_AGENT_MODE=agent-full-access", "CODEX_PATH=codex", "codex-acp"] },
    models: { family: "openai" },
    conversation: { store: { path: ".codex", env: "CODEX_HOME" }, files: [{ path: "sessions/*/*/*/rollout-*-{id}.jsonl", snapshot: "lines" }] },
  },
  // agy 1.5.25, as spike W0 measured it (interrogate/acp-worker/README.md at f68a8d34). Its archive holds one binary, antigravity, and
  // its command line names no conversation, so a session comes back fresh.
  antigravity: {
    label: "Antigravity", menu: { text: "New Antigravity", place: 4 }, activity: "herdr",
    signIn: { grants: [antigravityTokenGrant], held: true, credentialFile: ".gemini/antigravity-cli/antigravity-oauth-token", loginCommand: agyLogin },
    session: { command: "antigravity", flags: [], oneTerminal: false, prompt: false, sessionEnv: "ANTIGRAVITY_CONVERSATION_ID", markEnv: "ANTIGRAVITY_AGENT" },
    setup: { files: [{ path: ".gemini/antigravity-cli/cache/onboarding.json", what: "Antigravity's answers to its first-run screens" }] },
    shared: false,
    install: {
      kind: "archive",
      url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.25-4542227695927296/linux-x64/cli_linux_x64.tar.gz",
      sha256: "1b46028b579c9e14ddff352caa5d921a4e9c6bd81cdfa936ab4c48ec5c217210",
      bin: "antigravity",
    },
    worker: { driver: "acp", argv: ["antigravity", "acp"] },
    models: { family: "google" },
    conversation: { store: { path: ".gemini/antigravity-cli" }, files: [{ path: "conversations/{id}.db", snapshot: "sqlite" }], listsSignedIn: true },
  },
  shell: { label: "Shell", menu: { text: "New shell", place: 0 }, activity: "herdr", signIn: null, session: null, setup: { files: [] }, shared: true, install: { kind: "none" } },
} as const satisfies Record<string, HarnessDefinition>;

export type SessionHarness = keyof typeof harnesses;
export const harnessIds: readonly [SessionHarness, ...SessionHarness[]] = Object.keys(harnesses) as [SessionHarness, ...SessionHarness[]];

/**
 * The harnesses whose skills a bundle carries, each a folder that holds a SKILL.md: the folders under the home
 * `nexus setup sync` reads them from, where the first that holds a name wins, and the folder a pylon puts them in.
 */
export type SkillHarness = { [H in SessionHarness]: (typeof harnesses)[H]["setup"] extends { readonly skills: SkillFolder } ? H : never }[SessionHarness];
export const skillFolders: { readonly [H in SkillHarness]: SkillFolder } = {
  "claude-code": harnesses["claude-code"].setup.skills,
  codex: harnesses.codex.setup.skills,
};

/** The project logins that sign a harness in, in the order of the harnesses. */
export type HarnessLogin = Extract<(typeof harnesses)[SessionHarness]["signIn"], { login: string }>["login"];
export const harnessLogins: readonly [HarnessLogin, ...HarnessLogin[]] = [...new Set(Object.values<HarnessDefinition>(harnesses).flatMap(({ signIn }) => signIn?.login ?? []))] as [HarnessLogin, ...HarnessLogin[]];

/**
 * Whether a pylon granted `secrets` holds one of `definition`'s sign-in grants: an owner's grant counts only for a
 * harness a shared install runs. A pylon's boot runs a harness's login only then, and nothing else signs its agent in.
 */
export const signInGranted = ({ signIn, shared }: Pick<HarnessDefinition, "signIn" | "shared">, secrets: readonly SecretGrant[]): boolean =>
  signIn?.grants.some((grant) => secrets.some((s) => s.name === grant.name && (s.owner !== true || shared))) ?? false;

/** The open-session fields a harness takes. One with no session resumes nothing, and one with no model flag takes no model. */
export const takesOf = ({ session }: HarnessDefinition) =>
  ({ resume: session !== null, prompt: session?.prompt === true, model: session?.modelFlag !== undefined });

/**
 * A harness's ID as the wire and a stored record carry it: an open string, which only a place that holds the
 * definitions checks against them, so a record of one this build lacks still reads.
 */
export type HarnessId = string;
export const harnessIdPattern = /^[a-z][a-z0-9-]{0,39}$/;
export const isHarness = (id: HarnessId): id is SessionHarness => Object.hasOwn(harnesses, id);
/**
 * The definitions a pylon runs by: the built-ins, and those `harnesses` in control.json adds, which its boot carries. A
 * definition there has data fields only, as harnessDefinitionsSchema (agent-kinds.ts) parses it.
 */
export type HarnessDefinitions = Readonly<Record<HarnessId, HarnessDefinition>>;
export const withBuiltIns = (added: HarnessDefinitions = {}): HarnessDefinitions => ({ ...harnesses, ...added });
export const unknownHarness = (id: HarnessId, known: HarnessDefinitions = harnesses) => `no harness is named ${JSON.stringify(id)}. The harnesses are ${Object.keys(known).join(", ")}`;
/** Why `id` cannot be a thread's worker among the definitions `known`, or null when its definition names a driver. */
export function notWorker(id: HarnessId, known: HarnessDefinitions): string | null {
  if (known[id]?.worker !== undefined) return null;
  if (!Object.hasOwn(known, id)) return unknownHarness(id, known);
  return `a ${id} session cannot be a worker. A worker runs ${Object.keys(known).filter((h) => known[h]!.worker !== undefined).join(", ")}`;
}

/**
 * The worker harness a wire reply means when an older control plane omits the field: before multi-harness workers,
 * every worker ran Claude Code.
 */
export const defaultWorkerHarness: SessionHarness = "claude-code";
export const workerHarness = (id?: HarnessId | null): HarnessId => id ?? defaultWorkerHarness;

/**
 * What the dashboard and the CLI call a worker of `id`: its definition's label, and its short label in a sentence. A
 * worker whose definition `known` lacks, as a control.json agent's in the CLI, is called by its ID.
 */
export function workerNames(id: HarnessId, known: HarnessDefinitions = harnesses): { label: string; short: string } {
  const definition = Object.hasOwn(known, id) ? known[id]! : undefined;
  return definition === undefined ? { label: id, short: id } : { label: definition.label, short: definition.shortLabel ?? definition.label };
}

/** The definition an observation or a stored row names, which can be one this build does not know, as a newer probe's. */
export function harnessNamed(name: HarnessId): HarnessDefinition | undefined {
  return isHarness(name) ? harnesses[name] : undefined;
}

/** The boot/seed login command for a built-in harness, if it declares one. */
export function harnessLoginCommand(name: HarnessId): string | undefined {
  return harnessNamed(name)?.signIn?.loginCommand;
}
