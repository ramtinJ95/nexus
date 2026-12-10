/**
 * What the probe runs for each launch the control plane produces, pinned by dimension rather than as a golden file:
 * - the control-plane-to-probe seam (generated live from `src/control/launch-plan.test.ts` so the two cannot drift),
 * - exact Claude Code argv, env unsets, permission mode, model, labels, and SessionStart/UserPromptSubmit hooks,
 * - exact launch argv per harness and mode (Codex, pi, Antigravity, shell, and ACP workers),
 * - exact `seedClaudeState` behaviour against live `pylon.json` configs and managed settings.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupLaunchPlanTemp, launchPlan, rows, withFixedIds, type LaunchDetails, type ReviewerLaunchDetails } from "../../control/launch-plan.test.ts";
import { createInitialLaunches, type ProbeDeps } from "../run.ts";
import { createCommands } from "../commands-route.ts";
import { createWorkerSessionLocks } from "./session-wake.ts";
import { labelClaudeSession, seedClaudeState } from "./launchers.ts";
import { openSession } from "./sessions.ts";
import { fakeCore, fakeGuest, type ExecReply } from "../../test-support/fake-guest.ts";
import type { VmBackend } from "../../backends/backend.ts";
import type { PylonId } from "../../foundation/ids.ts";
import { harnesses } from "../../protocol/harnesses.ts";
import { checkoutDir, claudeManagedSettings, claudeProjects, helpersDir, piSessions, pylonInfoFile, type PylonInfo } from "../../../images/pylon/nexus-contract.ts";
import { managedSettingsPath, pylonRecipeDir } from "../../image/recipe.ts";

const anyPylonId = "pylon-th-000000000001" as PylonId;
/** The settings.json a person synced, which each seed runs on, and on none. */
const syncedSettings = { model: "claude-sonnet-5-5", effortLevel: "medium", theme: "light" };

type LiveLaunch = {
  label: string;
  role: "builder" | "reviewer" | "second reviewer";
  info: PylonInfo;
  initialSession: NonNullable<LaunchDetails["initialSession"]>;
  openSessions: LaunchDetails["open-session"];
};

interface SeedOutcome {
  argv: readonly string[];
  synced: Record<string, unknown>;
  unsynced: Record<string, unknown>;
  claudeJson: Record<string, unknown>;
}

interface ProbeReplay {
  terminalRuns: readonly Record<string, unknown>[];
  openSessionAnswers: readonly unknown[];
  seeds: readonly SeedOutcome[];
}

function runSeed(argv: readonly string[], info: PylonInfo, settings: object | null, managedFile = join(pylonRecipeDir, managedSettingsPath)): { settings: Record<string, unknown>; claudeJson: Record<string, unknown> } {
  const home = mkdtempSync(join(tmpdir(), "nexus-launch-plan-home-"));
  try {
    const checkout = join(home, "workspace/repo");
    mkdirSync(checkout, { recursive: true });
    mkdirSync(join(home, ".claude"));
    if (settings !== null) writeFileSync(join(home, ".claude/settings.json"), JSON.stringify(settings));
    writeFileSync(join(home, "pylon.json"), JSON.stringify(info));
    assert.deepEqual(argv.slice(3), [checkoutDir, pylonInfoFile, claudeManagedSettings], "seedClaudeState receives exact contract paths");
    execFileSync("node", ["-e", argv[2]!, checkout, join(home, "pylon.json"), managedFile], { env: { ...process.env, HOME: home } });
    return {
      settings: JSON.parse(readFileSync(join(home, ".claude/settings.json"), "utf8")) as Record<string, unknown>,
      claudeJson: JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")) as Record<string, unknown>,
    };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

async function replayInProbe(launch: LiveLaunch): Promise<ProbeReplay> {
  const core = fakeCore();
  const seeds: SeedOutcome[] = [];
  const guest = fakeGuest((argv) => core.reply(argv) ?? other(argv));
  function other(argv: readonly string[]): ExecReply {
    if (argv[0] === "node" && argv[2] === seedClaudeState) {
      const synced = runSeed(argv, launch.info, syncedSettings);
      const unsynced = runSeed(argv, launch.info, null);
      seeds.push({ argv, synced: synced.settings, unsynced: unsynced.settings, claudeJson: synced.claudeJson });
      return { exitCode: 0, output: "" };
    }
    if (argv[0] === "sh" && argv.at(-1) === claudeProjects) return { exitCode: 1, output: "" };
    if (argv[0] === "sh" && argv[3] === "claude-submitted") return { exitCode: 0, output: "" };
    return assert.fail(`unexpected exec ${argv.join(" ")}`);
  }
  const backend = { guest: () => guest } as Pick<VmBackend, "guest"> as VmBackend;
  const sessionLocks = createWorkerSessionLocks();
  const initialLaunches = createInitialLaunches(backend, () => {}, sessionLocks);
  const commands = createCommands({ backend, initialLaunches, sessionLocks } as Pick<ProbeDeps, "backend" | "initialLaunches" | "sessionLocks"> as ProbeDeps, () => {});
  initialLaunches.start(anyPylonId, launch.initialSession);
  const openSessionAnswers = [];
  for (const command of launch.openSessions) openSessionAnswers.push(await commands(anyPylonId, command));
  return {
    terminalRuns: core.calls.filter((call) => call.method === "terminal.run").map((call) => call.params as Record<string, unknown>),
    openSessionAnswers,
    seeds,
  };
}

/** Representative control-plane rows covering every distinct probe launch shape (solo/shared builder, reviewer, second reviewer). */
const seamRowNames = [
  "claude worker, claude grant, solo, prefix, second review",
  "nexus agent, claude grant, solo, no prefix, no second review",
  "claude worker, claude grant, shared, no prefix, no second review",
  "claude worker, no claude grant, solo, no prefix, no second review",
] as const;

const liveLaunches: LiveLaunch[] = [];
const replays = new Map<string, ProbeReplay>();

before(async () => {
  const rowByName = new Map(rows);
  const produced = await Promise.all(seamRowNames.map(async (name) => [name, withFixedIds(await launchPlan(rowByName.get(name)!))] as const));
  for (const [name, plan] of produced) {
    assert.ok("boot" in plan, `${name} must start cleanly`);
    const candidates: readonly (readonly [LiveLaunch["role"], LaunchDetails | ReviewerLaunchDetails | { refused: string } | { kind: "none" } | null | undefined])[] = [
      ["builder", plan],
      ["reviewer", plan.reviewer],
      ["second reviewer", plan.secondReviewer],
    ];
    for (const [role, entry] of candidates) {
      if (entry == null || !("initialSession" in entry) || entry.initialSession === null) continue;
      const launch: LiveLaunch = {
        label: `${name}: ${role}`,
        role,
        info: entry["pylon.json"],
        initialSession: entry.initialSession,
        openSessions: entry["open-session"],
      };
      liveLaunches.push(launch);
      replays.set(launch.label, await replayInProbe(launch));
    }
  }
});

after(() => cleanupLaunchPlanTemp());

test("control plane to probe seam: initialSession and follow-up open-session join into one terminal launch for every live launch shape", () => {
  assert.equal(liveLaunches.length, 6, "covers solo/shared builders, first reviewers, and second reviewer");
  for (const launch of liveLaunches) {
    const replay = replays.get(launch.label)!;
    assert.equal(replay.terminalRuns.length, 1, `${launch.label}: initialSession and open-session must join into one terminal.run`);
    assert.deepEqual(replay.openSessionAnswers, [{ kind: "open-session", terminal: "t1" }], `${launch.label}: open-session joins the running terminal`);
    const run = replay.terminalRuns[0]!;
    const id = launch.initialSession.resume;
    assert.equal(run.cwd, checkoutDir, `${launch.label}: cwd`);
    assert.equal(run.name, `claude-${id.replaceAll("-", "").slice(0, 25)}`, `${launch.label}: deterministic terminal name for deduplication`);
    assert.deepEqual(run.labels, {
      "nexus.title": launch.initialSession.title,
      "nexus.harness": "claude-code",
      "claude.session_id": id,
    }, `${launch.label}: terminal labels`);
    assert.equal(run.no_parent, true, `${launch.label}: no_parent`);
    assert.equal(run.keep, true, `${launch.label}: keep`);
    const argv = run.argv as readonly string[];
    assert.equal(argv.at(-1), launch.initialSession.prompt, `${launch.label}: prompt passed to probe matches control plane's prompt`);
  }
});

test("Claude Code launch argv pins env unsets, session ID, model, bypassPermissions, and SessionStart/UserPromptSubmit hooks", async () => {
  for (const launch of liveLaunches) {
    const replay = replays.get(launch.label)!;
    const argv = replay.terminalRuns[0]!.argv as readonly string[];
    const id = launch.initialSession.resume;
    const expectedSettings = JSON.stringify({
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: labelClaudeSession }] }],
        UserPromptSubmit: [{
          hooks: [{
            type: "command",
            command: `mkdir -p /home/user/.nexus/claude-launches/${id} && touch /home/user/.nexus/claude-launches/${id}/submitted`,
          }],
        }],
      },
    });
    assert.deepEqual(argv.slice(0, -1), [
      "env",
      "-u", "CLAUDE_CODE_SESSION_ID",
      "-u", "CLAUDECODE",
      "bash", "-lc", 'exec "$0" "$@"',
      "claude",
      "--session-id", id,
      "--model", "claude-opus-5-5",
      "--permission-mode", "bypassPermissions",
      "--settings", expectedSettings,
    ], `${launch.label}: exact Claude Code argv before prompt`);
  }

  // Resume mode (when a transcript already exists in ~/.claude/projects) switches --session-id to --resume.
  const core = fakeCore();
  const guest = fakeGuest((argv) => core.reply(argv) ?? (
    argv[0] === "node" && argv[2] === seedClaudeState ? { exitCode: 0, output: "" }
    : argv[0] === "sh" && argv.at(-1) === claudeProjects ? { exitCode: 0, output: "" }
    : assert.fail(`unexpected exec ${argv.join(" ")}`)
  ));
  await openSession(guest, { harness: "claude-code", title: "Resume", cwd: checkoutDir, resume: "00000000-0000-4000-8000-000000000099", model: "claude-opus-5-5" });
  const resumed = core.calls.find((c) => c.method === "terminal.run")!.params as { argv: readonly string[] };
  assert.deepEqual(resumed.argv, [
    "env",
    "-u", "CLAUDE_CODE_SESSION_ID",
    "-u", "CLAUDECODE",
    "bash", "-lc", 'exec "$0" "$@"',
    "claude",
    "--resume", "00000000-0000-4000-8000-000000000099",
    "--model", "claude-opus-5-5",
    "--permission-mode", "bypassPermissions",
    "--settings", JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: labelClaudeSession }] }] } }),
  ], "Claude Code resume argv pins --resume and SessionStart hook");
});

test("harness launch flags per harness and mode pin exact argv for Codex, pi, Antigravity, and shell", async () => {
  const envPrefix = ["env", "-u", "CLAUDE_CODE_SESSION_ID", "-u", "CLAUDECODE", "bash", "-lc", 'exec "$0" "$@"'];
  const runOpen = async (session: Parameters<typeof openSession>[1]) => {
    const core = fakeCore();
    const guest = fakeGuest((argv) => core.reply(argv) ?? assert.fail(`unexpected exec ${argv.join(" ")}`));
    await openSession(guest, session);
    return core.calls.find((c) => c.method === "terminal.run")!.params as { argv: readonly string[]; labels: Record<string, string> };
  };

  // Codex fresh & resume: both bypass flags are required inside the pylon sandbox.
  const codexFresh = await runOpen({ harness: "codex", title: "Codex", cwd: checkoutDir });
  assert.deepEqual(codexFresh.argv, [
    ...envPrefix, "codex", "--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust",
  ], "Codex fresh argv pins both bypass flags");

  const codexResume = await runOpen({ harness: "codex", title: "Codex", cwd: checkoutDir, resume: "0199-codex-sess" });
  assert.deepEqual(codexResume.argv, [
    ...envPrefix, "codex", "resume", "0199-codex-sess", "--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust",
  ], "Codex resume argv pins resume ID and both bypass flags");

  // pi fresh & resume.
  const piFresh = await runOpen({ harness: "pi", title: "pi", cwd: checkoutDir });
  assert.deepEqual(piFresh.argv.slice(0, -1), [...envPrefix, "pi", "--session"], "pi fresh argv prefix");
  assert.match(piFresh.argv.at(-1)!, new RegExp(`^${RegExp.escape(piSessions)}/nexus-[0-9a-f-]{36}\\.jsonl$`), "pi fresh session file path");

  const piResume = await runOpen({ harness: "pi", title: "pi", cwd: checkoutDir, resume: `${piSessions}/saved.jsonl` });
  assert.deepEqual(piResume.argv, [...envPrefix, "pi", "--session", `${piSessions}/saved.jsonl`], "pi resume argv");

  // Antigravity fresh & shell.
  const agyFresh = await runOpen({ harness: "antigravity", title: "Antigravity", cwd: checkoutDir });
  assert.deepEqual(agyFresh.argv, [...envPrefix, "antigravity"], "Antigravity fresh argv");

  const shell = await runOpen({ harness: "shell", title: "Shell", cwd: checkoutDir });
  assert.deepEqual(shell.argv, ["bash", "-l"], "shell opens a login bash directly");

  // ACP worker driver argv per built-in harness.
  assert.deepEqual(harnesses.codex.worker, { driver: "acp", argv: ["env", "INITIAL_AGENT_MODE=agent-full-access", "CODEX_PATH=codex", "codex-acp"] });
  assert.deepEqual(harnesses.pi.worker, { driver: "acp", argv: ["node", `${helpersDir}/nexus-pi-acp.mjs`] });
  assert.deepEqual(harnesses.antigravity.worker, { driver: "acp", argv: ["antigravity", "acp"] });
});

test("Claude state seed preserves synced builder model/effort, enforces reviewer seat model/effort, replaces denied models, and skips permission prompts", () => {
  for (const launch of liveLaunches) {
    const replay = replays.get(launch.label)!;
    assert.equal(replay.seeds.length, 1, `${launch.label}: seedClaudeState runs once per launch`);
    const seed = replay.seeds[0]!;
    const hasSeat = launch.role !== "builder";
    assert.deepEqual(seed.synced, {
      model: hasSeat ? "claude-opus-5-5" : syncedSettings.model,
      effortLevel: hasSeat ? "high" : syncedSettings.effortLevel,
      theme: "light",
      attribution: { commit: "", pr: "" },
      skipDangerousModePermissionPrompt: true,
    }, `${launch.label}: synced settings.json after seed`);
    assert.deepEqual(seed.unsynced, {
      theme: "dark",
      model: "claude-opus-5-5",
      effortLevel: "high",
      attribution: { commit: "", pr: "" },
      skipDangerousModePermissionPrompt: true,
    }, `${launch.label}: unsynced settings.json after seed`);
    assert.equal(seed.claudeJson.hasCompletedOnboarding, true, `${launch.label}: onboarding completed`);
    const projects = seed.claudeJson.projects as Record<string, { hasTrustDialogAccepted?: boolean }>;
    assert.equal(Object.values(projects)[0]?.hasTrustDialogAccepted, true, `${launch.label}: checkout trusted`);
  }

  // Managed settings denying a synced model forces fallback to defaultClaudeModel for builders without a seat.
  const tmpManaged = mkdtempSync(join(tmpdir(), "nexus-managed-settings-"));
  try {
    const managedFile = join(tmpManaged, "managed-settings.json");
    writeFileSync(managedFile, JSON.stringify({ deniedModels: ["fable"] }));
    const builder = liveLaunches.find((l) => l.role === "builder")!;
    const seedArgv = replays.get(builder.label)!.seeds[0]!.argv;
    const denied = runSeed(seedArgv, builder.info, { model: "claude-fable-1", effortLevel: "low", theme: "light" }, managedFile);
    assert.equal(denied.settings.model, "claude-opus-5-5", "denied synced model falls back to default Claude model");
    assert.equal(denied.settings.effortLevel, "low", "synced effortLevel is preserved when only model is denied");
  } finally {
    rmSync(tmpManaged, { recursive: true, force: true });
  }
});
