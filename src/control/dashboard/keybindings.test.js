import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { displayKeys, matchesShortcut, shortcutKey, shortcuts, shortcutsById } from "./keybindings.js";

test("displayKeys formats platform modifiers and special key labels consistently for Mac and non-Mac", () => {
  assert.deepEqual(displayKeys(shortcutsById.switcher, true), ["⌘", "K"]);
  assert.deepEqual(displayKeys(shortcutsById.switcher, false), ["Ctrl", "K"]);
  assert.deepEqual(displayKeys(shortcutsById.submit, true), ["⌘", "↵"]);
  assert.deepEqual(displayKeys(shortcutsById.submit, false), ["Ctrl", "↵"]);
  assert.deepEqual(displayKeys(shortcutsById.queue, true), ["⌥", "↵"]);
  assert.deepEqual(displayKeys(shortcutsById.queue, false), ["Alt", "↵"]);
  assert.deepEqual(displayKeys(shortcutsById.tabs, false), ["←", "→", "Home", "End"]);
  assert.deepEqual(displayKeys(shortcutsById.diffMove, false), ["J", "K"]);
  assert.deepEqual(displayKeys(shortcutsById.diffNote, false), ["C", "Q", "S", "R"]);
  assert.deepEqual(displayKeys(shortcutsById.escape, false), ["Esc"]);
});

test("matchesShortcut and shortcutKey enforce modifiers, typing guard, and open-dialog guard from the registry", () => {
  const closedDoc = { querySelector: () => null };
  const openDoc = { querySelector: (s) => s === "dialog[open]" ? {} : null };
  const body = {};
  const editable = { isContentEditable: true };

  assert.equal(matchesShortcut("filter", { key: "/", target: body }, { doc: closedDoc }), true);
  assert.equal(matchesShortcut("filter", { key: "/", target: editable }, { doc: closedDoc }), false, "blocked while typing");
  assert.equal(matchesShortcut("filter", { key: "/", target: body }, { doc: openDoc }), false, "blocked over an open dialog");
  assert.equal(matchesShortcut("filter", { key: "/", ctrlKey: true, target: body }, { doc: closedDoc }), false, "modified key rejected");

  assert.equal(matchesShortcut("switcher", { key: "k", metaKey: true, target: editable }, { mac: true, doc: openDoc }), true);
  assert.equal(matchesShortcut("switcher", { key: "k", ctrlKey: true, target: editable }, { mac: true, doc: openDoc }), false);
  assert.equal(matchesShortcut("switcher", { key: "K", ctrlKey: true, target: editable }, { mac: false, doc: openDoc }), true);
  assert.equal(matchesShortcut("switcher", { key: "k", ctrlKey: true, shiftKey: true, target: body }, { mac: false, doc: closedDoc }), false);

  assert.equal(matchesShortcut("start", { key: "n", target: body }, { doc: closedDoc }), true);
  assert.equal(matchesShortcut("start", { key: "N", target: body }, { doc: closedDoc }), false);

  assert.equal(shortcutKey("stepFile", { key: "[", target: body }, { doc: closedDoc }), "[");
  assert.equal(shortcutKey("stepFile", { key: "]", target: editable }, { doc: closedDoc }), null);

  assert.equal(shortcutKey("diffMove", { key: "J", shiftKey: true, target: body }, { doc: closedDoc }), "j");
  assert.equal(shortcutKey("diffMove", { key: "ArrowUp", target: body }, { doc: closedDoc }), "ArrowUp");
  assert.equal(shortcutKey("diffNote", { key: "C", target: body }, { doc: closedDoc }), "c");
});

test("every shortcut in the registry is handled by a keydown module, and every handled ID is in the registry", () => {
  const files = ["keys.js", "find.js", "dialogs.js", "file-view.js", "review-notes.js", "home.js"];
  const referenced = new Set();
  for (const file of files) {
    const src = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
    for (const [, id] of src.matchAll(/(?:matchesShortcut|shortcutKey)\("(\w+)"/g)) referenced.add(id);
  }
  assert.deepEqual([...referenced].sort(), shortcuts.map((s) => s.id).sort());
});
