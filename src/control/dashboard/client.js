// The dashboard client. Pages are rendered on the server. This file sends actions, messages and new projects
// to the JSON API, records a visit as human activity, opens the start and new-project dialogs and the phone's panels,
// and polls the page to swap in each `data-live` region that changed. A thread page also follows its stream, which
// sends the conversation region as the run streams, and reads its checkout's changes into the inspector, opening
// each changed file's diff as a tab beside the conversation.
import { coordinator } from "./notifications.js";
import { api } from "./request.js";
import { afterRefresh, chunk, el, end, follow, main, pollMs, recordVisit, refreshAfter, refreshNow, stream, tick, toggled } from "./page.js";
import { pickPane, setOpen } from "./nav.js";
import { applyFilter, listRows } from "./find.js";
import { dialog, openProject, openStart, projectDialog } from "./dialogs.js";
import { canRead, changesPane, checkout, factsNow } from "./checkout.js";
import { changesUnreadable, readChanges } from "./changes-tree.js";
import { activeTab, followHash, onTabChange, renderTabs } from "./tab-bar.js";
import "./composer.js";
import "./actions.js";
import "./keys.js";
import { startRows } from "./rows.js";
import { pageModules } from "./pages.js";
import { kept, pageUrls, storageKeys } from "./contract.ts";
import { focused } from "./browser.js";
const pageModule = pageModules[main?.dataset.page];
if (pageModule !== undefined) void chunk(pageModule());
if (document.getElementById("file-view") !== null) void chunk(import("./file-view.js"));
if (document.getElementById("term-view") !== null) void chunk(import("./terminal-tab.js"));
// The head script has painted the theme, so the picker's module loads after the page's own.
void chunk(import("./theme.js")).then(({ startThemes }) => startThemes());

for (const d of document.querySelectorAll("details[id]")) if (toggled.has(d.id)) d.open = toggled.get(d.id);
applyFilter();
const savedPane = kept.read(storageKeys.pane);
if (savedPane !== null) pickPane(savedPane);
if (changesPane !== null) {
  checkout.facts = factsNow();
  renderTabs();
  if (canRead(checkout.facts)) void readChanges();
  else changesUnreadable(checkout.facts);
}
followHash();
end?.toEnd();
follow(document.getElementById("convo")?.dataset.stream);
// The nudge card's Write to it, from Needs you or from the thread's own page.
const writeTo = () => {
  if (location.hash !== "#write") return;
  document.getElementById("prompt-text")?.focus();
};
writeTo();
addEventListener("hashchange", writeTo);
if (dialog?.dataset.autoopen !== undefined) void openStart(null);
if (projectDialog?.dataset.autoopen !== undefined) openProject();
tick();
setInterval(tick, 1000);
setInterval(() => { if (document.visibilityState === "visible") void refreshNow(); }, pollMs);
recordVisit();
document.addEventListener("visibilitychange", () => {
  // The first frame on return is the region whole.
  if (document.visibilityState !== "visible") {
    stream?.close();
    return;
  }
  recordVisit();
  follow(document.getElementById("convo")?.dataset.stream);
  void refreshNow();
  askRows();
  void markSeen();
  // The visit wakes the pylon anyway, so a running one is worth reading again on return.
  if (changesPane !== null && canRead(factsNow())) void readChanges();
});

// On a phone the link is in the drawer, which a jump within the page would leave open over the inbox.
document.addEventListener("click", (event) => {
  if (event.target instanceof Element && event.target.closest(`a[href^="${pageUrls.home.needsYou()}"]`) !== null) setOpen(null);
});

const currentThread = () => pageUrls.thread.idOf(location.pathname);
// Loaded now, before the page's first poll, so it reads the newest change the page showed.
const checks = chunk(import("./health.js"));
const noChecks = () => {};
const showRow = (row, raises, quiet = false) => {
  const tab = { focused: focused(), current: currentThread(), secure: window.isSecureContext,
    permission: window.isSecureContext && "Notification" in window ? Notification.permission : "unavailable", raises, quiet, elsewhere, keep };
  return checks.then((m) => m.showRow(row, tab), noChecks);
};
// A focused tab shows its own notice, and the tab that follows the events says which tab raises a background one.
const notifications = coordinator((row) => void showRow(row, !focused() && raises(row)));
const health = (change) => void checks.then((m) => m.showHealth(change), noChecks);
const caughtUp = (hand) => void checks.then((m) => m.caughtUp(hand), noChecks);
if (pageUrls.health.pattern.test(location.pathname)) void checks.then((m) => m.markHealthSeen(), noChecks);
const permission = el("button", { type: "button", className: "btn side-add", disabled: true });
document.querySelector("aside")?.append(permission);
void checks.then((m) => m.permissionControl(permission), noChecks);
// After the button, which shortens the list it joins.
document.querySelector(".row.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
const listed = (rows, now) => {
  listRows(rows);
  return notifications(rows, now);
};
const { markSeen, askRows, raises, elsewhere, keep } = startRows({ api, notifications: listed, raise: (row, quiet) => showRow(row, true, quiet), health, caughtUp, changed: () => { if (document.visibilityState === "visible") void refreshAfter(); }, currentThread, focused, activeTab: () => activeTab });
window.addEventListener("focus", () => { void markSeen(); });
afterRefresh(() => { void markSeen(); });
onTabChange(() => { void markSeen(); });
void markSeen();
