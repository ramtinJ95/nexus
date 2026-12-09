/**
 * What the probe makes of each launch src/control/launch-plan.snapshot.json records, as launch-plan.snapshot.json here
 * records it: each spawn's initialSession and each open-session command goes to the probe's own initial launches and
 * commands, over a fake guest and a fake Herdr Core, which record the terminal.run each makes. The seed runs for real
 * against a settings.json in a temporary home, once as the person synced one and once with none, with the launch's
 * pylon.json and the repository's managed settings, which an install without claudeManagedSettingsFile holds.
 * NEXUS_UPDATE_LAUNCH_PLAN=1 rewrites the snapshot, after the control plane's.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInitialLaunches, type ProbeDeps } from "../run.ts";
import { createCommands } from "../commands-route.ts";
import { createClaudeSessionLocks } from "./session-wake.ts";
import { seedClaudeState } from "./launchers.ts";
import { fakeCore, fakeGuest, type ExecReply } from "../../test-support/fake-guest.ts";
import type { VmBackend } from "../../backends/backend.ts";
import type { InitialSession } from "../../protocol/jobs.ts";
import type { PylonCommand } from "../../protocol/commands.ts";
import type { PylonId } from "../../foundation/ids.ts";
import { checkoutDir, claudeManagedSettings, claudeProjects, pylonInfoFile } from "../../../images/pylon/nexus-contract.ts";
import { managedSettingsPath, pylonRecipeDir } from "../../image/recipe.ts";

const snapshotFile = join(import.meta.dirname, "launch-plan.snapshot.json");
const updating = process.env["NEXUS_UPDATE_LAUNCH_PLAN"] === "1";
const plans = JSON.parse(readFileSync(join(import.meta.dirname, "../../control/launch-plan.snapshot.json"), "utf8")) as Record<string, Plan>;

/** The parts of a recorded launch this test reads. A refused start, reviewer or second reviewer has none. */
interface Launch { "pylon.json"?: unknown; initialSession?: InitialSession | null; "open-session"?: readonly Extract<PylonCommand, { kind: "open-session" }>[] }
type Plan = Launch & { reviewer?: Launch | null; secondReviewer?: Launch | null };
const anyPylonId = "pylon-th-000000000001" as PylonId;

/** The settings.json a person synced, which each seed runs on, and on none. */
const synced = { model: "claude-sonnet-5-5", effortLevel: "medium", theme: "light" };

/** The seed's effect by its argv and the pylon.json it reads, which many launches share, so each seed runs once. */
const seeds = new Map<string, { synced: unknown; unsynced: unknown }>();

/** What the seed leaves in ~/.claude/settings.json, run for real as `argv` asks, in a home that holds `settings` and `info` as pylon.json. */
function seeded(argv: readonly string[], info: unknown, settings: object | null): unknown {
  const home = mkdtempSync(join(tmpdir(), "nexus-launch-plan-home-"));
  try {
    const checkout = join(home, "workspace/repo");
    mkdirSync(checkout, { recursive: true });
    mkdirSync(join(home, ".claude"));
    if (settings !== null) writeFileSync(join(home, ".claude/settings.json"), JSON.stringify(settings));
    writeFileSync(join(home, "pylon.json"), JSON.stringify(info));
    assert.deepEqual(argv.slice(3), [checkoutDir, pylonInfoFile, claudeManagedSettings]);
    execFileSync("node", ["-e", argv[2]!, checkout, join(home, "pylon.json"), join(pylonRecipeDir, managedSettingsPath)], { env: { ...process.env, HOME: home } });
    return JSON.parse(readFileSync(join(home, ".claude/settings.json"), "utf8"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** Feeds one pylon's recorded launches to the probe, and returns each terminal.run it made and what each seed left. */
async function probeLaunch(launch: Launch) {
  assert.ok(launch["pylon.json"] !== undefined, "every launch records the pylon.json its seed reads");
  const core = fakeCore();
  const seededHere: { synced: unknown; unsynced: unknown }[] = [];
  const guest = fakeGuest((argv) => core.reply(argv) ?? other(argv));
  function other(argv: readonly string[]): ExecReply {
    if (argv[0] === "node" && argv[2] === seedClaudeState) {
      const key = JSON.stringify([argv, launch["pylon.json"]]);
      if (!seeds.has(key)) seeds.set(key, { synced: seeded(argv, launch["pylon.json"], synced), unsynced: seeded(argv, launch["pylon.json"], null) });
      seededHere.push(seeds.get(key)!);
      return { exitCode: 0, output: "" };
    }
    // A new session has no transcript, and its first prompt's receipt shows up.
    if (argv[0] === "sh" && argv.at(-1) === claudeProjects) return { exitCode: 1, output: "" };
    if (argv[0] === "sh" && argv[3] === "claude-submitted") return { exitCode: 0, output: "" };
    return assert.fail(`unexpected exec ${argv.join(" ")}`);
  }
  const backend = { guest: () => guest } as Pick<VmBackend, "guest"> as VmBackend;
  const sessionLocks = createClaudeSessionLocks();
  const initialLaunches = createInitialLaunches(backend, () => {}, sessionLocks);
  const commands = createCommands({ backend, initialLaunches, sessionLocks } as Pick<ProbeDeps, "backend" | "initialLaunches" | "sessionLocks"> as ProbeDeps, () => {});
  if (launch.initialSession != null) initialLaunches.start(anyPylonId, launch.initialSession);
  const answers = [];
  for (const command of launch["open-session"] ?? []) answers.push(await commands(anyPylonId, command));
  return {
    "terminal.run": core.calls.filter((call) => call.method === "terminal.run").map((call) => call.params),
    "open-session answers": answers,
    "settings.json after the seed": seededHere,
  };
}

test("the probe launches what launch-plan.snapshot.json records for each launch the control plane recorded", async () => {
  const actual: Record<string, unknown> = { "settings.json as synced": synced };
  for (const [name, plan] of Object.entries(plans)) {
    for (const [who, launch] of [["builder", plan], ["reviewer", plan.reviewer], ["second reviewer", plan.secondReviewer]] as const) {
      if (launch == null || (launch.initialSession == null && (launch["open-session"]?.length ?? 0) === 0)) continue;
      actual[`${name}: ${who}`] = await probeLaunch(launch);
    }
  }
  if (updating) writeFileSync(snapshotFile, `${JSON.stringify(actual, null, 2)}\n`);
  const snapshot = JSON.parse(readFileSync(snapshotFile, "utf8")) as Record<string, unknown>;
  for (const name of new Set([...Object.keys(actual), ...Object.keys(snapshot)])) {
    assert.deepEqual(actual[name], snapshot[name], `${name}: the probe's launch moved. If that is meant, rerun with NEXUS_UPDATE_LAUNCH_PLAN=1 and review its diff`);
  }
});
