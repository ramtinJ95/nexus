/**
 * Probe contract, synchronous commands to a pylon's guest, and their results.
 *
 * The wire encoding (JSON bodies) is private to this module. Callers see the domain types below. The probe reads
 * through `parsePylonCommand`, and the control plane through `parseCommandResult`.
 */
import { z } from "zod";
import { reservedPortMessage, reservedPorts } from "./ports.ts";
import { claudeSessionId, claudeTextProblem, harnessIdSchema, maxOpenPromptChars } from "./agent-kinds.ts";
import { harnesses, isHarness, notWorker, takesOf, unknownHarness, type HarnessDefinitions, type HarnessId } from "./harnesses.ts";
export { maxOpenPromptChars };
import { asSent, nonEmpty, parse, parseJson, unchecked } from "../foundation/parse.ts";
import type { ServiceFact, SessionIdentity } from "./observations.ts";

// Synchronous guest operations. They are not reconciled and not queued behind lifecycle jobs.
// Everything runs as `user`. pi-sandbox fixes the shell user for the life of an instance, and `user`
// has passwordless sudo, so a root command is `["sudo", ...]`. What each kind waits for and whether it publishes a
// snapshot is commandPolicies in probe/run.ts.
// A worker command's `harness` names the harness the worker runs, whose definition names the driver that reaches it. A
// command without one, as from a control plane older than it, is for a Claude Code session.

export type PylonCommand =
  /** When the timeout passes, the probe calls pi-sandbox's exec-kill and returns exitCode null. Timeout at most 60 s. */
  | { kind: "exec"; argv: readonly string[]; cwd: string; timeoutMs: number }
  /**
   * `history: "imported"` marks a prompted launch whose session's transcript was put in the pylon before it, as a
   * handoff's seed does. The launch resumes that transcript with the prompt, and fails without it rather than start
   * a new conversation under the session's ID.
   */
  | { kind: "open-session"; harness: HarnessId; title: string; resume?: string; prompt?: string; model?: string; history?: "imported" }
  /**
   * `session` is who the control plane last saw in the terminal, so a terminal that runs another session since a wake
   * is left open. None for a terminal no observation has listed yet, such as one opened a moment ago.
   */
  | { kind: "close-session"; terminal: string; session?: SessionIdentity }
  /** Forgets a failed session the last wake left in no terminal, so no wake tries it again. */
  | { kind: "drop-failed-session"; id: string }
  /**
   * Pastes `text` into the Claude Code session `session` as a prompt and submits it, resuming the session first, under
   * `model` if given, when no live terminal runs it. `text` holds no control character but newlines (claudeTextProblem).
   * The probe remembers the send under `requestId`, for send-worker-outcome. A control plane older than it sends none.
   * `load` names the agent session a handoff's seed placed, which an ACP worker's first start loads (handoff.ts).
   */
  | { kind: "send-worker"; session: string; text: string; model?: string; requestId?: string; harness?: HarnessId; load?: string }
  /**
   * What became of the send-worker under `requestId`, answered once it settles. It never types: a send still waiting
   * behind another to the same session is waited for, so a control plane whose wait ran out asks this, not again.
   */
  | { kind: "send-worker-outcome"; requestId: string; harness?: HarnessId }
  /**
   * Presses Esc in the terminal that runs the Claude Code session `session`, which interrupts its turn as it does at the
   * terminal. It presses no other key, and none at all unless Claude is working.
   */
  | { kind: "interrupt-worker"; session: string; harness?: HarnessId }
  | { kind: "service"; op: "ensure" | "restart" | "stop" | "logs"; name?: string; lines?: number }
  /** Previews a port that already listens, or will, as `nexus preview <port>` in the pylon does. */
  | { kind: "link-port"; port: number }
  /** Stops previewing a linked port. A port not linked succeeds, and a port a service's preview owns is refused. */
  | { kind: "unlink-port"; port: number };

export const sendWorkerOutcomes = ["sent", "queued", "blocked", "starting", "moved"] as const;
export type SendWorkerOutcome = typeof sendWorkerOutcomes[number];
export const interruptWorkerOutcomes = ["interrupted", "idle", "blocked", "unknown", "not-running"] as const;
export type InterruptWorkerOutcome = typeof interruptWorkerOutcomes[number];
export const closeSessionOutcomes = ["closed", "not-open", "moved"] as const;
export type CloseSessionOutcome = typeof closeSessionOutcomes[number];

export type CommandResult =
  | { kind: "exec"; exitCode: number | null; output: string; truncated: boolean }
  /**
   * `stalled`: a prompted launch showed no sign its first prompt went in, so its terminal stays open for a person to check,
   * and this says why.
   */
  | { kind: "open-session"; terminal: string; stalled?: string }
  /**
   * `not-open`: no such terminal is live. `moved`: the terminal runs another session than the command names, such as
   * one a `/clear` started there. Both leave every terminal as it was.
   */
  | { kind: "close-session"; outcome: CloseSessionOutcome }
  /** `dropped` is false when the pylon holds no such failed session. */
  | { kind: "drop-failed-session"; dropped: boolean }
  /**
   * `sent`: Claude was idle, so the message starts a turn. `queued`: Claude was working, so Claude Code queues the message
   * as it queues input typed during a turn, and takes it at its next tool boundary or after the turn. Both mean it was
   * typed. `blocked`: Claude waits at a prompt in its terminal, such as a trust or permission dialog, which typing would
   * answer. `starting`: Claude had reported no state yet. `moved`: the terminal stopped running the session before
   * anything was typed, as when a `/clear` started another session in it. These mean nothing was typed, so the message
   * can be sent again. A failed command may have typed the message.
   * `terminal` is the terminal Claude runs in, and `resumed` says the session had no live terminal and was resumed into
   * one first.
   */
  | { kind: "send-worker"; outcome: SendWorkerOutcome; terminal: string; resumed: boolean }
  /**
   * The send's own result, `failed` for a send that failed and so may have typed part of the message, or `unknown`
   * when the probe holds no send under the ID: it never got one, or forgot it in a restart or an hour after it settled.
   */
  | { kind: "send-worker-outcome"; send: { outcome: SendWorkerOutcome; terminal: string; resumed: boolean } | "failed" | "unknown" }
  /**
   * `interrupted`: Esc was pressed while Claude worked. The rest press nothing. `idle`: Claude was not working, and a second
   * Esc there opens its rewind picker. `blocked`: Claude waits at a dialog, which Esc would cancel. `unknown`:
   * Claude had reported no state yet. `not-running`: no live terminal runs the session.
   */
  | { kind: "interrupt-worker"; outcome: InterruptWorkerOutcome }
  | { kind: "service"; services: readonly ServiceFact[]; logs?: string }
  /** The service the port is previewed under: `port-<port>`, or the service that already owns the port. */
  | { kind: "link-port"; service: string }
  /** `refused` says why the pylon left a port a service's preview owns, for a person to read. Null once the port is not linked. */
  | { kind: "unlink-port"; refused: string | null };

/** The longest message a person sends a Claude session, or a prompt they start one with. */
export const maxPromptChars = 16_384;
/**
 * The longest message Nexus sends a Claude session. One longer than `inlinePromptChars` goes in a file the session is
 * told to read (probe/guest/sessions.ts). The probe's request body takes 1,048,576 characters, counted as UTF-16 code
 * units, not bytes (node-base/request-body.ts), so a character of 3 or 4 UTF-8 bytes counts as 1 or 2, as it does here.
 * A message holds no control character but a newline (claudeTextProblem), so JSON escapes each to at most 2, and this fits.
 */
export const maxMessageChars = 500_000;
/**
 * The longest first prompt passed on Claude's command line. It goes there as one argument, inside a Herdr Core request
 * that the guest runs as one shell-quoted argument, and Linux takes at most 131,072 bytes in one argument
 * (MAX_ARG_STRLEN). Quoting turns an apostrophe into 5 bytes, so 16,384 characters keep any text under it.
 */
export const inlinePromptChars = 16_384;
/** Where a first prompt too long for the command line is written, in its launch's directory. */
export const promptFile = (launchDir: string) => `${launchDir}/prompt.md`;
/**
 * Where a message too long to type is written, in its session's launch directory, named for its text's SHA-256 so the
 * control plane knows the pointer typed in its place.
 */
export const messageFile = (launchDir: string, textSha256: string) => `${launchDir}/message-${textSha256.slice(0, 16)}.md`;
/** The message typed in place of one written to `path`. */
export const messagePointer = (path: string, length: number) =>
  `This message is ${length} characters, too long to type, so it is in ${path}. Read all of it now and act on it as if it were this message.`;
/** The first prompt Claude is started with in place of one written to `path`, which the control plane counts as Nexus's own. */
export const promptPointer = (path: string, length: number) =>
  `Your first message is ${length} characters, too long for the command line, so it is in ${path}. Read all of it now and act on it as if it were this message.`;

const port = z.int().min(1).max(65535).refine((p) => !reservedPorts.has(p), reservedPortMessage);
const openSessionSchema = z.looseObject({
  kind: z.literal("open-session"), title: nonEmpty, harness: harnessIdSchema,
  resume: nonEmpty.exactOptional(), prompt: nonEmpty.max(maxOpenPromptChars).exactOptional(), model: nonEmpty.max(200).exactOptional(),
  history: z.literal("imported").exactOptional(),
}).refine((c) => c.history === undefined || (c.resume !== undefined && c.prompt !== undefined), { path: ["history"], message: "an imported history is continued by a prompted launch, which names its session and its prompt" });
function untaken(harness: HarnessId, known: HarnessDefinitions, sent: z.infer<typeof openSessionSchema>): string[] {
  const takes = takesOf(known[harness]!);
  const onlyFor = (field: "prompt" | "model") =>
    `command.${field}: only a ${Object.values(known).filter((d) => takesOf(d)[field]).map((d) => d.label).join(" or ")} session takes it`;
  return [
    ...sent.resume !== undefined && !takes.resume ? [`command.resume: a ${harness} session has nothing to resume`] : [],
    ...sent.prompt !== undefined && !takes.prompt ? [onlyFor("prompt")] : [],
    ...sent.model !== undefined && !takes.model ? [onlyFor("model")] : [],
  ];
}
/** A safe filename component for an ACP worker session (written under `workersDir/<session>.jsonl`). */
const acpSessionId = /^[A-Za-z0-9._-]{1,200}$/;
const isSafeAcpSession = (id: string) => acpSessionId.test(id) && id !== "." && id !== "..";
const workerSession = z.string().min(1).max(200);
const workerHarness = harnessIdSchema.exactOptional();
const pylonCommandSchema = z.discriminatedUnion("kind", [
  z.looseObject({ kind: z.literal("exec"), argv: z.array(z.string()).min(1), cwd: z.string().startsWith("/", "expected an absolute path"), timeoutMs: z.int().min(1).max(60_000) }),
  openSessionSchema,
  z.looseObject({
    kind: z.literal("close-session"), terminal: nonEmpty,
    session: z.looseObject({ harness: harnessIdSchema, harnessSessionId: nonEmpty.nullable(), title: nonEmpty.nullable() }).exactOptional(),
  }),
  z.looseObject({ kind: z.literal("drop-failed-session"), id: nonEmpty }),
  z.looseObject({
    kind: z.literal("send-worker"),
    session: workerSession,
    text: nonEmpty.max(maxMessageChars),
    model: nonEmpty.max(200).exactOptional(),
    requestId: nonEmpty.exactOptional(),
    harness: workerHarness,
    load: nonEmpty.max(200).exactOptional(),
  }),
  z.looseObject({ kind: z.literal("send-worker-outcome"), requestId: nonEmpty, harness: workerHarness }),
  z.looseObject({ kind: z.literal("interrupt-worker"), session: workerSession, harness: workerHarness }),
  z.looseObject({
    kind: z.literal("service"), op: z.enum(["ensure", "restart", "stop", "logs"]), name: nonEmpty.exactOptional(),
    lines: z.number().min(1).refine(Number.isInteger, "expected an integer").exactOptional(),
  }),
  z.looseObject({ kind: z.literal("link-port"), port }),
  z.looseObject({ kind: z.literal("unlink-port"), port }),
]) satisfies z.ZodType<Exclude<PylonCommand, { kind: "open-session" }> | z.infer<typeof openSessionSchema>>;

/** Parses raw command JSON once so callers can inspect `needsHarnesses` before calling `parsePylonCommand`. */
export function parseCommandBody(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch (err) {
    throw new Error(`command: ${(err as Error).message}`);
  }
}

/**
 * Whether `sent` (already parsed JSON) needs the pylon's harness definitions to parse: an open-session command, or a
 * worker command that names a harness no built-in is.
 */
export function needsHarnesses(sent: unknown): boolean {
  if (typeof sent !== "object" || sent === null) return false;
  const record = sent as { kind?: unknown; harness?: unknown };
  return record.kind === "open-session" || (typeof record.harness === "string" && !isHarness(record.harness));
}

function workerFaults(command: Extract<PylonCommand, { kind: "send-worker" | "interrupt-worker" }>, known: HarnessDefinitions): string[] {
  const driver = known[command.harness ?? "claude-code"]?.worker?.driver ?? "terminal";
  const faults: string[] = [];
  if (driver === "terminal") {
    if (!claudeSessionId.test(command.session)) faults.push("command.session: expected a Claude Code session ID");
    if (command.kind === "send-worker") {
      const problem = claudeTextProblem(command.text);
      if (problem !== null) faults.push(`command.text: ${problem}`);
      if (command.load !== undefined && !claudeSessionId.test(command.load)) faults.push("command.load: expected an agent session ID");
    }
  } else {
    if (!isSafeAcpSession(command.session)) faults.push("command.session: expected an ACP worker session ID (letters, digits, '.', '_' or '-', not '.' or '..')");
    if (command.kind === "send-worker" && !command.text.isWellFormed()) faults.push("command.text: the message holds an unpaired UTF-16 surrogate, which is not text");
  }
  return faults;
}

/**
 * The probe's side of POST /v1/pylons/{id}/commands, for a pylon that runs the harnesses `known`. Accepts either raw
 * JSON text or a value already parsed by `parseCommandBody`. Throws with a message for a 400. A pylon that is not
 * running gets a 409, which the client reports as not-running.
 */
export function parsePylonCommand(body: string | unknown, known: HarnessDefinitions = harnesses): PylonCommand {
  const parsed = typeof body === "string" ? parseCommandBody(body) : body;
  const command = parse(asSent(pylonCommandSchema), parsed, "command");
  if (command.kind === "send-worker" || command.kind === "send-worker-outcome" || command.kind === "interrupt-worker") {
    const refused = command.harness === undefined ? null : notWorker(command.harness, known);
    if (refused !== null) throw new Error(`command.harness: ${refused}`);
    if (command.kind !== "send-worker-outcome") {
      const faults = workerFaults(command, known);
      if (faults.length > 0) throw new Error(faults.join("; "));
    }
    return command;
  }
  if (command.kind !== "open-session") return command;
  const { harness } = command;
  if (!Object.hasOwn(known, harness)) throw new Error(`command.harness: ${unknownHarness(harness, known)}`);
  const refused = untaken(harness, known, command);
  if (refused.length > 0) throw new Error(refused.join("; "));
  return { ...command, harness };
}

const sendSchema = z.looseObject({ outcome: z.enum(sendWorkerOutcomes), terminal: nonEmpty, resumed: z.boolean() });
const commandResultSchema = z.discriminatedUnion("kind", [
  z.looseObject({ kind: z.literal("exec"), exitCode: unchecked<number | null>(), output: unchecked<string>(), truncated: unchecked<boolean>() }),
  z.looseObject({ kind: z.literal("open-session"), terminal: nonEmpty, stalled: nonEmpty.exactOptional() }),
  z.looseObject({ kind: z.literal("close-session"), outcome: z.enum(closeSessionOutcomes) }),
  z.looseObject({ kind: z.literal("drop-failed-session"), dropped: z.boolean() }),
  z.looseObject({ kind: z.literal("send-worker"), ...sendSchema.shape }),
  z.looseObject({ kind: z.literal("send-worker-outcome"), send: z.union([z.enum(["failed", "unknown"]), sendSchema], { error: "expected failed, unknown or what the send became" }) }),
  z.looseObject({ kind: z.literal("interrupt-worker"), outcome: z.enum(interruptWorkerOutcomes) }),
  z.looseObject({ kind: z.literal("service"), services: unchecked<readonly ServiceFact[]>(), logs: unchecked<string>() }),
  z.looseObject({ kind: z.literal("link-port"), service: nonEmpty }),
  z.looseObject({ kind: z.literal("unlink-port"), refused: nonEmpty.nullable() }),
]);

export function parseCommandResult(command: PylonCommand, body: string): CommandResult {
  const result = parseJson(asSent(commandResultSchema), body, "result");
  if (result.kind !== command.kind) throw new Error(`a ${command.kind} command got a ${result.kind} result`);
  return result;
}
