import { test } from "node:test";
import assert from "node:assert/strict";
import { caughtUp, healthNotice, newChanges, notice, owedHealthSeen, showHealth } from "./health.js";
import * as health from "./health.js";
import { readFileSync } from "node:fs";

const change = (from, status, node = "rj-firebat") => ({ id: 3, node, name: "disk", from, status, text: "12.4 of 98.0 GiB free", at: "2026-11-02T00:30:00.000Z", seenAt: null });

test("a check that went bad or worse alerts, and one that got better says so quietly, each opening the Health page", () => {
  assert.deepEqual(healthNotice(change("ok", "warn")), { key: '["rj-firebat","disk"]', title: "rj-firebat disk: warn", body: "12.4 of 98.0 GiB free", url: "/health", quiet: false });
  assert.equal(healthNotice(change("warn", "fail")).quiet, false);
  assert.deepEqual([healthNotice(change("fail", "warn")).title, healthNotice(change("fail", "warn")).quiet], ["rj-firebat disk: warn, better than fail", true]);
  assert.deepEqual([healthNotice(change("warn", "ok", null)).title, healthNotice(change("warn", "ok", null)).quiet], ["Control plane disk recovered", true]);
  assert.equal(healthNotice(change("ok", "warn")).key, healthNotice(change("warn", "ok")).key, "a recovery replaces its check's alert");
});

test("a Health page owes a seen mark for the newest problem it shows, once", () => {
  const page = (through) => ({ dataset: { healthThrough: String(through) } });
  assert.deepEqual(owedHealthSeen(page(7), null), { through: 7 });
  assert.equal(owedHealthSeen(page(7), 7), null);
  assert.deepEqual(owedHealthSeen(page(9), 7), { through: 9 });
  assert.equal(owedHealthSeen(page(0), null), null, "no problem shown");
  assert.equal(owedHealthSeen(null, null), null, "not the Health page");
});

test("a tab takes only changes newer than its page showed and than its check's latest, so a catch-up never undoes a recovery the stream passed first", () => {
  const fresh = newChanges(4);
  const of = (id, name, status) => ({ id, node: null, name, from: "ok", status });
  assert.deepEqual([of(3, "disk", "warn"), of(4, "disk", "warn"), of(6, "disk", "ok"), of(5, "disk", "warn"), of(6, "disk", "ok"), of(5, "backup", "warn")].map(fresh), [false, false, true, false, false, true]);
});

test("a stream that opened again hands on every change kept, oldest first, and a failed read tries again until one succeeds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  const asked = [];
  let down = 2;
  globalThis.fetch = async (path) => {
    asked.push(path);
    if (down-- > 0) throw new Error("offline");
    return { ok: true, text: async () => JSON.stringify([change("warn", "ok"), change("ok", "warn")].map((c, i) => ({ ...c, id: 9 - i }))) };
  };
  const handed = [];
  const settled = () => new Promise((resolve) => setImmediate(resolve));
  await caughtUp((c) => handed.push([c.id, c.status]));
  assert.deepEqual([asked.length, handed], [1, []]);
  t.mock.timers.tick(999);
  await settled();
  assert.equal(asked.length, 1);
  t.mock.timers.tick(1);
  await settled();
  assert.equal(asked.length, 2, "again after 1 s");
  t.mock.timers.tick(2000);
  await settled();
  assert.deepEqual([asked, handed], [["/v1/checks/changes", "/v1/checks/changes", "/v1/checks/changes"], [[8, "warn"], [9, "ok"]]], "and after 2 s more, which succeeds");
  t.mock.timers.tick(60_000);
  await settled();
  assert.equal(asked.length, 3, "and stops");
});

test("a change in a background tab shows a system notification that its recovery closes, and a thread's notice shows one too", async (t) => {
  const shown = [];
  class Notification {
    static permission = "granted";
    constructor(title, { body }) { this.title = title; this.body = body; this.open = true; shown.push(this); }
    close() { this.open = false; }
  }
  const globals = { location: { pathname: "/", assign: () => {} }, window: { isSecureContext: true, Notification, focus: () => {} }, document: { visibilityState: "hidden", hasFocus: () => false }, Notification };
  const before = Object.fromEntries(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const [k, v] of Object.entries(globals)) Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  t.after(() => { for (const [k, d] of Object.entries(before)) d === undefined ? delete globalThis[k] : Object.defineProperty(globalThis, k, d); });
  let refreshes = 0;
  const refreshed = async () => { refreshes += 1; };
  showHealth({ ...change("ok", "warn"), id: 101 }, refreshed);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(shown.map((n) => [n.title, n.body, n.open]), [["rj-firebat disk: warn", "12.4 of 98.0 GiB free", true]]);
  showHealth({ ...change("warn", "ok"), id: 102 }, refreshed);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(shown.map((n) => n.open), [false], "the recovery closes the alert, and says so in no system notification");
  assert.equal(refreshes, 2, "each change refreshes the sidebar's count");
  const close = await notice("system", "Fix", "Waiting on you", "/threads/t1");
  assert.deepEqual([shown.at(-1).title, shown.at(-1).body, shown.at(-1).open], ["Fix", "Waiting on you", true]);
  close();
  assert.equal(shown.at(-1).open, false);
});

test("every function the client calls on the module it loads is one the module exports", () => {
  const called = [...readFileSync(new URL("./client.js", import.meta.url), "utf8").matchAll(/checks\.then\(\(m\) => m\.(\w+)\(/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(called)].sort(), ["caughtUp", "markHealthSeen", "permissionControl", "showHealth", "showRow"]);
  for (const name of called) assert.equal(typeof health[name], "function", name);
});

test("notices that arrive together stack as separate toasts, and dismissing one leaves the others", async (t) => {
  class Node {
    constructor(tag) { this.tagName = tag.toUpperCase(); this.children = []; this.parent = null; this.className = ""; }
    append(...kids) { for (const kid of kids) { if (typeof kid === "string") continue; kid.remove(); kid.parent = this; this.children.push(kid); } }
    appendChild(kid) { this.append(kid); return kid; }
    remove() { if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; }
    all() { return this.children.flatMap((c) => [c, ...c.all()]); }
    querySelector(selector) { return this.all().find((c) => c.className.split(" ").includes(selector.slice(1))) ?? null; }
  }
  const body = new Node("body");
  const document = { body, createElement: (tag) => new Node(tag), querySelector: (s) => body.querySelector(s), querySelectorAll: () => [], getElementById: () => null, addEventListener() {} };
  const globals = { document, localStorage: { getItem: () => null, setItem: () => {} } };
  const before = Object.fromEntries(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const [k, v] of Object.entries(globals)) Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  t.after(() => { for (const [k, d] of Object.entries(before)) d === undefined ? delete globalThis[k] : Object.defineProperty(globalThis, k, d); });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const n of ["U50", "Second review", "Third"]) await notice("toast", n, "new reply", "/threads/t1");
  const stacks = body.children.filter((c) => c.className === "toast-stack");
  assert.equal(stacks.length, 1, "one stack holds every toast");
  const text = (toast) => toast.children[0].textContent;
  assert.deepEqual(stacks[0].children.map(text), ["U50: new reply", "Second review: new reply", "Third: new reply"], "three toasts, newest at the bottom");
  assert.deepEqual(stacks[0].children.map((c) => c.role), ["status", "status", "status"]);
  stacks[0].children[1].children.find((c) => c.tagName === "BUTTON").onclick();
  assert.deepEqual(stacks[0].children.map(text), ["U50: new reply", "Third: new reply"], "dismissing the middle toast leaves the other two");
  for (let i = 0; i < 6; i++) await notice("toast", `More ${i}`, "new reply", "/threads/t1");
  assert.equal(stacks[0].children.length, 5, "older toasts drop off past five");
  assert.equal(text(stacks[0].children.at(-1)), "More 5: new reply");
  t.mock.timers.tick(15_000);
  assert.equal(stacks[0].children.length, 0, "each toast's timeout removes it");
});

test("overlapping caughtUp calls keep at most one pending retry and cancel it when a read succeeds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  const settled = () => new Promise((resolve) => setImmediate(resolve));
  const pending = [];
  let asked = 0;
  globalThis.fetch = () => {
    asked += 1;
    return new Promise((resolve, reject) => pending.push({ resolve, reject }));
  };
  const handed = [];
  const first = caughtUp((c) => handed.push(c.id));
  await settled();
  pending.shift().reject(new Error("offline"));
  await first;
  assert.equal(asked, 1, "first call failed and scheduled a 1 s retry");

  // Reconnect triggers a second call before the 1 s retry fires, replacing it.
  t.mock.timers.tick(500);
  const second = caughtUp((c) => handed.push(c.id));
  await settled();
  pending.shift().reject(new Error("still offline"));
  await second;
  assert.equal(asked, 2);

  // At t=1000 ms (500 ms later), the first call's old retry must NOT fire.
  t.mock.timers.tick(500);
  await settled();
  assert.equal(asked, 2, "the superseded retry was cancelled");

  // At t=1500 ms (1000 ms after second), the one active retry fires; meanwhile a third call succeeds first.
  t.mock.timers.tick(500);
  await settled();
  assert.equal(asked, 3);
  const failingRetry = pending.shift();
  const third = caughtUp((c) => handed.push(c.id));
  await settled();
  pending.shift().resolve({ ok: true, text: async () => JSON.stringify([{ ...change("ok", "warn"), id: 21 }]) });
  await third;
  failingRetry.reject(new Error("late failure"));
  await settled();
  assert.deepEqual(handed, [21]);

  t.mock.timers.tick(60_000);
  await settled();
  assert.equal(asked, 4, "no retry runs after a successful read");
});

test("markHealthSeen is event-driven on visibility, focus, and page refresh with no polling interval", async () => {
  const docListeners = new Map();
  const winListeners = new Map();
  const refreshListeners = [];
  let through = 5;
  let isFocused = false;
  const posts = [];
  let refreshes = 0;
  const stop = health.markHealthSeen({
    focused: () => isFocused,
    refresh: () => { refreshes += 1; },
    onRefresh: (fn) => refreshListeners.push(fn),
    request: async (_route, { body }) => { posts.push(body); },
    AbortSignal: { timeout: () => ({}) },
    document: {
      querySelector: (s) => s === "[data-health-through]" ? { dataset: { healthThrough: String(through) } } : null,
      addEventListener: (type, fn) => docListeners.set(type, [...docListeners.get(type) ?? [], fn]),
      removeEventListener: (type, fn) => docListeners.set(type, (docListeners.get(type) ?? []).filter((f) => f !== fn)),
    },
    window: {
      addEventListener: (type, fn) => winListeners.set(type, [...winListeners.get(type) ?? [], fn]),
      removeEventListener: (type, fn) => winListeners.set(type, (winListeners.get(type) ?? []).filter((f) => f !== fn)),
    },
  });
  const settled = () => new Promise((resolve) => setImmediate(resolve));
  await settled();
  assert.deepEqual(posts, [], "nothing marked while unfocused");

  isFocused = true;
  for (const fn of winListeners.get("focus") ?? []) fn();
  await settled();
  assert.deepEqual(posts, [{ through: 5 }], "focus marks the shown problem seen");
  assert.equal(refreshes, 1);

  for (const fn of docListeners.get("visibilitychange") ?? []) fn();
  await settled();
  assert.equal(posts.length, 1, "same problem is not marked twice");

  through = 9;
  for (const fn of refreshListeners) fn();
  await settled();
  assert.deepEqual(posts, [{ through: 5 }, { through: 9 }], "refresh showing a newer problem marks it seen");
  stop();
  assert.equal(readFileSync(new URL("./health.js", import.meta.url), "utf8").includes("setInterval"), false, "health.js uses no setInterval");
  assert.equal(readFileSync(new URL("./client.js", import.meta.url), "utf8").includes("setInterval(markSeen"), false, "client.js runs markSeen event-driven, not on a 1 s interval");
});
