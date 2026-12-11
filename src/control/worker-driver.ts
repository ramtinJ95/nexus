/**
 * One model for the control plane's worker drivers (`terminal` and `acp`) and per-harness hooks: display name, default
 * model, wire commands, transcript reading, prompt-hash form, handoff hooks, and imported usage file location.
 */
import { createHash } from "node:crypto";
import { join, relative } from "node:path";
import { checkoutDir, claudeLaunchesDir, claudeProjects } from "../../images/pylon/nexus-contract.ts";
import { claudeProjectSlug, refusedSeed, type Handoff } from "../contract/handoff.ts";
import type { PylonId } from "../foundation/ids.ts";
import type { OpenPipe } from "../pipe.ts";
import { inlinePromptChars, messageFile, messagePointer, type PylonCommand } from "../protocol/commands.ts";
import { codexProvider, withBuiltIns, workerNames, type HarnessDefinitions, type HarnessId } from "../protocol/harnesses.ts";
import type { InitialSession } from "../protocol/jobs.ts";
import { defaultClaudeModel } from "../protocol/models.ts";
import { cut, readTranscript, textLimits, type TranscriptCursor, type TranscriptRead } from "./claude-transcript.ts";
import { readWorkerLog } from "./worker-log.ts";

export type WorkerDriverKind = "terminal" | "acp";

/** The default worker harness when a start request names `claude` without `agent`. */
export const defaultWorkerHarness: HarnessId = "claude-code";

export const resolveWorkerHarness = (harness?: HarnessId): HarnessId => harness ?? defaultWorkerHarness;

export const indefinite = (word: string): "a" | "an" => /^[aeiou]/i.test(word) ? "an" : "a";

/**
 * The SHA-256 of a text Nexus typed into a worker, as worker_senders keeps it. The pylon's UserPromptSubmit hook sends
 * the same hash of each prompt, so a prompt is Nexus's only when the two match.
 */
export const textSha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** What the probe types for `text` into `session`: the text, or the pointer to the file a message too long to type goes in. */
export const typedForm = (session: string, text: string): string =>
  text.length <= inlinePromptChars ? text : messagePointer(messageFile(`${claudeLaunchesDir}/${session}`, textSha256(text)), text.length);

/**
 * A session's transcript under `projects`, Claude Code's folder of them, which in a pylon is the guest contract's
 * `claudeProjects`: in the folder of the pylon's checkout, named by the session Nexus picked.
 */
export const transcriptIn = (projects: string, session: string): string => `${projects}/${claudeProjectSlug(checkoutDir)}/${session}.jsonl`;

/**
 * A program `node -e` runs on a Codex session's file as it lands, with the file's path, which points the two fields
 * that name its model provider at the pylon's and changes no other byte. Codex refuses to resume a session under a
 * provider other than the one it recorded, and a person's machine records `openai` (interrogate/handoff/codex.md at f68a8d34). A
 * file whose header is not one it knows, or that `codex exec` made, which codex-acp does not list, is refused: it prints
 * why and exits refusedSeed, since the file stays what it is on a rerun.
 */
const codexProviderRewrite = String.raw`
const fs = require("node:fs");
const file = process.argv[1];
const provider = ${JSON.stringify(codexProvider)};
const bytes = fs.readFileSync(file);
const refuse = (why) => { console.log(why); process.exit(${refusedSeed}); };
const parse = (start, end) => { try { return JSON.parse(bytes.subarray(start, end).toString()); } catch { return undefined; } };
const edits = [];
function retarget(start, end, key, old) {
  const field = Buffer.from('"' + key + '":' + JSON.stringify(old));
  const at = bytes.indexOf(field, start);
  const again = at < 0 ? -1 : bytes.indexOf(field, at + 1);
  if (at < 0 || at >= end || (again >= 0 && again < end)) refuse("its " + key + " is not written once on its line as " + field + ", so it cannot be pointed at this pylon's provider, " + provider);
  edits.push([at + key.length + 3, at + field.length]);
}
const first = bytes.indexOf(10);
const header = first < 0 ? undefined : parse(0, first);
const meta = header?.type === "session_meta" ? header.payload : undefined;
if (typeof meta?.model_provider !== "string") refuse("its first line is not the session_meta of a Codex session that names its model_provider, so it cannot be pointed at this pylon's provider, " + provider);
if (meta.source === "exec") refuse("\x60codex exec\x60 made this session, and codex-acp, which runs a pylon's Codex, does not list such sessions, so it cannot resume there. A session of Codex's interactive terminal moves");
retarget(0, first, "model_provider", meta.model_provider);
const key = Buffer.from('"model_provider_id"');
for (let at = bytes.indexOf(key, first); at >= 0;) {
  const start = bytes.lastIndexOf(10, at) + 1;
  const next = bytes.indexOf(10, at);
  const end = next < 0 ? bytes.length : next;
  const record = parse(start, end);
  const settings = record?.type === "event_msg" && record.payload?.type === "thread_settings_applied" ? record.payload.thread_settings : undefined;
  if (typeof settings?.model_provider_id === "string") retarget(start, end, "model_provider_id", settings.model_provider_id);
  at = bytes.indexOf(key, end);
}
const out = fs.openSync(file, "w");
const put = (part) => { for (let done = 0; done < part.length;) done += fs.writeSync(out, part, done); };
let from = 0;
for (const [start, end] of edits) {
  put(bytes.subarray(from, start));
  put(Buffer.from(JSON.stringify(provider)));
  from = end;
}
put(bytes.subarray(from));
fs.closeSync(out);
`;

export interface WorkerHandoffRef {
  readonly session: string;
  readonly conversation?: Handoff["conversation"];
}

export interface UsageLogDirs {
  readonly claude: string;
  readonly pi: string;
}

export interface WorkerHandoffHooks {
  /** Custom file placement in the pylon (for Claude Code's checkout-slugged transcript), or undefined to use the store path. */
  readonly placeFiles?: (session: string) => readonly string[];
  /** True when the seed writes the transcript file the control plane reads, so readers start after the seeded bytes. */
  readonly seedsTranscript: boolean;
  /** Optional `node -e` script run on each landed file during handoff seeding, or empty string when none. */
  readonly rewriteScript: string;
  /** ACP server argv asked by the seed where the session started, when its files keep their store paths. */
  readonly askedAgent?: readonly string[];
}

export interface WorkerDriver {
  readonly kind: WorkerDriverKind;
  readonly harness: HarnessId;
  /** Full display name (e.g. "Claude Code", "Antigravity", "Codex", "pi"). */
  readonly displayName: string;
  /** Short name used in sentences (e.g. "Claude", "Antigravity", "Codex", "pi"). */
  readonly shortName: string;
  /** Default model when a start names none, or null when the harness runs its own default. */
  readonly defaultModel: string | null;
  /** Resolves the stored/sent model for this worker from an optional caller-supplied model. */
  modelFor(model?: string | null): string | null;
  /** Whether the install's managed Claude model policy (`deniedModels`) applies to this worker. */
  readonly enforcesManagedModels: boolean;
  /** Whether this worker takes a builder seat's `effort` setting. */
  readonly supportsEffort: boolean;
  /** Whether a first prompt goes via `send-worker` and must pass `claudeTextProblem` at start time. */
  readonly checksFirstPromptAsTyped: boolean;
  /** Whether a person can type prompts directly in a terminal (so unattributed prompts count as human activity). */
  readonly hasTerminalInput: boolean;
  /** Whether the control plane polls Claude's `AskUserQuestion` hook for waiting dialogs. */
  readonly supportsWaitingAsks: boolean;
  /** Whether a fresh `spawn` carries an overlapping `initialSession`. */
  readonly supportsInitialSession: boolean;
  /** Optional `harness` wire field for `send-worker` / `interrupt-worker` (omitted for `"claude-code"`). */
  readonly harnessField: { harness?: HarnessId };
  /** Builds `spawn.initialSession` for a fresh spawn, or undefined when the driver launches after boot instead. */
  initialSession(input: { title: string; session: string; prompt: string; model: string | null }): InitialSession | undefined;
  /** Builds the first launch command (`open-session` for `terminal`, `send-worker` for `acp`). */
  launchCommand(input: { title: string; session: string; prompt: string; model: string | null; handoff?: WorkerHandoffRef | undefined }): PylonCommand;
  /** Builds a follow-up `send-worker` command, including `load` for a handed-off ACP conversation. */
  sendCommand(input: { session: string; text: string; requestId: string; model: string | null; handoff?: WorkerHandoffRef | undefined }): PylonCommand;
  interruptCommand(session: string): PylonCommand;
  readTranscript(open: OpenPipe, session: string, from: TranscriptCursor, repo: string | null): Promise<TranscriptRead | null>;
  /** Exact text form hashed in `worker_senders` to match against the transcript / hook prompt hash. */
  promptHashForm(session: string, text: string): string;
  readonly handoff: WorkerHandoffHooks;
  /** The file in the pylon whose seeded bytes are skipped by usage counting, or undefined when none. */
  importedUsageFile(handoff: WorkerHandoffRef, logs: UsageLogDirs): string | undefined;
}

interface HarnessHooks {
  readonly defaultModel?: string | null;
  readonly enforcesManagedModels?: boolean;
  readonly supportsEffort?: boolean;
  readonly placeFiles?: (session: string) => readonly string[];
  readonly rewriteScript?: string;
  readonly importedUsageFile?: (handoff: WorkerHandoffRef, logs: UsageLogDirs) => string | undefined;
}

const harnessHooks: Readonly<Record<HarnessId, HarnessHooks>> = {
  "claude-code": {
    defaultModel: defaultClaudeModel,
    enforcesManagedModels: true,
    supportsEffort: true,
    placeFiles: (session) => [transcriptIn(claudeProjects, session)],
    importedUsageFile: ({ session }, logs) => transcriptIn(logs.claude, session),
  },
  pi: {
    importedUsageFile: ({ conversation }, logs) =>
      conversation === undefined ? undefined : join(logs.pi, relative("agent/sessions", conversation.files[0].path)),
  },
  codex: {
    rewriteScript: codexProviderRewrite,
  },
};

function makeDriver(kind: WorkerDriverKind, harness: HarnessId, known: HarnessDefinitions): WorkerDriver {
  const names = workerNames(harness, known);
  const hooks = Object.hasOwn(harnessHooks, harness) ? harnessHooks[harness]! : {};
  const defaultModel = hooks.defaultModel ?? null;
  const modelFor = (model?: string | null): string | null => model ?? defaultModel;
  // A worker command that names no harness is Claude Code's (protocol/commands.ts), so a Claude worker's commands leave it out.
  const harnessField: { harness?: HarnessId } = harness === defaultWorkerHarness ? {} : { harness };
  const def = Object.hasOwn(known, harness) ? known[harness]! : undefined;
  const placeFiles = hooks.placeFiles;
  const askedAgent = kind === "acp" && placeFiles === undefined && def?.worker?.driver === "acp" ? def.worker.argv : undefined;
  const handoff: WorkerHandoffHooks = {
    ...placeFiles === undefined ? {} : { placeFiles },
    seedsTranscript: placeFiles !== undefined,
    rewriteScript: hooks.rewriteScript ?? "",
    ...askedAgent === undefined ? {} : { askedAgent },
  };
  const importedUsageFile = (h: WorkerHandoffRef, logs: UsageLogDirs): string | undefined =>
    h.conversation === undefined ? undefined : hooks.importedUsageFile?.(h, logs);

  const shared = {
    harness,
    displayName: names.label,
    shortName: names.short,
    defaultModel,
    modelFor,
    enforcesManagedModels: hooks.enforcesManagedModels ?? false,
    supportsEffort: hooks.supportsEffort ?? false,
    harnessField,
    interruptCommand: (session: string): PylonCommand => ({ kind: "interrupt-worker", session, ...harnessField }),
    handoff,
    importedUsageFile,
  };

  if (kind === "terminal") {
    return {
      ...shared,
      kind: "terminal",
      checksFirstPromptAsTyped: false,
      hasTerminalInput: true,
      supportsWaitingAsks: true,
      supportsInitialSession: true,
      initialSession({ title, session, prompt, model }) {
        const resolved = modelFor(model);
        return { harness, title: title.slice(0, 80), resume: session, prompt, ...resolved === null ? {} : { model: resolved } };
      },
      launchCommand({ title, session, prompt, model, handoff: h }) {
        const resolved = modelFor(model);
        return {
          kind: "open-session",
          harness,
          title: title.slice(0, 80),
          resume: session,
          prompt,
          ...resolved === null ? {} : { model: resolved },
          ...h?.conversation === undefined ? {} : { history: "imported" as const },
        };
      },
      sendCommand({ session, text, requestId, model }) {
        return { kind: "send-worker", session, text, requestId, ...model === null ? {} : { model }, ...harnessField };
      },
      readTranscript: (open, session, from, repo) => readTranscript(open, session, from, repo),
      promptHashForm: (session, text) => typedForm(session, text),
    };
  }

  return {
    ...shared,
    kind: "acp",
    checksFirstPromptAsTyped: true,
    hasTerminalInput: false,
    supportsWaitingAsks: false,
    supportsInitialSession: false,
    initialSession: () => undefined,
    launchCommand({ session, prompt, model, handoff: h }) {
      return {
        kind: "send-worker",
        harness,
        session,
        text: prompt,
        requestId: `launch:${session}`,
        ...model === null ? {} : { model },
        // The agent's session its seed placed, which the bridge's first start loads.
        ...h?.conversation === undefined ? {} : { load: h.conversation.session },
      };
    },
    sendCommand({ session, text, requestId, model, handoff: h }) {
      // A message that reaches a handed-off ACP worker before its launch did loads the session its seed placed, as the
      // launch would. The bridge ignores it once its state names a session.
      return {
        kind: "send-worker",
        session,
        text,
        requestId,
        ...model === null ? {} : { model },
        ...harnessField,
        ...h?.conversation === undefined ? {} : { load: h.conversation.session },
      };
    },
    readTranscript: (open, session, from) => readWorkerLog(open, session, from),
    promptHashForm: (_session, text) => cut(text, textLimits.prompt),
  };
}

/**
 * The worker driver for `harness` among `known` (built-ins plus control.json's, e.g. `registry.harnesses`). Falls back
 * to `terminal` for `claude-code` and `acp` for any other harness (protocol/agent-kinds.ts forces every `control.json`
 * worker to the `acp` driver).
 */
export function workerDriverFor(harness: HarnessId | undefined, known: HarnessDefinitions): WorkerDriver {
  const id = resolveWorkerHarness(harness);
  const kind = (Object.hasOwn(known, id) ? known[id]!.worker?.driver : undefined) ?? (id === defaultWorkerHarness ? "terminal" : "acp");
  return makeDriver(kind, id, known);
}

/**
 * The worker driver for `harness` from a pylon's own `boot.harnesses` (which carries only the custom definitions beside
 * the built-ins). Falls back as `workerDriverFor` does when the pylon's boot lacks a definition for `harness`.
 */
export function bootWorkerDriver(harness: HarnessId | undefined, bootHarnesses: HarnessDefinitions | undefined): WorkerDriver {
  return workerDriverFor(harness, withBuiltIns(bootHarnesses));
}

/**
 * The driver that reaches a thread's worker of `harness`, from the definitions its pylon's boot carried. Throws when
 * that pylon's definitions name no worker driver for `harness`.
 */
export function threadWorkerDriver(
  registry: { threads: { pylon(id: PylonId): { boot: { harnesses?: HarnessDefinitions | undefined } } | undefined } },
  t: { pylonId: PylonId },
  harness: HarnessId,
): WorkerDriver {
  const known = withBuiltIns(registry.threads.pylon(t.pylonId)?.boot.harnesses);
  const kind = Object.hasOwn(known, harness) ? known[harness]!.worker?.driver : undefined;
  if (kind === undefined) throw new Error(`${t.pylonId} has no definition of a ${harness} worker`);
  return makeDriver(kind, harness, known);
}
