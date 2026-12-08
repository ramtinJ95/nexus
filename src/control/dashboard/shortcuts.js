// The overlay that ? opens, which lists the shortcuts this page has. keys.js loads it on the first press.
import { isMac } from "./browser.js";
import { displayKeys, shortcuts } from "./keybindings.js";
import { el } from "./page.js";

const has = (selector) => selector === null || document.querySelector(selector) !== null;

export function showKeys() {
  const mac = isMac();
  document.getElementById("keys-list").replaceChildren(...shortcuts.filter((s) => has(s.selector)).flatMap((s) => [
    el("dt", {}, ...displayKeys(s, mac).map((key) => el("kbd", { textContent: key }))),
    el("dd", { textContent: s.what }),
  ]));
  document.getElementById("keys").showModal();
}
