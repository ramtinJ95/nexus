/**
 * Claude-specific terminal driving over Herdr Core: prompted launches with UserPromptSubmit receipt detection,
 * typing prompts into a live or resumed Claude terminal, dialog detection, and interrupting an active turn with Esc.
 * Generic Herdr Core session create/read/close/relaunch lives in sessions.ts.
 */
import { createHash, randomUUID } from "node:crypto";
import type { Guest } from "../../backends/backend.ts";
import { pollUntil } from "../../util/poll-until.ts";
import type { CommandResult, InterruptWorkerOutcome } from "../../protocol/commands.ts";
import { inlinePromptChars, messageFile, messagePointer, promptFile, promptPointer } from "../../protocol/commands.ts";
import type { TerminalStatus } from "../../protocol/observations.ts";
import { claudeSessionId } from "../../protocol/agent-kinds.ts";
import { harnesses, type HarnessDefinitions, type HarnessId } from "../../protocol/harnesses.ts";
import { claudeCode, type Launcher } from "./launchers.ts";
import { core, CoreError, noCore, quickExec, type Terminal } from "./core.ts";
import { checkoutDir, claudeLaunchesDir } from "../../../images/pylon/nexus-contract.ts";

/**
 * Env vars cleared before launching a terminal agent. A core started from inside a Claude would hand that Claude's
 * session to every terminal, whose Claude would then report into it (images/pylon/nexus-heartbeat.ts).
 */
export const claudeEnvUnset = ["-u", "CLAUDE_CODE_SESSION_ID", "-u", "CLAUDECODE"] as const;

export const claudeReadyMs = 15_000;
export const claudeReadyPollMs = 100;
/** A send waits while a person has an unfinished draft in the terminal, up to Core's `draft_wait`, 60 seconds by default. */
export const sendTimeoutMs = 75_000;

/** A launch whose terminal stays live because it may have started the agent, so it is not rolled back. */
export class LaunchStalled extends Error {
  readonly terminal: string;
  constructor(message: string, terminal: string) {
    super(message);
    this.terminal = terminal;
  }
}

export interface LiveTerminal {
  terminal: string;
  harness: HarnessId;
  title: string;
  cwd: string;
  harnessSessionId: string | null;
  status: TerminalStatus;
  /** The model its agent was started with, which a relaunch keeps. */
  model?: string;
  /** Another terminal started it, and it belongs to that one. */
  child: boolean;
}

/** How a start runs. `seeded` says the caller ran the agent's seed already, as a relaunch does once for all its starts. */
export interface Start {
  resume?: string | undefined;
  model?: string | undefined;
  seeded?: boolean | undefined;
}

/** Generic Herdr Core session operations that the Claude terminal driver builds on. */
export interface ClaudeSessionOps {
  readonly harnessLabel: string;
  labelOf(known: HarnessDefinitions, harness: HarnessId): string;
  agentLabels(agent: Launcher, harness: HarnessId, title: string, args: readonly string[]): Record<string, string>;
  launchArgv(agent: Launcher, args: readonly string[]): string[];
  launchArgs(guest: Guest, agent: Launcher, start: Start, receipt?: string): Promise<{ args: string[]; hasHistory: boolean }>;
  withCore<T>(guest: Guest, work: () => Promise<T>): Promise<T>;
  liveNamed(guest: Guest, name: string): Promise<string | null>;
  liveTerminal(t: Terminal, known: HarnessDefinitions): LiveTerminal | null;
  liveTerminals(guest: Guest, timeoutMs?: number): Promise<LiveTerminal[]>;
  liveTerminalAt(guest: Guest, address: string, gone?: () => Error): Promise<LiveTerminal>;
  runsSession(live: LiveTerminal, harness: HarnessId, session: string): boolean;
  screen(guest: Guest, terminal: string): Promise<string>;
  exists(guest: Guest, path: string): Promise<boolean>;
  restored(guest: Guest, waitsFor: (t: Terminal) => boolean, withinMs: number): Promise<readonly Terminal[]>;
  notInPlace(t: Terminal, session: { cwd: string; harnessSessionId: string | null; harness: HarnessId }, known: HarnessDefinitions): string | null;
  resumeInPlace(
    guest: Guest,
    address: string,
    session: Start & { cwd: string; harnessSessionId: string | null; harness: HarnessId },
  ): Promise<{ terminal: string } | { refused: string }>;
  openSession(
    guest: Guest,
    session: { harness: HarnessId; title: string; cwd: string; resume?: string; prompt?: string; model?: string; seeded?: boolean; history?: "imported" },
  ): Promise<string>;
  recordedSessions(guest: Guest): Promise<readonly { harness: HarnessId; title: string; cwd: string; harnessSessionId: string | null; model?: string }[]>;
}

/** The name a prompted launch claims its terminal by: Core's names are 1 to 32 of a-z 0-9 - _ . */
const launchName = (session: string) => `claude-${session.toLowerCase().replaceAll("-", "").slice(0, 25)}`;

/**
 * `prompt` itself while it fits the command line, or else a short prompt that names the file it is written to, in the
 * launch's own directory, so the session gets it whole.
 */
async function inlinePrompt(guest: Guest, launchDir: string, prompt: string): Promise<string> {
  if (prompt.length <= inlinePromptChars) return prompt;
  const path = promptFile(launchDir) as `/${string}`;
  await guest.writeFiles([{ path, mode: 0o644, owner: "user", content: prompt }]);
  return promptPointer(path, prompt.length);
}

/**
 * `text` itself while it is short enough to type, or else a short message that names the file it is written to, in the
 * session's launch directory, so the session gets it whole.
 */
async function typedText(guest: Guest, session: string, text: string): Promise<string> {
  if (text.length <= inlinePromptChars) return text;
  const path = messageFile(`${claudeLaunchesDir}/${session}`, createHash("sha256").update(text).digest("hex")) as `/${string}`;
  await guest.writeFiles([{ path, mode: 0o644, owner: "user", content: text }]);
  return messagePointer(path, text.length);
}

/**
 * Claude's own words on the screens it says nothing at, which a starting Claude does not show. A pattern missed only
 * reports the session starting rather than blocked, since neither sends anything.
 */
const dialogs = [/Yes, I trust this folder/, /Do you trust the files in this folder/, /Select login method/, /Choose the text style/, /Press Enter to continue/];

async function atDialog(guest: Guest, terminal: string): Promise<boolean> {
  const text = await core(guest, "terminal.read", { terminal }).then((r) => r.text, () => "");
  return dialogs.some((d) => d.test(text));
}

export function createClaudeTerminalDriver(ops: ClaudeSessionOps) {
  /**
   * Waits up to 30 seconds for the launch's UserPromptSubmit receipt. A working Claude in the terminal also shows the
   * launch went in. Anything else leaves the terminal as it is for the person, since Claude may still be starting.
   */
  async function awaitSubmission(guest: Guest, terminal: string, launchDir: string, note: string): Promise<void> {
    const argv = ["sh", "-c", 'i=0; until test -f "$1"; do i=$((i+1)); test "$i" -lt 1500 || exit 1; sleep 0.02; done', "claude-submitted", `${launchDir}/submitted`];
    const submitted = await quickExec(guest, argv, 35_000).catch(() => ({ exitCode: null }));
    if (submitted.exitCode === 0) return;
    const live = await ops.liveTerminalAt(guest, terminal).catch(() => null);
    if (live?.harness === "claude-code" && live.status === "working") return;
    throw new LaunchStalled(`Claude launch stalled: no UserPromptSubmit within 30 seconds${note}; attach before starting another session. The terminal showed:\n${await ops.screen(guest, terminal)}`, terminal);
  }

  /**
   * Starts Claude with `prompt` as its first prompt, the last argument of its command line, and waits for the
   * UserPromptSubmit receipt in its launch directory instead of its readiness. A launch whose terminal is live under its
   * name, an earlier launch of the session or one running beside it, waits for that one's receipt instead, as does one
   * whose session a live terminal runs under no name, such as a wake's relaunch of it. One that
   * fails after Core may have started Claude does the same if the name is live by then, and is otherwise as uncertain
   * as a stalled one.
   */
  async function promptedLaunch(
    guest: Guest,
    agent: Launcher,
    harness: HarnessId,
    session: Start & { title: string; cwd: string; prompt: string; history?: "imported" },
    known: HarnessDefinitions,
  ): Promise<string> {
    const id = session.resume ?? randomUUID();
    if (!claudeSessionId.test(id)) throw new Error(`a prompted Claude launch needs a session ID of letters, digits and dashes, not ${JSON.stringify(id)}`);
    const launchDir = `${claudeLaunchesDir}/${id}`;
    const name = launchName(id);
    // One terminal.list answers both named and session lookups when resuming; otherwise a single terminal.get suffices.
    let earlier: string | null;
    if (session.resume === undefined) {
      earlier = await ops.withCore(guest, () => ops.liveNamed(guest, name));
    } else {
      const { terminals } = await ops.withCore(guest, () => core(guest, "terminal.list", {}));
      const local = terminals.filter((t) => !t.address.includes("/") && t.state === "live");
      earlier = local.find((t) => t.name === name && ops.liveTerminal(t, known) !== null)?.address
        ?? local.flatMap((t) => ops.liveTerminal(t, known) ?? []).find((p) => !p.child && ops.runsSession(p, harness, id))?.terminal
        ?? null;
    }
    if (earlier !== null) {
      await awaitSubmission(guest, earlier, launchDir, " before the probe lost the launch");
      return earlier;
    }
    const label = ops.labelOf(known, harness);
    const { args, hasHistory } = await ops.launchArgs(guest, agent, { ...session, resume: id }, `mkdir -p ${launchDir} && touch ${launchDir}/submitted`);
    const promptedBefore = "its first prompt went in before this launch, which started nothing. Attach to check before starting another session";
    if (session.history === "imported") {
      // The transcript is the conversation this launch continues, so only the launch's own receipt says its prompt went in.
      if (!hasHistory) throw new Error(`${label} session ${id} has no transcript in this pylon to continue, and a launch without one would start a new conversation in its place, so nothing was started. \`nexus handoff --new\` where the session ran hands the work off to another thread`);
      if (await ops.exists(guest, `${launchDir}/submitted`)) throw new Error(`${label} session ${id} already took a launch's prompt, so ${promptedBefore}`);
    } else if (hasHistory) {
      throw new Error(`${label} session ${id} already has a transcript, so ${promptedBefore}`);
    }
    let address: string;
    try {
      address = (await core(guest, "terminal.run", { argv: ops.launchArgv(agent, [...args, await inlinePrompt(guest, launchDir, session.prompt)]), cwd: session.cwd, name, labels: ops.agentLabels(agent, harness, session.title, args), no_parent: true, keep: true })).address;
    } catch (err) {
      const claimed = await ops.liveNamed(guest, name).catch(() => null);
      if (claimed === null) throw err;
      address = claimed;
    }
    await awaitSubmission(guest, address, launchDir, "");
    return address;
  }

  /**
   * How a send resumes a Claude session in no live terminal: as the sessions file records it, with its title, cwd and
   * model, as when a message reaches a wake's session before the relaunch does. A session the file does not hold opens
   * in the checkout.
   */
  async function resumeOf(guest: Guest, session: string, model: string | undefined) {
    const records = await ops.recordedSessions(guest);
    const r = records.find((rec) => rec.harness === "claude-code" && rec.harnessSessionId === session);
    const kept = model ?? r?.model;
    return { harness: "claude-code" as const, title: r?.title ?? harnesses["claude-code"].label, cwd: r?.cwd ?? checkoutDir, resume: session, ...(kept === undefined ? {} : { model: kept }) };
  }

  /**
   * Resumes a Claude session in no live terminal, in place in the first shell Core gave in its Claude's place that takes
   * it, waiting up to 15 seconds for Core to give one, and otherwise in a new terminal.
   */
  async function resumeClaude(guest: Guest, session: Awaited<ReturnType<typeof resumeOf>>): Promise<string> {
    const terminals = await ops.restored(guest, (t) => t.labels[ops.harnessLabel] === "claude-code" && t.labels[claudeCode.sessionLabel!] === session.resume, claudeReadyMs);
    const inPlace = { ...session, harnessSessionId: session.resume };
    for (const t of terminals) {
      if (t.address.includes("/") || ops.notInPlace(t, inPlace, harnesses) !== null) continue;
      const resumed = await ops.resumeInPlace(guest, t.address, inPlace);
      if ("terminal" in resumed) return resumed.terminal;
    }
    return ops.openSession(guest, session);
  }

  /** The live terminal that runs the Claude Code session `session`. */
  async function claudeTerminal(guest: Guest, session: string): Promise<LiveTerminal | null> {
    return (await ops.liveTerminals(guest).catch(noCore([]))).find((p) => ops.runsSession(p, "claude-code", session)) ?? null;
  }

  /**
   * Pastes `message.text` into the Claude Code session `message.session` as a prompt and submits it, as `hc send` does.
   * A session in no live terminal is resumed first, under `message.model` if given: in place, in the shell Core gave in
   * its Claude's place, when there is one to resume it in (resumeInPlace), and otherwise in a new terminal. The text
   * goes in exactly as written, so a leading `!` runs it as a shell command and a leading `/` as a slash command. Core waits for a person's
   * unfinished draft in an attached terminal before it pastes. Claude wraps a long paste in `<pasted_content>` tags,
   * which the conversation readers unwrap only from PR #651 (feat/activity-pasted-content) on, which this change needs.
   *
   * Claude taking nothing is an outcome: `blocked` when Claude waits at a dialog in its terminal, which the text would
   * answer, `starting` when Claude has said nothing yet after `readyWithinMs`, or Core still refuses the text as
   * starting by then, and `moved` when the terminal no longer runs the session by the time it is ready. The caller runs
   * one send per session at a time.
   *
   * The core starts if none runs: a session in no terminal is resumed in one, and a core that crashed left its Claude
   * running for this one to take back, so the send finds it rather than resuming it beside itself.
   */
  async function sendToClaude(
    guest: Guest,
    message: { session: string; text: string; model?: string },
    readyWithinMs = claudeReadyMs,
  ): Promise<Omit<Extract<CommandResult, { kind: "send-worker" }>, "kind">> {
    const terminals = await ops.withCore(guest, () => ops.liveTerminals(guest));
    const found = terminals.find((p) => ops.runsSession(p, "claude-code", message.session)) ?? null;
    const resumed = found === null;
    const terminal = found?.terminal ?? await resumeClaude(guest, await resumeOf(guest, message.session, message.model));
    const closed = () => new Error(`Claude's terminal ${terminal} closed before it could take the message, so nothing was sent`);
    const deadline = Date.now() + readyWithinMs;
    let live!: LiveTerminal;
    await pollUntil(
      async () => {
        live = await ops.liveTerminalAt(guest, terminal, closed);
        return live.status !== "unknown" ? live : null;
      },
      { timeoutMs: readyWithinMs, intervalMs: claudeReadyPollMs },
    );
    if (live.status === "unknown") return { outcome: await atDialog(guest, terminal) ? "blocked" : "starting", terminal, resumed };
    if (live.status === "blocked") return { outcome: "blocked", terminal, resumed };
    if (!ops.runsSession(live, "claude-code", message.session)) return { outcome: "moved", terminal, resumed };
    const text = await typedText(guest, message.session, message.text);
    const outcome = await pollUntil<Omit<Extract<CommandResult, { kind: "send-worker" }>, "kind">>(
      async () => {
        try {
          const sent = await core(guest, "terminal.send", { terminal, text }, sendTimeoutMs);
          return { outcome: sent.status === "working" ? "queued" : "sent", terminal, resumed };
        } catch (err) {
          // Core refuses before it pastes anything a blocked program, and as `unavailable` one whose output has not
          // settled, saying nothing was typed (spikes/herdr-core/README.md, send-starting), so that send can be tried again.
          if (err instanceof CoreError && err.kind === "blocked") return { outcome: "blocked", terminal, resumed };
          if (!(err instanceof CoreError && err.kind === "unavailable")) {
            throw new Error(`sending to Claude's terminal ${terminal} failed, so whether the message went in is unknown: ${(err as Error).message}`, { cause: err });
          }
          return null;
        }
      },
      { timeoutMs: Math.max(0, deadline - Date.now()), intervalMs: claudeReadyPollMs },
    );
    return outcome ?? { outcome: "starting", terminal, resumed };
  }

  /**
   * Presses Esc in the terminal that runs `session` while Claude works, which interrupts its turn as it does at the
   * terminal. Esc is the only key it ever presses. It presses nothing while Claude waits at a dialog, which Esc would
   * cancel, and nothing while Claude is idle. A session in no live terminal is not resumed, since it runs no turn.
   */
  async function interruptClaude(guest: Guest, session: string): Promise<InterruptWorkerOutcome> {
    const found = await claudeTerminal(guest, session);
    if (found === null) return "not-running";
    if (found.status !== "working") return found.status === "blocked" || found.status === "unknown" ? found.status : "idle";
    try {
      await core(guest, "terminal.keys", { terminal: found.terminal, keys: ["esc"] });
    } catch (err) {
      if (err instanceof CoreError && (err.kind === "not_found" || err.kind === "finished" || err.kind === "no_core")) return "not-running";
      throw err;
    }
    return "interrupted";
  }

  return { promptedLaunch, sendToClaude, interruptClaude };
}
