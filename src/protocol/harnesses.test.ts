import assert from "node:assert/strict";
import { test } from "node:test";
import { harnesses, harnessIds, takesOf, type HarnessDefinition } from "./harnesses.ts";
import { chatgptTokenGrant, claudeGrants } from "./secret-grants.ts";

/**
 * The data fields of each built-in as it was before the definitions: its `agentKinds` entry, then its launcher row's
 * fields that are not functions. A launcher's `login` is a sign-in script, which stays code in launchers.ts.
 */
const before = {
  "claude-code": {
    label: "Claude Code", activity: "hooks", "takes.resume": true, "takes.prompt": true, "takes.model": true,
    "signIn.grants": claudeGrants, "signIn.held": false, shared: true,
    kind: "claude", flags: ["--permission-mode", "bypassPermissions"], modelFlag: "--model", sessionFlags: ["--session-id", "--resume"],
    sessionLabel: "claude.session_id", oneTerminal: true,
  },
  pi: {
    label: "pi", activity: "herdr", "takes.resume": true, "takes.prompt": false, "takes.model": false,
    "signIn.grants": [chatgptTokenGrant], "signIn.held": true, shared: false,
    kind: "pi", flags: [], sessionFlags: ["--session"], sessionLabel: "pi.session_file", oneTerminal: false,
  },
  codex: {
    label: "Codex", activity: "herdr", "takes.resume": true, "takes.prompt": false, "takes.model": false,
    "signIn.grants": [chatgptTokenGrant], "signIn.held": true, shared: true,
    kind: "codex", flags: ["--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust"], sessionFlags: ["resume"],
    sessionLabel: "codex.session_id", oneTerminal: true,
  },
  shell: { label: "Shell", activity: "herdr", "takes.resume": false, "takes.prompt": false, "takes.model": false, shared: true },
};

/** Where each of those fields lives in a definition. */
const places: Record<string, (d: HarnessDefinition) => unknown> = {
  label: (d) => d.label,
  activity: (d) => d.activity,
  "takes.resume": (d) => takesOf(d).resume,
  "takes.prompt": (d) => takesOf(d).prompt,
  "takes.model": (d) => takesOf(d).model,
  "signIn.grants": (d) => d.signIn?.grants,
  "signIn.held": (d) => d.signIn?.held,
  shared: (d) => d.shared,
  kind: (d) => d.session?.command,
  flags: (d) => d.session?.flags,
  modelFlag: (d) => d.session?.modelFlag,
  sessionFlags: (d) => d.session?.sessionFlags,
  sessionLabel: (d) => d.session?.sessionLabel,
  oneTerminal: (d) => d.session?.oneTerminal,
};

test("every data field a built-in had has a place in its definition, with the same value", () => {
  for (const [harness, fields] of Object.entries(before)) {
    assert.ok(harnessIds.includes(harness as keyof typeof before), `${harness} has a definition`);
    for (const [field, value] of Object.entries(fields)) {
      const place = places[field];
      assert.ok(place !== undefined, `${harness}.${field} has no place in a definition`);
      assert.deepEqual(place(harnesses[harness as keyof typeof before]), value, `${harness}.${field}`);
    }
  }
});
