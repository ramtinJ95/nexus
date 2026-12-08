import { test } from "node:test";
import assert from "node:assert/strict";

class FakeElement {
  constructor(tag, props = {}) {
    Object.assign(this, {
      localName: tag, tagName: tag.toUpperCase(), id: "", className: "", dataset: {}, hidden: false,
      textContent: "", innerHTML: "", value: "", title: "", options: [], children: [], childNodes: [],
      attributes: new Map(), listeners: new Map(), parentElement: null,
      scrollTop: 0, scrollHeight: 0, clientHeight: 0,
    }, props);
  }
  get classList() {
    return {
      toggle: (name, on) => {
        const s = new Set(this.className.split(" ").filter(Boolean));
        if (on) s.add(name); else s.delete(name);
        this.className = [...s].join(" ");
      },
      contains: (name) => this.className.split(" ").includes(name),
    };
  }
  append(...children) { for (const c of children) { if (c instanceof FakeElement) c.parentElement = this; this.children.push(c); } }
  replaceChildren(...children) { this.children = []; this.append(...children); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  addEventListener(type, fn) { this.listeners.set(type, [...this.listeners.get(type) ?? [], fn]); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  querySelectorAll(selector) {
    const out = [];
    for (const c of this.children) {
      if (!(c instanceof FakeElement)) continue;
      if (c.matches(selector)) out.push(c);
      out.push(...c.querySelectorAll(selector));
    }
    return out;
  }
  matches(selector) {
    return selector.split(",").some((part) => {
      const s = part.trim().replace(/^#tabs > /, "");
      const attr = /^\[data-tab="([^"]+)"\]$/.exec(s);
      if (attr !== null) return this.dataset.tab === attr[1];
      if (s === "[data-tab]") return this.dataset.tab !== undefined;
      if (s === "[data-tab-go]") return this.dataset.tabGo !== undefined;
      return false;
    });
  }
  closest(selector) {
    for (let el = this; el instanceof FakeElement; el = el.parentElement) if (el.matches(selector)) return el;
    return null;
  }
  contains(other) { return other === this || this.children.some((c) => c instanceof FakeElement && c.contains(other)); }
  scrollIntoView() {}
  focus() {}
}

const docListeners = new Map();
const winListeners = new Map();
const intervals = [];
const seenPosts = [];
let visible = true;
let windowFocused = true;
let servedReplyAt = "1000";

const main = new FakeElement("main", { dataset: { pollMs: "60000" } });
const scroller = new FakeElement("div", { id: "scroll" });
const jump = new FakeElement("button", { id: "jump-end", hidden: true });
const convo = new FakeElement("div", { id: "convo", dataset: { renderedReplyAt: "1000" } });
const timelineView = new FakeElement("section", { id: "timeline-view", hidden: true });
const fileView = new FakeElement("section", { id: "file-view", hidden: true });
const convoTab = new FakeElement("button", { dataset: { tab: "convo" } });
const timelineTab = new FakeElement("button", { dataset: { tab: "timeline" } });
const tabsBar = new FakeElement("div", { id: "tabs" });
tabsBar.append(convoTab, timelineTab);
const themePicker = new FakeElement("select", { id: "theme", options: [{ value: "system" }, { value: "light" }, { value: "dark" }] });
const themeToggle = new FakeElement("button", { id: "theme-toggle" });
const aside = new FakeElement("aside");
const scriptTag = new FakeElement("script");
scriptTag.setAttribute("src", "/assets/client.js?v=1");

const byId = new Map([
  ["scroll", scroller], ["jump-end", jump], ["convo", convo],
  ["tabs", tabsBar], ["timeline-view", timelineView], ["file-view", fileView],
  ["theme", themePicker], ["theme-toggle", themeToggle],
]);

const win = {
  isSecureContext: false,
  addEventListener: (type, fn) => winListeners.set(type, [...winListeners.get(type) ?? [], fn]),
  removeEventListener: (type, fn) => winListeners.set(type, (winListeners.get(type) ?? []).filter((f) => f !== fn)),
};

class FakeEventSource {
  static OPEN = 1;
  static CLOSED = 2;
  constructor() { this.readyState = FakeEventSource.OPEN; }
  addEventListener() {}
  close() { this.readyState = FakeEventSource.CLOSED; }
}

const realSetInterval = globalThis.setInterval;
Object.assign(globalThis, {
  Element: FakeElement,
  HTMLInputElement: class extends FakeElement {},
  HTMLTextAreaElement: class extends FakeElement {},
  HTMLSelectElement: class extends FakeElement {},
  HTMLDetailsElement: class extends FakeElement {},
  HTMLAnchorElement: class extends FakeElement {},
  HTMLButtonElement: class extends FakeElement {},
  HTMLImageElement: class extends FakeElement {},
  window: win,
  addEventListener: win.addEventListener,
  removeEventListener: win.removeEventListener,
  location: { href: "http://nexus.test/threads/th-1", pathname: "/threads/th-1", search: "", hash: "", reload() {} },
  history: { pushState(_s, _t, url) { location.hash = new URL(url, "http://nexus.test/").hash; }, replaceState(_s, _t, url) { location.hash = new URL(url, "http://nexus.test/").hash; } },
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  matchMedia: () => ({ matches: false, addEventListener() {} }),
  ResizeObserver: class { observe() {} },
  MutationObserver: class { observe() {} disconnect() {} },
  getComputedStyle: () => ({ colorScheme: "light" }),
  EventSource: FakeEventSource,
  setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; },
  clearInterval: () => {},
  DOMParser: class {
    parseFromString(text) {
      const replyAt = /data-rendered-reply-at="([^"]*)"/.exec(text)?.[1] ?? "";
      const freshConvo = new FakeElement("div", { id: "convo", dataset: { renderedReplyAt: replyAt } });
      return {
        querySelector: (s) => s === "script[src]" ? scriptTag : s === "main" ? main : null,
        querySelectorAll: () => [],
        getElementById: (id) => id === "convo" ? freshConvo : null,
      };
    }
  },
  fetch: async (url, init = {}) => {
    const path = String(url);
    if (path.endsWith("/seen") && init.method === "POST") {
      seenPosts.push(JSON.parse(init.body));
      return { ok: true, status: 200, headers: new Headers(), text: async () => "null" };
    }
    if (path.startsWith("/v1/threads")) return { ok: true, status: 200, headers: new Headers(), text: async () => "[]" };
    return {
      ok: true, status: 200, headers: new Headers(),
      text: async () => `<script src="/assets/client.js?v=1"></script><main data-poll-ms="60000"></main><div id="convo" data-live data-rendered-reply-at="${servedReplyAt}"></div>`,
    };
  },
  document: {
    documentElement: new FakeElement("html"),
    body: new FakeElement("body"),
    activeElement: null,
    get visibilityState() { return visible ? "visible" : "hidden"; },
    hasFocus: () => windowFocused,
    getElementById: (id) => byId.get(id) ?? null,
    querySelector: (s) => s === "main" ? main : s === "aside" ? aside : s === "script[src]" ? scriptTag : null,
    querySelectorAll: () => [],
    createElement: (tag) => new FakeElement(tag),
    addEventListener: (type, fn) => docListeners.set(type, [...docListeners.get(type) ?? [], fn]),
    removeEventListener: (type, fn) => docListeners.set(type, (docListeners.get(type) ?? []).filter((f) => f !== fn)),
  },
});

const settled = async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setImmediate(resolve)); };
const fireDoc = (type, event = {}) => { for (const fn of docListeners.get(type) ?? []) fn(event); };
const fireWin = (type, event = {}) => { for (const fn of winListeners.get(type) ?? []) fn(event); };

await import("./client.js");
const { refreshNow } = await import("./page.js");
const { showTab } = await import("./tab-bar.js");
await settled();

test("client.js marks seen on start, focus, visibilitychange, afterRefresh, and tab switch, with no 1 s markSeen interval", async (t) => {
  t.after(() => { globalThis.setInterval = realSetInterval; });

  assert.deepEqual(seenPosts, [{ lastReplyAt: 1000 }], "initial load marks the shown reply seen");
  assert.equal(document.documentElement.dataset.theme, "light", "client.js started themes at page load");
  assert.equal(themeToggle.getAttribute("aria-label"), "Switch to a dark theme");

  // Only tick() runs at 1000 ms; firing every 1000 ms interval must not post /seen.
  convo.dataset.renderedReplyAt = "1500";
  const oneSecond = intervals.filter((i) => i.ms === 1000);
  assert.equal(oneSecond.length, 1, "only tick() uses a 1 s interval");
  for (let i = 0; i < 5; i++) oneSecond[0].fn();
  await settled();
  assert.equal(seenPosts.length, 1, "the 1 s interval does not call markSeen");

  // Trigger 2: window focus.
  fireWin("focus");
  await settled();
  assert.deepEqual(seenPosts.at(-1), { lastReplyAt: 1500 }, "window focus triggers markSeen");

  // Trigger 3: visibilitychange (hidden -> visible).
  visible = false;
  fireDoc("visibilitychange");
  servedReplyAt = "2000";
  convo.dataset.renderedReplyAt = "2000";
  visible = true;
  fireDoc("visibilitychange");
  await settled();
  assert.deepEqual(seenPosts.at(-1), { lastReplyAt: 2000 }, "visibilitychange to visible triggers markSeen");

  // Trigger 4: page.js refresh updating data-rendered-reply-at via afterRefresh.
  servedReplyAt = "3000";
  await refreshNow();
  await settled();
  assert.deepEqual(seenPosts.at(-1), { lastReplyAt: 3000 }, "afterRefresh triggers markSeen when renderedReplyAt advances");

  // Trigger 5: returning to the conversation tab via onTabChange.
  fireDoc("click", { target: timelineTab });
  convo.dataset.renderedReplyAt = "4000";
  fireWin("focus");
  await settled();
  assert.equal(seenPosts.at(-1).lastReplyAt, 3000, "nothing marked while viewing another tab");
  showTab(null);
  await settled();
  assert.deepEqual(seenPosts.at(-1), { lastReplyAt: 4000 }, "switching back to conversation triggers markSeen via onTabChange");
});
