/**
 * The built-in harness definitions: everything Nexus knows about each agent program a pylon runs, as data. The probe
 * starts each from its launcher (probe/guest/launchers.ts), which holds the behaviour that cannot be data, such as a
 * seed or a sign-in script, keyed by the same IDs. It loads no zod, so the CLI can name the harnesses.
 */
import { antigravityTokenGrant, chatgptTokenGrant, claudeGrants, type SecretGrant, type SignInFlow } from "./secret-grants.ts";
import type { BuildPins } from "./images.ts";
import { helpersDir } from "../../images/pylon/nexus-contract.ts";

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
   */
  signIn: { readonly grants: readonly SecretGrant[]; readonly held: boolean; readonly login?: SignInFlow } | null;
  /** Null for a shell, which is its terminal's own login shell, so it starts nothing and resumes nothing. */
  session: HarnessSession | null;
  /** What `nexus setup sync` reads of the person's home for it, as paths under the home. */
  setup: { readonly files: readonly SetupFile[] };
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
/** The model provider a pylon's Codex runs, which its boot login writes into ~/.codex/config.toml. */
export const codexProvider = "nexus-chatgpt";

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
    },
    shared: true,
    install: { kind: "npm", package: "@anthropic-ai/claude-code", pin: "claudeCode" },
    worker: { driver: "terminal" },
    models: { family: "anthropic" },
    conversation: { store: { path: ".claude", env: "CLAUDE_CONFIG_DIR" }, files: [{ path: "projects/*/{id}.jsonl", snapshot: "lines" }] },
  },
  pi: {
    label: "pi", menu: { text: "New pi", place: 1 }, activity: "herdr",
    signIn: { grants: [chatgptTokenGrant], held: true, login: "chatgpt" },
    session: { command: "pi", flags: [], sessionFlags: ["--session"], sessionLabel: "pi.session_file", oneTerminal: false, prompt: false, sessionEnv: "PI_SESSION_ID", markEnv: "PI_CODING_AGENT" },
    setup: { files: [] },
    shared: false,
    install: { kind: "npm", package: "@earendil-works/pi-coding-agent", pin: "pi" },
    // Pi speaks no ACP, so Nexus's own adapter runs `pi --mode rpc` (interrogate/handoff/acp-adapters/README.md).
    worker: { driver: "acp", argv: ["node", `${helpersDir}/nexus-pi-acp.mjs`] },
    models: { family: "openai" },
    conversation: { store: { path: ".pi" }, files: [{ path: "agent/sessions/*/*_{id}.jsonl", snapshot: "lines" }] },
  },
  // Its own sandbox is off, because the pylon is the sandbox.
  codex: {
    label: "Codex", menu: { text: "New Codex", place: 2 }, activity: "herdr",
    signIn: { grants: [chatgptTokenGrant], held: true, login: "chatgpt" },
    session: {
      command: "codex",
      flags: ["--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust"],
      sessionFlags: ["resume"],
      sessionLabel: "codex.session_id",
      oneTerminal: true,
      prompt: false,
      sessionEnv: "CODEX_THREAD_ID",
      markEnv: "CODEX_CI",
    },
    setup: { files: [{ path: ".codex/config.toml", what: "Codex's config" }, { path: ".codex/AGENTS.md", what: "Codex's instructions for every project" }] },
    shared: true,
    install: { kind: "recipe", name: "codex" },
    // codex-acp 2.13.0, as spike S0 measured it (interrogate/handoff/acp-adapters/README.md). CODEX_PATH runs the image's
    // Codex, since the image leaves out the one the adapter bundles, and its default mode would run each command in
    // Codex's own sandbox.
    worker: { driver: "acp", argv: ["env", "INITIAL_AGENT_MODE=agent-full-access", "CODEX_PATH=codex", "codex-acp"] },
    models: { family: "openai" },
    conversation: { store: { path: ".codex", env: "CODEX_HOME" }, files: [{ path: "sessions/*/*/*/rollout-*-{id}.jsonl", snapshot: "lines" }] },
  },
  // agy 1.5.25, as spike W0 measured it (interrogate/acp-worker/README.md). Its archive holds one binary, antigravity, and
  // its command line names no conversation, so a session comes back fresh.
  antigravity: {
    label: "Antigravity", menu: { text: "New Antigravity", place: 4 }, activity: "herdr",
    signIn: { grants: [antigravityTokenGrant], held: true },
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
