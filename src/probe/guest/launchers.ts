/**
 * How the probe starts the agent of each session kind in its terminal, and how a pylon signs it in at boot: the
 * behaviour of protocol/harnesses.ts's definitions that cannot be data, keyed by the same IDs. A kind whose sessions
 * take a prompt has the hooks for its receipt here, and one with no session has no launcher.
 */
import { randomUUID } from "node:crypto";
import type { Guest } from "../../backends/backend.ts";
import { agyLogin, agyLoginScript, codexModel, harnesses, harnessIds, hookSessionId, isHarness, type HarnessDefinitions, type HarnessId, type HarnessSession, type SessionHarness } from "../../protocol/harnesses.ts";
import { defaultClaudeModel } from "../../protocol/models.ts";
import { callTimeoutMs, onClaudeTranscript } from "../../guest-contract.ts";
import { checkoutDir, claudeManagedSettings, claudeProjects, piSessions, pylonInfoFile } from "../../../images/pylon/nexus-contract.ts";
import { quickExec } from "./core.ts";
export { agyLogin, agyLoginScript, codexModel };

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

const claudeSessionLabel = harnesses["claude-code"].session.sessionLabel;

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
    login: harnesses.pi.signIn.loginCommand,
  },
  // Codex names a session only as it takes its first prompt, through the SessionStart hook its login writes, so an
  // unprompted session comes back fresh.
  codex: {
    resume: async (_guest, id) => ({ args: ["resume", id], hasHistory: true }),
    fresh: () => [],
    login: harnesses.codex.signIn.loginCommand,
  },
  antigravity: { resume: async () => ({ args: [], hasHistory: false }), fresh: () => [], login: harnesses.antigravity.signIn.loginCommand },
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
  const { exitCode, output } = await quickExec(guest, argv, callTimeoutMs);
  if (exitCode === 0) return { args: ["--resume", id], hasHistory: true };
  if (exitCode === 1) return { args: ["--session-id", id], hasHistory: false };
  throw new Error(`looking for Claude Code transcript ${id} failed with exit ${exitCode}: ${output}`);
}

async function seedClaude(guest: Guest): Promise<void> {
  const argv = ["node", "-e", seedClaudeState, checkoutDir, pylonInfoFile, claudeManagedSettings];
  const seeded = await quickExec(guest, argv, callTimeoutMs);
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
