import assert from "node:assert/strict";
import { test } from "node:test";
import { agyLogin, defaultWorkerHarness, harnesses, harnessIds, harnessLogins, skillFolders, takesOf, workerHarness } from "./harnesses.ts";
import { chatgptCodexTokenGrant, chatgptTokenGrant, claudeGrants, ownerGrants, signInFlows, tokenChecks } from "./secret-grants.ts";
import { loginNames, personLoginKinds, tokenKinds } from "../util/logins.ts";

test("each built-in harness launches with these flags, reports activity this way, and signs in with these grants", () => {
  for (const id of ["claude-code", "pi", "codex", "shell"] as const) assert.ok(harnessIds.includes(id), `${id} has a definition`);

  const claude = harnesses["claude-code"];
  assert.deepEqual(
    {
      label: claude.label, activity: claude.activity,
      takes: { resume: takesOf(claude).resume, prompt: takesOf(claude).prompt, model: takesOf(claude).model },
      signIn: { grants: claude.signIn?.grants, held: claude.signIn?.held }, shared: claude.shared,
      session: {
        command: claude.session?.command, flags: claude.session?.flags, modelFlag: claude.session?.modelFlag,
        sessionFlags: claude.session?.sessionFlags, sessionLabel: claude.session?.sessionLabel, oneTerminal: claude.session?.oneTerminal,
      },
    },
    {
      label: "Claude Code", activity: "hooks",
      takes: { resume: true, prompt: true, model: true },
      signIn: { grants: claudeGrants, held: false }, shared: true,
      session: {
        command: "claude", flags: ["--permission-mode", "bypassPermissions"], modelFlag: "--model",
        sessionFlags: ["--session-id", "--resume"], sessionLabel: "claude.session_id", oneTerminal: true,
      },
    },
  );

  const pi = harnesses.pi;
  assert.deepEqual(
    {
      label: pi.label, activity: pi.activity,
      takes: { resume: takesOf(pi).resume, prompt: takesOf(pi).prompt, model: takesOf(pi).model },
      signIn: { grants: pi.signIn?.grants, held: pi.signIn?.held }, shared: pi.shared,
      session: {
        command: pi.session?.command, flags: pi.session?.flags,
        sessionFlags: pi.session?.sessionFlags, sessionLabel: pi.session?.sessionLabel, oneTerminal: pi.session?.oneTerminal,
      },
    },
    {
      label: "pi", activity: "herdr",
      takes: { resume: true, prompt: false, model: false },
      signIn: { grants: [chatgptTokenGrant, chatgptCodexTokenGrant], held: true }, shared: false,
      session: {
        command: "pi", flags: [],
        sessionFlags: ["--session"], sessionLabel: "pi.session_file", oneTerminal: false,
      },
    },
  );

  const codex = harnesses.codex;
  assert.deepEqual(
    {
      label: codex.label, activity: codex.activity,
      takes: { resume: takesOf(codex).resume, prompt: takesOf(codex).prompt, model: takesOf(codex).model },
      signIn: { grants: codex.signIn?.grants, held: codex.signIn?.held }, shared: codex.shared,
      session: {
        command: codex.session?.command, flags: codex.session?.flags,
        sessionFlags: codex.session?.sessionFlags, sessionLabel: codex.session?.sessionLabel, oneTerminal: codex.session?.oneTerminal,
      },
    },
    {
      label: "Codex", activity: "herdr",
      takes: { resume: true, prompt: false, model: false },
      signIn: { grants: [chatgptTokenGrant], held: true }, shared: true,
      session: {
        command: "codex", flags: ["--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust"],
        sessionFlags: ["resume"], sessionLabel: "codex.session_id", oneTerminal: true,
      },
    },
  );

  const shell = harnesses.shell;
  assert.deepEqual(
    {
      label: shell.label, activity: shell.activity,
      takes: { resume: takesOf(shell).resume, prompt: takesOf(shell).prompt, model: takesOf(shell).model },
      shared: shell.shared,
    },
    {
      label: "Shell", activity: "herdr",
      takes: { resume: false, prompt: false, model: false },
      shared: true,
    },
  );
});

test("harnesses declare per-harness skill folders, login commands, and credential files", () => {
  assert.deepEqual(skillFolders, {
    "claude-code": { read: [".claude/skills"], pylon: ".claude/skills" },
    codex: { read: [".codex/skills", ".agents/skills"], pylon: ".agents/skills" },
  });
  assert.equal(harnesses.antigravity.signIn.loginCommand, agyLogin);
  assert.equal(harnesses.pi.signIn.credentialFile, ".pi/agent/auth.json");
  assert.equal(harnesses.codex.signIn.credentialFile, ".codex/config.toml");
  assert.equal(harnesses.antigravity.signIn.credentialFile, ".gemini/antigravity-cli/antigravity-oauth-token");
  assert.ok(harnesses.pi.signIn.loginCommand.length > 0);
  assert.ok(harnesses.codex.signIn.loginCommand.length > 0);
});

test("sign-in taxonomy derives PersonLoginKind, TokenKind, SignInFlow, HarnessLogin, ownerGrants and tokenChecks consistently", () => {
  assert.deepEqual(personLoginKinds, ["claude", "github", "chatgpt"]);
  assert.deepEqual(tokenKinds, ["claude", "github"]);
  assert.deepEqual(signInFlows, ["claude", "chatgpt", "chatgpt-codex", "antigravity"]);
  assert.deepEqual(harnessLogins, ["claude", "chatgpt"]);
  assert.deepEqual(Object.keys(ownerGrants), personLoginKinds);
  assert.deepEqual(Object.keys(loginNames), personLoginKinds);
  assert.deepEqual(Object.keys(tokenChecks), tokenKinds);
});

test("workerHarness defaults omitted or null harness to defaultWorkerHarness and preserves given IDs", () => {
  assert.equal(defaultWorkerHarness, "claude-code");
  assert.equal(workerHarness(), "claude-code");
  assert.equal(workerHarness(undefined), "claude-code");
  assert.equal(workerHarness(null), "claude-code");
  assert.equal(workerHarness("codex"), "codex");
});
