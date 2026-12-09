import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

// Simulates a deploy replacing health.js's chunk hash before the page imported it.
const gone = `data:text/javascript,${encodeURIComponent('throw new TypeError("Failed to fetch dynamically imported module");')}`;
registerHooks({ resolve: (specifier, context, next) => specifier === "./health.js" ? { url: gone, shortCircuit: true } : next(specifier, context) });

class FakeElement {
  constructor(tag, props = {}) {
    Object.assign(this, {
      localName: tag, tagName: tag.toUpperCase(), id: "", className: "", dataset: {}, hidden: false,
      textContent: "", innerHTML: "", value: "", title: "", options: [], children: [],
      attributes: new Map(), parentElement: null,
    }, props);
  }
  append(...children) { for (const c of children) { if (c instanceof FakeElement) c.parentElement = this; this.children.push(c); } }
  replaceChildren(...children) {
    this.children = children;
    this.textContent = children.map((c) => typeof c === "string" ? c : c.textContent).join("");
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  addEventListener() {}
  querySelector() { return null; }
  querySelectorAll() { return []; }
  matches() { return false; }
  closest() { return null; }
  contains() { return false; }
  scrollIntoView() {}
  focus() {}
}

const state = new FakeElement("p", { id: "refresh-state" });
const main = new FakeElement("main", { dataset: { pollMs: "60000" } });
const aside = new FakeElement("aside");
const scriptTag = new FakeElement("script");
scriptTag.setAttribute("src", "/assets/client.js?v=1");
const byId = new Map([["refresh-state", state]]);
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
  window: { isSecureContext: false, addEventListener() {}, removeEventListener() {} },
  addEventListener() {},
  removeEventListener() {},
  location: { href: "http://nexus.test/health", pathname: "/health", search: "", hash: "", reload() {} },
  history: { pushState() {}, replaceState() {} },
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  matchMedia: () => ({ matches: false, addEventListener() {} }),
  ResizeObserver: class { observe() {} },
  MutationObserver: class { observe() {} disconnect() {} },
  getComputedStyle: () => ({ colorScheme: "light" }),
  EventSource: class { static OPEN = 1; static CLOSED = 2; addEventListener() {} close() {} },
  setInterval: () => 1,
  clearInterval: () => {},
  fetch: async () => ({ ok: true, status: 200, headers: new Headers(), text: async () => "[]" }),
  document: {
    documentElement: new FakeElement("html"),
    body: new FakeElement("body"),
    activeElement: null,
    visibilityState: "visible",
    hasFocus: () => true,
    getElementById: (id) => byId.get(id) ?? null,
    querySelector: (s) => s === "main" ? main : s === "aside" ? aside : s === "script[src]" ? scriptTag : null,
    querySelectorAll: () => [],
    createElement: (tag) => new FakeElement(tag),
    addEventListener() {},
    removeEventListener() {},
  },
});

const { isOutdated } = await import("./chunk.js");
await import("./client.js");
for (let i = 0; i < 8; i++) await new Promise((resolve) => setImmediate(resolve));

test("client.js offers a reload when the health chunk fails to load", (t) => {
  t.after(() => { globalThis.setInterval = realSetInterval; });
  assert.equal(isOutdated(), true, "failed health.js import marks the client outdated");
  assert.equal(state.textContent, "Dashboard updated — Reload");
});
