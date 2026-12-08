// Declarative keyboard shortcut registry shared by the help overlay (shortcuts.js) and every keydown handler so the
// displayed list and the handled keys cannot drift. Leaf module with no import-time DOM side effects.
import { isMac, typing } from "./browser.js";
import { kinds } from "./review.js";

const noteKinds = Object.values(kinds);

/** Each shortcut the client handles, in the order the ? overlay lists them. */
export const shortcuts = [
  { id: "help", keys: ["?"], mod: "none", selector: null, what: "Show these shortcuts" },
  { id: "filter", keys: ["/"], mod: "none", selector: "#filter", what: "Filter threads" },
  { id: "switcher", keys: ["k"], caseInsensitive: true, mod: "platform", allowTyping: true, allowDialog: true, selector: "#switcher", what: "Go to a thread" },
  { id: "start", keys: ["n"], mod: "none", selector: "#start-dialog", what: "Start a thread" },
  { id: "submit", keys: ["Enter"], mod: "metaOrCtrl", allowTyping: true, allowDialog: true, selector: "#prompt, #start, #project", what: "Send the message, or the open form" },
  { id: "queue", keys: ["Enter"], mod: "alt", allowTyping: true, allowDialog: true, selector: "#queue", what: "Queue the message after the run" },
  { id: "tabs", keys: ["ArrowLeft", "ArrowRight", "Home", "End"], mod: "none", allowTyping: true, allowDialog: true, selector: '[role="tablist"]', what: "Move between tabs, or to the first or the last" },
  { id: "stepFile", keys: ["[", "]"], mod: "none", selector: "#file-view", what: "In a diff, open the previous or the next changed file" },
  { id: "diffMove", keys: ["j", "k", "ArrowDown", "ArrowUp"], shownKeys: ["j", "k"], caseInsensitive: true, mod: "none", allowTyping: true, allowDialog: true, selector: "#file-view", what: "In a diff, move through its lines, with Shift to select them" },
  { id: "diffNote", keys: noteKinds.map((k) => k.key), caseInsensitive: true, mod: "none", allowTyping: true, allowDialog: true, selector: "#file-view", what: `In a diff, note the selected lines: ${noteKinds.map((k) => k.label.toLowerCase()).join(", ")}` },
  { id: "escape", keys: ["Escape"], mod: "any", allowTyping: true, allowDialog: true, selector: null, what: "Close a dialog, a panel or a preview" },
];

export const shortcutsById = Object.fromEntries(shortcuts.map((entry) => [entry.id, entry]));

const keyLabels = { ArrowLeft: "←", ArrowRight: "→", Enter: "↵", Escape: "Esc" };
const labelFor = (key) => keyLabels[key] ?? (key.length === 1 ? key.toUpperCase() : key);

/** The keycap labels the help overlay displays for `entry` on `mac`. */
export function displayKeys(entry, mac = isMac()) {
  const mod = mac ? "⌘" : "Ctrl";
  const alt = mac ? "⌥" : "Alt";
  const prefix = entry.mod === "platform" || entry.mod === "metaOrCtrl" ? [mod] : entry.mod === "alt" ? [alt] : [];
  return [...prefix, ...(entry.shownKeys ?? entry.keys).map(labelFor)];
}

function matchesMod(mod, event, mac) {
  switch (mod) {
    case "none": return !event.metaKey && !event.ctrlKey && !event.altKey;
    case "platform": return (mac ? Boolean(event.metaKey) : Boolean(event.ctrlKey)) && !event.altKey && !event.shiftKey;
    case "metaOrCtrl": return Boolean(event.metaKey || event.ctrlKey);
    case "alt": return Boolean(event.altKey);
    case "any": return true;
    default: return false;
  }
}

/**
 * Returns the matched key from shortcut `id` when `event` satisfies its declared keys, modifier policy, typing guard,
 * and open-dialog guard, or null otherwise.
 */
export function shortcutKey(id, event, { mac = isMac(), doc = globalThis.document } = {}) {
  const entry = shortcutsById[id];
  if (entry === undefined || !matchesMod(entry.mod, event, mac)) return null;
  const raw = event.key;
  if (typeof raw !== "string") return null;
  const key = entry.caseInsensitive && raw.length === 1 ? raw.toLowerCase() : raw;
  if (!entry.keys.includes(key)) return null;
  if (!entry.allowTyping && typing(event.target)) return null;
  if (!entry.allowDialog && doc?.querySelector("dialog[open]") !== null) return null;
  return key;
}

/** Whether `event` triggers shortcut `id`. */
export const matchesShortcut = (id, event, opts) => shortcutKey(id, event, opts) !== null;
