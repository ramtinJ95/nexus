// The page core every dashboard page runs: its regions and the poll and stream that swap them, the folds the reader
// toggled, its visit, and the markup the features build. Features hook into a swap through `onSwap` and `afterSwap`.
import { agoText, clock, localTime } from "./elapsed.ts";
import { atEnd, endFollower } from "./scroll.js";
import { refusalAt, request } from "./request.js";
import { threadRoutes } from "../../contract/threads.ts";
import { toggledBy } from "./folds.js";
import { swapKeeping } from "./keep.js";
import { grow, grown, kept, storageKeys, unticked } from "./contract.ts";

export const main = document.querySelector("main");
export const pollMs = Number(main?.dataset.pollMs);
export const scroller = document.getElementById("scroll");
const jump = document.getElementById("jump-end");
export const end = scroller === null ? null : endFollower(scroller, (resized) => new ResizeObserver(resized).observe(scroller), (following) => {
  jump.hidden = following;
  if (!following) return;
  delete jump.dataset.fresh;
  jump.textContent = "Jump to latest";
});
jump?.addEventListener("click", () => end.toEnd());
/** Tells a reader who left the end that the conversation changed below them, in words as well as the accent. */
function arrived() {
  if (end === null || end.following) return;
  jump.dataset.fresh = "";
  jump.textContent = "New below, jump to latest";
}

export function showError(id, err) {
  const el = document.getElementById(id);
  if (el === null) return;
  el.textContent = err === null ? "" : err.message;
  el.hidden = err === null;
}

/**
 * Says what failed where the person acted, in the notices every view of every page shows, or clears it when `err` is
 * null. `retry`, when given, is what its Try again does.
 */
export function notify(err, retry = null) {
  const region = document.getElementById("action-error");
  if (region === null) return;
  region.hidden = err === null;
  region.replaceChildren(...(err === null ? [] : present([
    el("span", { className: "alert-text", textContent: err.message }),
    retry !== null && el("button", { type: "button", className: "btn btn-xs", textContent: "Try again", onclick: () => { notify(null); retry(); } }),
    el("button", { type: "button", className: "btn btn-xs btn-ghost", textContent: "Dismiss", onclick: () => notify(null) }),
  ])));
}

// A button without an ID, such as an answer's, a session's or a review's, is the one its data attributes name.
const dataKey = (el) => [...el.attributes].filter((a) => a.name.startsWith("data-")).map((a) => `[${a.name}="${CSS.escape(a.value)}"]`).join("");
const focusKey = (el) => el.id !== "" ? `#${CSS.escape(el.id)}`
  : el instanceof HTMLAnchorElement ? `a[href="${CSS.escape(el.getAttribute("href"))}"]`
  : el instanceof HTMLButtonElement && dataKey(el) !== "" ? `button${dataKey(el)}`
  : null;

// An action disables its button while it runs, and a disabled button can lose focus to the body, so the swap the
// action causes finds the button the person pressed here.
let pressed = null;
export function pressing(button) { pressed = button; }
/** Ends `button`'s hold, and says whether it still held it, which a later press takes over. */
export function released(button) {
  const held = pressed === button;
  if (held) pressed = null;
  return held;
}

/** Ticks the run clocks and the times ago, and puts each moment the server sent in UTC in the reader's zone. */
export function tick() {
  for (const time of document.querySelectorAll("time[data-since]")) time.textContent = clock(Date.now() - Number(time.dataset.since));
  for (const time of document.querySelectorAll("time[data-ago]")) {
    time.textContent = agoText(Date.parse(time.dateTime), Date.now());
    const title = localTime(Date.parse(time.dateTime));
    if (time.title !== title) time.title = title;
  }
  for (const time of document.querySelectorAll("time[data-local]")) time.textContent = localTime(Date.parse(time.dateTime));
  // A title rewritten under the pointer resets its tooltip, so only a new one is written.
  for (const at of document.querySelectorAll("[data-at]")) {
    const title = localTime(Number(at.dataset.at));
    if (at.title !== title) at.title = title;
  }
}

// What the server last sent for each region. Comparing against it rather than the live DOM means a tool the
// reader opened or the ticking run clock is not a change, so an unchanged region is never swapped.
const served = new Map([...document.querySelectorAll("[data-live]")].map((el) => [el.id, unticked(el.innerHTML)]));
// The conversation is swapped block by block, each compared with what the server last sent for it, so a block that did
// not change stays the same element and a selection in it survives the run's updates.
const blockKey = (node) => node.nodeType === Node.ELEMENT_NODE ? unticked(node.outerHTML) : node.textContent;
let servedBlocks = [...(document.getElementById("convo")?.childNodes ?? [])].map(blockKey);
/** Whether a block other than the meta line, whose age a poll renders anew each minute, came or changed. */
function patchBlocks(region, fresh) {
  const live = [...region.childNodes];
  const next = [...fresh.childNodes];
  const keys = next.map(blockKey);
  const came = next.filter((node, i) => live[i] === undefined || servedBlocks[i] !== keys[i]);
  for (const [i, node] of next.entries()) {
    if (live[i] === undefined) region.append(node);
    else if (servedBlocks[i] !== keys[i]) live[i].replaceWith(node);
  }
  for (const node of live.slice(next.length)) node.remove();
  servedBlocks = keys;
  return came.some((node) => node.nodeType === Node.ELEMENT_NODE && !node.classList.contains("convo-meta"));
}
/**
 * A splice frame's blocks, with the line that closes the region, in place of the last `drop` of the region's nodes,
 * that line among them. A stream's first frame is the region whole and a poll leaves a streamed region alone, so the
 * region is as the stream's frames left it.
 */
function spliceBlocks(region, drop, blocks) {
  const came = [...parsed(blocks).childNodes];
  servedBlocks.splice(-drop, drop, ...came.map(blockKey));
  while (drop--) region.lastChild.remove();
  region.append(...came);
  // So the next whole frame is compared block by block, and one that matches what the region held before still replaces it.
  served.delete(region.id);
  // More than the closing line came.
  if (came.length > 1) arrived();
}
/**
 * A grow frame's parts written into what the server last sent for their blocks, so the next full frame, which sends
 * them again, finds those blocks unchanged. The n-th part is the n-th the region's comments bound, as on the server.
 */
function regrow(grew) {
  const insides = new Map(grew);
  let n = 0;
  servedBlocks = servedBlocks.map((key) => key.replace(grown, (whole) => {
    const inside = insides.get(n++);
    return inside === undefined ? whole : grow.open + unticked(serialized(inside)) + grow.close;
  }));
}
// The folds the reader opened or closed. The rest follow the server, so a fold that opened for a running step
// closes once the step is done.
export const toggled = new Map();
// The projects the reader folded in the sidebar stay folded on every page.
const savedFolded = kept.readJson(storageKeys.folded, []);
const folded = new Set(Array.isArray(savedFolded) ? savedFolded : []);
for (const id of folded) toggled.set(id, false);
document.addEventListener("click", (event) => {
  const toggle = toggledBy(event);
  if (toggle === null) return;
  const { details } = toggle;
  toggled.set(details.id, toggle.open);
  if (!details.classList.contains("group")) return;
  if (details.open) folded.add(details.id);
  else folded.delete(details.id);
  kept.writeJson(storageKeys.folded, [...folded]);
});

/**
 * The conversation only grows, so its n-th block is the same block after a swap. Keeping the first visible
 * block where it was holds the reader's place while a fold above it opens or closes.
 */
function anchor() {
  if (end === null) return () => {};
  if (end.following) return end.settle;
  const convo = document.getElementById("convo");
  const top = scroller.getBoundingClientRect().top;
  const blocks = [...(convo?.children ?? [])];
  const index = blocks.findIndex((b) => b.getBoundingClientRect().bottom > top);
  if (index === -1) return () => {};
  const offset = blocks[index].getBoundingClientRect().top;
  return () => {
    const block = document.getElementById("convo")?.children[index];
    if (block !== undefined) scroller.scrollTop += block.getBoundingClientRect().top - offset;
  };
}

function template(html) {
  const fresh = document.createElement("template");
  fresh.innerHTML = html;
  return fresh;
}
const parsed = (html) => template(html).content;
/** Markup as the browser serializes it, which is how each block's key reads. */
const serialized = (html) => template(html).innerHTML;

const keepers = [];
const settlers = [];
/** `keep(regions)` runs before a swap replaces the regions, and the function it returns runs after. */
export function onSwap(keep) { keepers.push(keep); }
export function afterSwap(settle) { settlers.push(settle); }

/**
 * Swaps in each region whose inside, as the browser serializes it, differs from what the server last sent for it.
 * Regions hold buttons, links, the prompt box and tool output, so focus, the draft, what the reader opened or
 * closed, and their place in the conversation survive the swap. A `data-keep` element stays the same element.
 */
export function swap(regions) {
  const changed = regions.map(([el, html]) => [el, html, unticked(html)]).filter(([el, , key]) => el !== null && served.get(el.id) !== key);
  if (changed.length === 0) return;
  patching(changed.map(([el]) => el), () => {
    for (const [el, html, key] of changed) {
      if (el.id === "convo") {
        if (patchBlocks(el, parsed(html))) arrived();
      } else if (el.querySelector("[data-keep]") !== null) swapKeeping(el, parsed(html));
      else el.innerHTML = html;
      served.set(el.id, key);
    }
  });
}

/** Runs `patch`, which changes the regions `els`, so focus, the folds the reader toggled and their place survive it. */
function patching(els, patch) {
  const active = pressed !== null && document.activeElement === document.body ? pressed : document.activeElement;
  const focused = els.some((el) => el.contains(active)) ? focusKey(active) : null;
  // Two buttons can carry the same attributes, as the phone strip's pylon and outputs do, so focus goes to the same one of them.
  const nth = focused === null ? -1 : [...document.querySelectorAll(focused)].indexOf(active);
  const kept = keepers.map((keep) => keep(els));
  const restoreScroll = anchor();
  patch();
  for (const restore of kept) restore?.();
  for (const d of document.querySelectorAll("details[id]")) if (toggled.has(d.id)) d.open = toggled.get(d.id);
  if (focused !== null) document.querySelectorAll(focused)[nth]?.focus({ preventScroll: true });
  restoreScroll();
  tick();
  for (const settle of settlers) settle();
}

// Why the control plane refused the conversation's stream, which the page says while it polls in its place.
let refusedStream = null;
function sayUpdated() {
  const state = document.getElementById("refresh-state");
  // A page that offers the reload keeps saying so.
  if (state !== null && !outdated) state.textContent = refusedStream === null ? "" : `Live updates are off, so this page updates every ${pollMs / 1000} s: ${refusedStream}.`;
}

// While the stream is open it alone writes the conversation, so a poll that started before a frame cannot put
// older text back. Its frames come in order: the region whole, then the parts that grew since.
export let stream = null;
let frames = 0;
// Which view the stream last rendered, which a poll of a streaming page names instead of rendering it.
let shows = null;
const streaming = () => stream?.readyState === EventSource.OPEN;
export function follow(url) {
  // A hidden page keeps none of the control plane's few streams, even when a refresh it began finishes later.
  // A page that no longer streams forgets a refused stream, and a reason still being read for it.
  if (url === undefined && stream?.readyState === EventSource.CLOSED) {
    stream = null;
    refusedStream = null;
    sayUpdated();
  }
  if (url === undefined || document.visibilityState !== "visible" || (stream !== null && stream.readyState !== EventSource.CLOSED)) return;
  // EventSource reconnects by itself after a dropped connection. A refused one is closed for good, so the next
  // poll opens another.
  const source = stream = new EventSource(url);
  shows = null;
  source.addEventListener("open", () => {
    refusedStream = null;
    sayUpdated();
  });
  source.addEventListener("error", () => {
    if (source.readyState !== EventSource.CLOSED) return;
    refusalAt(url).then((reason) => {
      // A poll may have opened another stream while the reason was read.
      if (stream !== source) return;
      refusedStream = reason;
      sayUpdated();
    }, () => {});
  });
  source.addEventListener("message", (event) => {
    frames += 1;
    const frame = JSON.parse(event.data);
    const convo = document.getElementById("convo");
    if (convo === null) return;
    if (frame.convo !== undefined) {
      // Parsed and serialized as the poll's regions are, so an unchanged region compares equal.
      swap([[convo, serialized(frame.convo)]]);
    } else if (frame.splice !== undefined) {
      // A splice drops at least the closing line. A region with fewer nodes than it drops is not as the frames left it,
      // so it comes whole from a stream opened again.
      const [drop, blocks] = frame.splice;
      if (drop < 1 || convo.childNodes.length < drop) return source.close(), follow(url);
      patching([convo], () => spliceBlocks(convo, drop, blocks));
    } else if (frame.grow !== undefined) {
      const slots = convo.querySelectorAll(grow.slots);
      const restoreScroll = anchor();
      for (const [i, inside] of frame.grow) {
        const slot = slots[i];
        if (slot === undefined) continue;
        // A running tool's output scrolls by itself. A reader at its end follows it, as at the conversation's end.
        const stick = atEnd(slot);
        slot.innerHTML = inside;
        if (stick) slot.scrollTop = slot.scrollHeight;
      }
      regrow(frame.grow);
      restoreScroll();
      arrived();
    }
    if (frame.shows !== undefined) shows = frame.shows;
  });
}

/** The last page read, so a poll that finds it unchanged gets a 304 and no body. */
let lastRead = null;
export async function readPage(url) {
  const href = String(url);
  // Another read may replace lastRead before this one answers, as overlapping node picks do.
  const cached = lastRead?.href === href ? lastRead : null;
  // A link that stalls mid-body would otherwise hold the refresh lock forever.
  const res = await fetch(url, { headers: { accept: "text/html", ...(cached && { "if-none-match": cached.etag }) }, cache: "no-store", signal: AbortSignal.timeout(pollMs * 2) });
  if (res.status === 304 && cached !== null) return new DOMParser().parseFromString(cached.text, "text/html");
  if (!res.ok) throw new Error(`the control plane answered ${res.status}`);
  const text = await res.text();
  const etag = res.headers.get("etag");
  lastRead = etag ? { href, etag, text } : null;
  return new DOMParser().parseFromString(text, "text/html");
}

// The client this page runs. A deploy serves another, and removes the chunks of this one it has not loaded yet.
const clientOf = (doc) => doc.querySelector("script[src]")?.getAttribute("src");
const client = clientOf(document);
const holds = [];
/** `held()` says whether a reload now would lose what the reader is doing, so a new client waits until it would not. */
export function holdReload(held) { holds.push(held); }
// A draft is text typed in a field. The page checks radios and boxes by itself, and a box with no value reads "on",
// so those are no draft.
const reloadLoses = () => document.querySelector("dialog[open]") !== null
  || [...document.querySelectorAll("textarea, input")].some((f) => f.type !== "checkbox" && f.type !== "radio" && f.value !== f.defaultValue)
  || holds.some((held) => held());
let outdated = false;
/** Says the page runs an older client than the control plane serves, as when a chunk it asked for did not load. */
function offerReload() {
  if (outdated) return;
  outdated = true;
  document.getElementById("refresh-state")?.replaceChildren("Dashboard updated — ",
    el("button", { type: "button", className: "refresh-reload", textContent: "Reload", onclick: () => location.reload() }));
}
/** A chunk loads, or the page offers the reload that brings the chunks the control plane serves now. */
export const chunk = (loading) => loading.catch((err) => {
  offerReload();
  throw err;
});

/** The page the address names. A jump within it, as to a hash, is the same page. */
const addressed = () => location.pathname + location.search;

let refreshing = null;
async function refresh() {
  const state = document.getElementById("refresh-state");
  const at = addressed();
  try {
    const seen = frames;
    const url = new URL(location.href);
    if (streaming()) url.searchParams.set("streaming", "1");
    const next = await readPage(url);
    // The reader went to another page in place while this one was read, as the Cluster page goes to another node, so
    // its regions are not the page's any more.
    if (addressed() !== at) return;
    if (clientOf(next) !== client) {
      if (!reloadLoses()) return void location.reload();
      offerReload();
    }
    // A queued thread that started has a thread page, whose regions the queued page has none of.
    if ((next.getElementById("queued") === null) !== (document.getElementById("queued") === null)) return void location.reload();
    const freshConvo = next.getElementById("convo");
    // A poll of a streaming page names the view it would show rather than rendering it.
    const named = freshConvo?.dataset.shows;
    const followed = streaming() || frames !== seen || named !== undefined;
    swap([...next.querySelectorAll("[data-live]")].filter((fresh) => !(followed && fresh.id === "convo")).map((fresh) => [document.getElementById(fresh.id), fresh.innerHTML]));
    // A stream owns its patch indices. Certify its rendered snapshot without replacing it under those patches.
    if (freshConvo && (named !== undefined ? named === shows : !followed || served.get("convo") === unticked(freshConvo.innerHTML))) {
      document.getElementById("convo").dataset.renderedReplyAt = freshConvo.dataset.renderedReplyAt ?? "";
    }
    follow(next.getElementById("convo")?.dataset.stream);

    // An archived or deleted thread stops counting visits, so follow the fresh page.
    const activity = next.querySelector("main")?.dataset.activity;
    if (activity === undefined) delete main.dataset.activity;
    else main.dataset.activity = activity;
    sayUpdated();
  } catch (err) {
    if (state !== null && addressed() === at && !outdated) state.textContent = `Not updated: ${err.message}. Retrying.`;
  }
}
export const refreshNow = () => (refreshing ??= refresh().finally(() => { refreshing = null; }));
/** A refresh that starts after an action, so the page shows its effect. One already in flight may predate it. */
export const refreshAfter = async () => { await refreshing; await refreshNow(); };

export function recordVisit() {
  const thread = main?.dataset.activity;
  if (thread === undefined) return;
  // A visit wakes a paused pylon, so a failed record is worth saying.
  request(threadRoutes.activity, { thread, body: { kind: "human" } }).catch((err) => {
    notify(new Error(`This visit was not recorded, so a paused pylon stays paused: ${err.message}`));
  });
}

/**
 * Sends a request that needs the pylon running, as the CLI's whenRunning does: the first try wakes a paused pylon,
 * and a retryable refusal is tried again once a second for up to 120 s, unless the thread is archived or deleted.
 * `waiting` hears each refusal while it waits.
 */
export async function whenRunning(thread, send, waiting = () => {}) {
  const deadline = Date.now() + 120_000;
  for (;;) {
    try {
      return await send();
    } catch (err) {
      if (!err.retryable || Date.now() >= deadline) throw err;
      const detail = await request(threadRoutes.show, { thread });
      if (detail.thread.status === "archived" || detail.thread.status === "deleted") throw err;
      waiting(err, detail);
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

/** Markup built from the pylon's checkout. Its paths and diffs are the guest's, so they only ever go in as text. */
export function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...present(children));
  return node;
}
/** The children that are there, so a child given as `cond && el(...)` is left out rather than written as "false". */
export const present = (children) => children.filter((c) => c !== null && c !== false && c !== undefined);
/**
 * An image of the conversation or a diff that does not load becomes a note naming it. It stays, hidden, to load again
 * once the pylon runs, since a visit that wakes the pylon asks for its images before it runs.
 */
function shotGone(img) {
  const shot = img.closest(".shot");
  if (shot.hidden) return;
  shot.hidden = true;
  shot.after(el("p", { className: "shot-gone", textContent: `${img.alt} can't be shown now: its pylon is paused, or the file is gone` }));
}
/**
 * Each image that failed loads again once while the pylon runs, even one whose failure came after the poll that saw
 * the pylon start. A pause lets it try once more after the next start.
 */
export function retryShots(running) {
  if (!running) {
    for (const shot of document.querySelectorAll(".shot[data-retried]")) delete shot.dataset.retried;
    return;
  }
  for (const shot of document.querySelectorAll(".shot[hidden]:not([data-retried])")) {
    shot.dataset.retried = "";
    if (shot.nextElementSibling?.matches(".shot-gone")) shot.nextElementSibling.remove();
    shot.hidden = false;
    const img = shot.querySelector("img");
    img.src = img.getAttribute("src");
  }
}
document.addEventListener("error", (event) => {
  if (event.target instanceof HTMLImageElement && event.target.matches(".shot img")) shotGone(event.target);
}, true);
// An image that failed before this script ran sent its error to no listener.
for (const img of document.querySelectorAll(".shot img")) if (img.complete && img.currentSrc !== "" && img.naturalWidth === 0) shotGone(img);
