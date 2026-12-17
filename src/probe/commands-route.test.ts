import { test } from "node:test";
import assert from "node:assert/strict";
import type { PylonId } from "../foundation/ids.ts";
import type { PylonCommand } from "../protocol/commands.ts";
import { createCommands } from "./commands-route.ts";
import type { ProbeDeps } from "./run.ts";

test("an open-session that resumes a session runs under that session's lock, as a send to it does, so the two never start it twice", async () => {
  const locked: string[][] = [];
  const deps = {
    sessionLocks: () => (sessions: readonly string[]) => { locked.push([...sessions]); return Promise.reject(new Error("held")); },
    initialLaunches: { claim: () => undefined },
  } as unknown as ProbeDeps;
  const run = createCommands(deps, () => {});
  const pylon = "pylon-1" as PylonId;
  const commands: PylonCommand[] = [
    { kind: "open-session", harness: "claude-code", title: "Claude worker", resume: "s1" },
    { kind: "send-worker", session: "s1", text: "go on" },
  ];
  for (const command of commands) await assert.rejects(run(pylon, command), /held/);
  assert.deepEqual(locked, [["s1"], ["s1"]]);
});
