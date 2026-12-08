// Dynamic-import guard for lazy chunks. A deploy replaces chunk hashes, so a failed import means this page's client is
// outdated and offers the reload that brings the current chunks. Leaf module with no import-time side effects.

let outdated = false;

/** Whether the page has already offered a reload for a newer client. */
export const isOutdated = () => outdated;

/** Says the page runs an older client than the control plane serves, as when a chunk it asked for did not load. */
export function offerReload() {
  if (outdated) return;
  outdated = true;
  const state = globalThis.document?.getElementById("refresh-state");
  if (state == null) return;
  const button = Object.assign(document.createElement("button"), {
    type: "button",
    className: "refresh-reload",
    textContent: "Reload",
    onclick: () => location.reload(),
  });
  state.replaceChildren("Dashboard updated — ", button);
}

/** A chunk loads, or the page offers the reload that brings the chunks the control plane serves now. */
export const chunk = (loading) => loading.catch((err) => {
  offerReload();
  throw err;
});
