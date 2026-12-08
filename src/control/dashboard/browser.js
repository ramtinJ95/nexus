// Small browser environment helpers shared across dashboard modules, with no import-time side effects.

/** Whether the browser runs on an Apple platform (Mac, iPhone, iPad), where ⌘ is the shortcut modifier. */
export const isMac = (nav = globalThis.navigator) => /^(Mac|iP)/.test(nav?.platform ?? "");

/** Whether the page is visible and its window holds focus. */
export const focused = (doc = globalThis.document) => doc.visibilityState === "visible" && doc.hasFocus();

/** Whether `el` is an editable field where bare-key shortcuts should stay text. */
export function typing(el) {
  if (el == null) return false;
  const { HTMLInputElement, HTMLTextAreaElement, HTMLSelectElement, Element } = globalThis;
  if ((HTMLInputElement && el instanceof HTMLInputElement)
    || (HTMLTextAreaElement && el instanceof HTMLTextAreaElement)
    || (HTMLSelectElement && el instanceof HTMLSelectElement)) return true;
  if (typeof el.isContentEditable === "boolean") return el.isContentEditable;
  if (Element && el instanceof Element && typeof el.closest === "function") {
    if (el.closest("input, textarea, select") !== null) return true;
    const editable = el.closest("[contenteditable]");
    return editable !== null && editable.getAttribute?.("contenteditable") !== "false";
  }
  return false;
}

/**
 * Polls `step(expired)` every `intervalMs` until it returns `{ done: true, value }` or throws. `expired()` reports
 * whether `timeoutMs` has passed since the wait began, so each caller decides when to give up.
 */
export async function waitForState(
  step,
  {
    timeoutMs = 120_000,
    intervalMs = 1_000,
    now = Date.now,
    wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = {},
) {
  const deadline = now() + timeoutMs;
  const expired = () => now() >= deadline;
  for (;;) {
    const result = await step(expired);
    if (result.done) return result.value;
    await wait(intervalMs);
  }
}
