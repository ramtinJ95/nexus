// Small browser environment helpers shared across dashboard modules, with no import-time side effects.

/** Whether the browser runs on an Apple platform (Mac, iPhone, iPad), where ⌘ is the shortcut modifier. */
export const isMac = (nav = globalThis.navigator) => /^(Mac|iP)/.test(nav?.platform ?? "");

/** Whether the page is visible and its window holds focus. */
export const focused = (doc = globalThis.document) => doc.visibilityState === "visible" && doc.hasFocus();

/** Whether `el` is an editable field where bare-key shortcuts should stay text. */
export function typing(el) {
  if (el == null) return false;
  if (el.isContentEditable === true) return true;
  const { HTMLInputElement, HTMLTextAreaElement, HTMLSelectElement, Element } = globalThis;
  if ((HTMLInputElement && el instanceof HTMLInputElement)
    || (HTMLTextAreaElement && el instanceof HTMLTextAreaElement)
    || (HTMLSelectElement && el instanceof HTMLSelectElement)) return true;
  return Boolean(Element && el instanceof Element && typeof el.closest === "function" && el.closest("input, textarea, select, [contenteditable]") !== null);
}

/**
 * Polls `step(expired)` every `intervalMs` until it returns `{ done: true, value }` or `timeoutMs` has passed since
 * the wait began. When the deadline is reached after a `{ done: false, value }` step, calls `onTimeout(value)` if
 * provided, or returns `undefined`.
 */
export async function waitForState(
  step,
  {
    timeoutMs = 120_000,
    intervalMs = 1_000,
    now = Date.now,
    wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    onTimeout = () => undefined,
  } = {},
) {
  const deadline = now() + timeoutMs;
  const expired = () => now() >= deadline;
  for (;;) {
    const result = await step(expired);
    if (result.done) return result.value;
    if (expired()) return onTimeout(result.value);
    await wait(intervalMs);
  }
}
