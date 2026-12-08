import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { pages } from "./contract.ts";
import { pageModules } from "./pages.js";
import { charts } from "./graph-data.ts";

globalThis.FakeUPlot = class {
  static paths = { stepped: () => null };
  constructor(opts, data, target) { Object.assign(this, { opts, target, cursor: {} }); }
  setData(data) { this.data = data; }
  setSeries() {}
  setSize() {}
  destroy() {}
  posToVal() { return 0; }
  valToPos() { return 0; }
};
registerHooks({
  resolve: (specifier, context, next) => specifier === "uplot" ? { url: "data:text/javascript,export default globalThis.FakeUPlot", shortCircuit: true }
    : specifier === "uplot/dist/uPlot.min.css" ? { url: "data:text/javascript,export default ''", shortCircuit: true }
    : next(specifier, context),
});

test("each page that names its modules has them, and no others are listed", () => {
  assert.deepEqual(Object.keys(pageModules).sort(), [...pages].sort());
});

test("pageModules.cluster wires node-switch to node-graphs end to end when another node is clicked", async () => {
  class El {
    constructor(tag, attrs = {}, children = []) {
      const { class: className = "", id = "", dataset = {}, ...rest } = attrs;
      Object.assign(this, {
        tagName: tag, id, dataset, attributes: new Map(Object.entries(rest)), children: [],
        parentElement: null, hidden: false, textContent: "", innerHTML: "", style: {}, clientWidth: 600,
      });
      this.classList = new Set(className.split(" ").filter(Boolean));
      this.classList.contains = this.classList.has;
      this.classList.remove = this.classList.delete;
      this.classList.toggle = (name, on) => on ? this.classList.add(name) : this.classList.delete(name);
      this.append(...children);
    }
    get href() { return new URL(this.getAttribute("href"), location.href).href; }
    append(...children) { for (const child of children) if (child instanceof El) { child.parentElement = this; this.children.push(child); } }
    replaceChildren(...children) { this.children = []; this.append(...children); }
    *all() { for (const child of this.children) { yield child; yield* child.all(); } }
    matches(selector) { return selector.split(",").some((chain) => matchesChain(this, chain.trim().split(/\s+/))); }
    querySelectorAll(selector) { return [...this.all()].filter((el) => el.matches(selector)); }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
    closest(selector) { for (let el = this; el !== null; el = el.parentElement) if (el.matches(selector)) return el; return null; }
    contains(other) { return other === this || [...this.all()].includes(other); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    setAttribute(name, value) { this.attributes.set(name, value); }
    removeAttribute(name) { this.attributes.delete(name); }
    addEventListener() {}
  }
  function matchesOne(el, step) {
    const m = /^([a-z\d]+)?((?:\.[\w-]+)*)(?:\[([\w-]+)\])?$/.exec(step);
    if (m === null) return false;
    const [, tag, classes, attr] = m;
    return (tag === undefined || el.tagName === tag)
      && classes.split(".").slice(1).every((c) => el.classList.has(c))
      && (attr === undefined || (attr.startsWith("data-") ? el.dataset[attr.slice(5)] !== undefined : el.attributes.has(attr)));
  }
  function matchesChain(el, chain) {
    if (!matchesOne(el, chain.at(-1))) return false;
    if (chain.length === 1) return true;
    for (let up = el.parentElement; up !== null; up = up.parentElement) if (matchesChain(up, chain.slice(0, -1))) return true;
    return false;
  }

  const nodes = ["rj-firebat", "infra-testbench"];
  const makePage = (picked) => {
    const cards = nodes.map((node) => new El("article", { class: `node-card${node === picked ? " picked" : ""}`, dataset: { node } }, [
      new El("header", { class: "node-card-h" }, [new El("a", { class: "link", href: `/nodes/${node}` })]),
    ]));
    const figures = charts.map((chart) => new El("figure", { dataset: { chart: chart.id } }, [
      new El("figcaption"), new El("div", { class: "graph-plot" }, [new El("p", { class: "graph-empty" })]), new El("div", { class: "graph-legend" }),
    ]));
    return new El("html", {}, [
      new El("main", { dataset: { pollMs: "10000" } }, [
        new El("header", { class: "bar" }, [new El("div", { class: "crumb" }, [Object.assign(new El("h1"), { textContent: picked })])]),
        Object.assign(new El("div", { id: "cluster-nodes", dataset: { live: "" } }, cards), { innerHTML: `cards ${picked}` }),
        new El("div", { class: "node-detail" }, [
          Object.assign(new El("h2", { class: "node-detail-h" }), { textContent: picked }),
          Object.assign(new El("div", { id: "node-health", dataset: { live: "" } }), { innerHTML: `health ${picked}` }),
          new El("section", { id: "node-graphs", dataset: { node: picked } }, [new El("p", { id: "graphs-error" }), new El("div", { class: "graph-grid" }, figures)]),
        ]),
      ]),
    ]);
  };
  const docOf = (root) => ({
    adoptedStyleSheets: [],
    documentElement: root,
    activeElement: null,
    title: "Cluster",
    createElement: (tag) => new El(tag),
    getElementById: (id) => [...root.all()].find((el) => el.id === id) ?? null,
    querySelector: (s) => root.querySelector(s),
    querySelectorAll: (s) => root.querySelectorAll(s),
  });

  const root = makePage("rj-firebat");
  const clicks = [];
  const metricsFetched = [];
  Object.assign(globalThis, {
    Element: El, HTMLAnchorElement: El, HTMLImageElement: El, HTMLDetailsElement: El, EventSource: { OPEN: 1 },
    CSSStyleSheet: class { replaceSync() {} },
    MutationObserver: class { observe() {} },
    ResizeObserver: class { observe() {} },
    getComputedStyle: () => ({ getPropertyValue: (name) => name === "--chart-series" ? "c0 c1 c2 c3 c4 c5 c6 c7" : "ink" }),
    getSelection: () => null,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { href: "http://nexus.test/nodes/rj-firebat", pathname: "/nodes/rj-firebat", search: "", replace() {} },
    history: { pushState(_s, _t, url) { Object.assign(location, { href: url.href, pathname: url.pathname }); } },
    addEventListener() {},
    DOMParser: class { parseFromString(text) { return docOf(makePage(text)); } },
    fetch: async (url) => {
      const path = String(url);
      const m = /^\/v1\/nodes\/([^/]+)\/metrics/.exec(path);
      if (m !== null) {
        const node = decodeURIComponent(m[1]);
        metricsFetched.push(node);
        const now = Date.now();
        return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ node, from: now - 3_600_000, to: now, tier: "raw", bucketMs: 4_000, sampledAt: now, series: [], otherPylons: [] }) };
      }
      const node = new URL(path, "http://nexus.test").pathname.slice("/nodes/".length);
      return { ok: true, status: 200, headers: new Headers(), text: async () => node };
    },
    document: {
      ...docOf(root),
      addEventListener: (type, fn) => { if (type === "click") clicks.push(fn); },
    },
  });

  await pageModules.cluster();
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(metricsFetched, ["rj-firebat"], "initial load fetches the active node's metrics");

  const otherLink = document.querySelectorAll(".node-card-h a").find((a) => a.getAttribute("href") === "/nodes/infra-testbench");
  const event = { target: otherLink, button: 0, defaultPrevented: false, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, preventDefault() { this.defaultPrevented = true; } };
  for (const fn of clicks) fn(event);
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));

  assert.equal(event.defaultPrevented, true);
  assert.deepEqual(metricsFetched, ["rj-firebat", "infra-testbench"], "clicking another node switches graphs via pages.js wiring");
});
