import { test } from "node:test";
import assert from "node:assert/strict";
import { claudeProjects } from "../../images/pylon/nexus-contract.ts";
import { defaultClaudeModel } from "../protocol/models.ts";
import { harnessDefinitionsSchema } from "../protocol/agent-kinds.ts";
import { harnesses, withBuiltIns } from "../protocol/harnesses.ts";
import { failedText } from "./wording.ts";
import { indefinite, textSha256, transcriptIn, typedForm, workerDriverFor } from "./worker-driver.ts";
import { cut, textLimits } from "./claude-transcript.ts";

test("terminal and acp drivers expose display names, default models, and wire commands per harness", () => {
  const claude = workerDriverFor("claude-code", harnesses);
  assert.equal(claude.kind, "terminal");
  assert.equal(claude.displayName, "Claude Code");
  assert.equal(claude.shortName, "Claude");
  assert.equal(claude.defaultModel, defaultClaudeModel);
  assert.equal(claude.modelFor(undefined), defaultClaudeModel);
  assert.equal(claude.modelFor(null), defaultClaudeModel);
  assert.equal(claude.modelFor("claude-sonnet-5-5"), "claude-sonnet-5-5");
  assert.equal(claude.enforcesManagedModels, true);
  assert.equal(claude.supportsEffort, true);
  assert.equal(claude.checksFirstPromptAsTyped, false);
  assert.equal(claude.hasTerminalInput, true);
  assert.equal(claude.supportsWaitingAsks, true);
  assert.equal(claude.supportsInitialSession, true);
  assert.deepEqual(claude.harnessField, {});
  assert.deepEqual(claude.initialSession({ title: "Fix bug", session: "s-1", prompt: "go", model: null }), {
    harness: "claude-code", title: "Fix bug", resume: "s-1", prompt: "go", model: defaultClaudeModel,
  });
  assert.deepEqual(claude.launchCommand({ title: "Fix bug", session: "s-1", prompt: "go", model: null }), {
    kind: "open-session", harness: "claude-code", title: "Fix bug", resume: "s-1", prompt: "go", model: defaultClaudeModel,
  });
  assert.deepEqual(claude.sendCommand({ session: "s-1", text: "hi", requestId: "r1", model: null }), {
    kind: "send-worker", session: "s-1", text: "hi", requestId: "r1",
  });
  assert.deepEqual(claude.interruptCommand("s-1"), { kind: "interrupt-worker", session: "s-1" });

  const agy = workerDriverFor("antigravity", harnesses);
  assert.equal(agy.kind, "acp");
  assert.equal(agy.displayName, "Antigravity");
  assert.equal(agy.shortName, "Antigravity");
  assert.equal(agy.defaultModel, null);
  assert.equal(agy.modelFor(undefined), null);
  assert.equal(agy.modelFor("gemini-3"), "gemini-3");
  assert.equal(agy.enforcesManagedModels, false);
  assert.equal(agy.supportsEffort, false);
  assert.equal(agy.checksFirstPromptAsTyped, true);
  assert.equal(agy.hasTerminalInput, false);
  assert.equal(agy.supportsWaitingAsks, false);
  assert.equal(agy.supportsInitialSession, false);
  assert.equal(agy.initialSession({ title: "Fix bug", session: "s-1", prompt: "go", model: null }), undefined);
  assert.deepEqual(agy.harnessField, { harness: "antigravity" });
  assert.deepEqual(agy.launchCommand({ title: "Fix bug", session: "s-1", prompt: "go", model: null }), {
    kind: "send-worker", harness: "antigravity", session: "s-1", text: "go", requestId: "launch:s-1",
  });
  assert.deepEqual(agy.sendCommand({
    session: "s-1", text: "hi", requestId: "r1", model: null,
    handoff: { session: "s-1", conversation: { harness: "antigravity", session: "orig-1", files: [{ path: "conversations/orig-1.db" }] } },
  }), {
    kind: "send-worker", harness: "antigravity", session: "s-1", text: "hi", requestId: "r1", load: "orig-1",
  });
  assert.deepEqual(agy.interruptCommand("s-1"), { kind: "interrupt-worker", session: "s-1", harness: "antigravity" });

  const extra = harnessDefinitionsSchema.parse({
    "custom-acp": { label: "Custom ACP", session: { command: "node" }, install: { kind: "none" }, worker: { driver: "acp", argv: ["node", "custom.mjs"] } },
  });
  const custom = workerDriverFor("custom-acp", withBuiltIns(extra));
  assert.equal(custom.kind, "acp");
  assert.equal(custom.displayName, "Custom ACP");
  assert.equal(custom.shortName, "Custom ACP");
  assert.deepEqual(custom.handoff.askedAgent, ["node", "custom.mjs"]);
});

test("drivers provide per-harness prompt hash forms, handoff hooks, and imported usage locators", () => {
  const longText = "x".repeat(5_000);
  assert.equal(workerDriverFor("claude-code", harnesses).promptHashForm("s-1", longText), typedForm("s-1", longText));
  assert.equal(workerDriverFor("antigravity", harnesses).promptHashForm("s-1", longText), cut(longText, textLimits.prompt));
  assert.equal(textSha256("abc").length, 64);

  assert.deepEqual(workerDriverFor("claude-code", harnesses).handoff.placeFiles?.("s-1"), [transcriptIn(claudeProjects, "s-1")]);
  assert.equal(workerDriverFor("claude-code", harnesses).handoff.seedsTranscript, true);
  assert.equal(workerDriverFor("codex", harnesses).handoff.seedsTranscript, false);
  assert.ok(workerDriverFor("codex", harnesses).handoff.rewriteScript.includes("model_provider"));
  assert.equal(workerDriverFor("antigravity", harnesses).handoff.rewriteScript, "");

  const logs = { claude: "/c", pi: "/p" };
  assert.equal(
    workerDriverFor("claude-code", harnesses).importedUsageFile({ session: "s-1", conversation: { harness: "claude-code", session: "orig", files: [{ path: "projects/x/orig.jsonl" }] } }, logs),
    transcriptIn("/c", "s-1"),
  );
  assert.equal(
    workerDriverFor("pi", harnesses).importedUsageFile({ session: "s-1", conversation: { harness: "pi", session: "orig", files: [{ path: "agent/sessions/dir/2026_orig.jsonl" }] } }, logs),
    "/p/dir/2026_orig.jsonl",
  );
  assert.equal(
    workerDriverFor("antigravity", harnesses).importedUsageFile({ session: "s-1", conversation: { harness: "antigravity", session: "orig", files: [{ path: "conversations/orig.db" }] } }, logs),
    undefined,
  );
});

test("failedText and indefinite article use the worker's display name", () => {
  assert.equal(indefinite("Claude"), "a");
  assert.equal(indefinite("Antigravity"), "an");
  assert.equal(
    failedText({ pylon: { failed: null } as never, worker: { harness: "antigravity", model: null, state: "failed", session: null, message: "bridge exited" } }, harnesses),
    "The Antigravity worker failed: bridge exited",
  );
  assert.equal(
    failedText({ pylon: { failed: null } as never, worker: { harness: "claude-code", model: defaultClaudeModel, state: "failed", session: null, message: "launch failed" } }, harnesses),
    "The Claude worker failed: launch failed",
  );
  const custom = withBuiltIns(harnessDefinitionsSchema.parse({
    "custom-acp": { label: "Custom ACP", session: { command: "node" }, install: { kind: "none" }, worker: { driver: "acp", argv: ["node", "custom.mjs"] } },
  }));
  assert.equal(
    failedText({ pylon: { failed: null } as never, worker: { harness: "custom-acp", model: null, state: "failed", session: null, message: "bridge exited" } }, custom),
    "The Custom ACP worker failed: bridge exited",
  );
});
