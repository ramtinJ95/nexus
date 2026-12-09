import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultClaudeModel } from "../../protocol/models.ts";

class FakeElement {
  constructor(props = {}) {
    Object.assign(this, { dataset: {}, hidden: false, disabled: false, textContent: "", placeholder: "", value: "" }, props);
  }
  matches() { return false; }
}
class FakeInput extends FakeElement {}

const docListeners = new Map();
Object.assign(globalThis, {
  Element: FakeElement,
  HTMLInputElement: FakeInput,
  HTMLImageElement: class extends FakeElement {},
  EventSource: { OPEN: 1, CLOSED: 2 },
  location: { href: "http://nexus.test/", pathname: "/", search: "", reload() {}, assign() {} },
  history: { replaceState() {} },
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  matchMedia: () => ({ matches: false, addEventListener() {} }),
  addEventListener() {},
  document: {
    documentElement: new FakeElement(),
    body: new FakeElement(),
    activeElement: null,
    getElementById: () => null,
    querySelector: (s) => s === "main" ? new FakeElement({ dataset: { pollMs: "60000" } }) : null,
    querySelectorAll: () => [],
    createElement: (tag) => new FakeElement({ tag }),
    addEventListener: (type, fn) => docListeners.set(type, [...docListeners.get(type) ?? [], fn]),
  },
});

await import("./dialogs.js");

test("switching the start dialog between Claude Code and Another agent toggles the Claude-only hints and model placeholder", () => {
  const agentFields = new FakeElement({ hidden: true, disabled: true });
  const claudeFields = new FakeElement({ hidden: false });
  const harnessFields = new FakeElement({ hidden: true });
  const titleLabel = new FakeElement({ textContent: "Title (optional)" });
  const claudePromptHint = new FakeElement({ dataset: { workerHint: "claude" }, hidden: false });
  const agentPromptHint = new FakeElement({ dataset: { workerHint: "agent" }, hidden: true });
  const claudeModelHint = new FakeElement({ dataset: { workerHint: "claude" }, hidden: false });
  const agentModelHint = new FakeElement({ dataset: { workerHint: "agent" }, hidden: true });
  const hints = [claudePromptHint, agentPromptHint, claudeModelHint, agentModelHint];

  const worker = { value: "claude" };
  const claude = new FakeElement({ placeholder: "What should Claude do?" });
  const model = new FakeElement({ placeholder: defaultClaudeModel });
  const planning = new FakeElement({ disabled: true });
  const title = new FakeElement({ required: false, placeholder: "The prompt's first line" });

  const form = {
    elements: { worker, claude, model, planning, title },
    matches: (s) => s === "#start",
    querySelector: (s) => ({
      "#start-agent-fields": agentFields,
      "#start-claude-fields": claudeFields,
      "#start-harness-fields": harnessFields,
      "#start-title-label": titleLabel,
    })[s] ?? null,
    querySelectorAll: (s) => s === "[data-worker-hint]" ? hints : [],
  };

  const pick = (value) => {
    worker.value = value;
    const radio = new FakeInput({ name: "worker", value, form });
    for (const fn of docListeners.get("change") ?? []) fn({ target: radio });
  };

  pick("agent");
  assert.equal(agentFields.hidden, false);
  assert.equal(agentFields.disabled, false);
  assert.equal(claudeFields.hidden, false);
  assert.equal(claudePromptHint.hidden, true, "Claude prefix hint hides for Another agent");
  assert.equal(claudeModelHint.hidden, true, "Claude default model hint hides for Another agent");
  assert.equal(agentPromptHint.hidden, false, "Another agent prompt hint shows");
  assert.equal(agentModelHint.hidden, false, "Another agent model hint shows");
  assert.equal(model.placeholder, "The agent's default");
  assert.equal(claude.placeholder, "What should the agent do?");

  pick("claude");
  assert.equal(agentFields.hidden, true);
  assert.equal(agentFields.disabled, true);
  assert.equal(claudePromptHint.hidden, false, "Claude prefix hint shows again for Claude Code");
  assert.equal(claudeModelHint.hidden, false, "Claude default model hint shows again for Claude Code");
  assert.equal(agentPromptHint.hidden, true);
  assert.equal(agentModelHint.hidden, true);
  assert.equal(model.placeholder, defaultClaudeModel);
  assert.equal(claude.placeholder, "What should Claude do?");
});
