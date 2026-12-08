// The page's keyboard: the arrow keys move between a tab list's tabs, and ? opens the list of the page's shortcuts.
import { chunk } from "./chunk.js";
import { matchesShortcut, shortcutKey } from "./keybindings.js";

const overlay = document.getElementById("keys");
let shortcuts = null;

document.addEventListener("keydown", (event) => {
  const tabKey = shortcutKey("tabs", event);
  if (tabKey !== null) {
    const tab = event.target instanceof Element ? event.target.closest('[role="tablist"] [role="tab"]') : null;
    if (tab === null) return;
    const tabs = [...tab.closest('[role="tablist"]').querySelectorAll('[role="tab"]')].filter((t) => !t.hidden);
    const at = tabs.indexOf(tab);
    const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: tabs.length - 1 }[tabKey];
    event.preventDefault();
    tabs.at(to % tabs.length).focus();
  } else if (matchesShortcut("help", event) && overlay !== null) {
    event.preventDefault();
    shortcuts ??= chunk(import("./shortcuts.js")).catch(() => { shortcuts = null; });
    void shortcuts.then((m) => m?.showKeys());
  }
});
