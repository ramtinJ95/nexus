import { test } from "node:test";
import assert from "node:assert/strict";
import { coordinator, notificationChannel, needSelectors, noticeUrl, owedSeen, raiser } from "./notifications.js";
import { notice, permissionControl, rowNotice } from "./health.js";
import { apiOver } from "./request.js";
import { startRows } from "./rows.js";

const row = (attention, working = false, id = "t1") => ({ id, attention, working });
test("initial states are silent; failures and parked notify immediately", () => {
  const events = [];
  const update = coordinator((r) => events.push(r));
  update([row("reply"), row("failed", false, "t2"), row("parked", false, "t3")], 0);
  update([row("reply"), row("failed", false, "t2"), row("parked", false, "t3")], 9000);
  assert.deepEqual(events, []);
  update([row("parked")], 9001);
  update([row("failed")], 9002);
  update([row("decision")], 9003);
  assert.deepEqual(events.map((r) => r.attention), ["parked", "failed", "decision"]);
});
test("a session waiting on the person notifies at once, as its row stays bright", () => {
  const events = [];
  const update = coordinator((r) => events.push(r));
  update([row("working")], 0);
  update([row("waiting")], 1);
  assert.deepEqual(events.map((r) => r.attention), ["waiting"]);
});
test("a row whose attention becomes null or working never notifies", () => {
  const events = [];
  const update = coordinator((r) => events.push(r));
  update([row("failed")], 0);
  update([row(null)], 1);
  update([row("working")], 2);
  update([row(null)], 3);
  update([row("waiting")], 4);
  assert.deepEqual(events.map((r) => r.attention), ["waiting"]);
});
test("reply waits two seconds, and a follow-up cancels even when unread reply outranks working", () => {
  const events = [];
  const update = coordinator((r) => events.push(r));
  update([row(null)], 0);
  update([row("reply")], 100);
  update([row("reply")], 2099);
  assert.equal(events.length, 0);
  update([row("reply")], 2100);
  assert.equal(events.length, 1);
  update([row(null)], 3000);
  update([row("reply")], 4000);
  update([row("reply", true)], 4500);
  update([row("reply")], 7000);
  assert.equal(events.length, 1);
  update([row(null)], 8000);
  update([row("reply")], 9000);
  update([], 9500);
  update([], 12000);
  assert.equal(events.length, 1);
});
test("a Claude worker's follow-up cancels a pending reply, and its next reply gets its own grace period", () => {
  const events = [];
  const update = coordinator((r) => events.push(r));
  const claude = (lastReplyAt, working) => ({ id: "t1", attention: "reply", agentTurnRunning: false, sessionTurnRunning: working || undefined, working, lastReplyAt });
  update([row(null)], 0);
  update([claude(100, false)], 100);
  update([claude(100, true)], 1000);
  update([claude(100, true)], 5000);
  assert.deepEqual(events, [], "no reply notifies while the session's turn runs");
  update([claude(6000, false)], 6000);
  update([claude(6000, false)], 8000);
  assert.deepEqual(events, [claude(6000, false)]);
});
test("focused other thread gets only toast; background needs secure context and permission", () => {
  assert.equal(notificationChannel(true, "t2", "t1", true, "granted"), "toast");
  assert.equal(notificationChannel(true, "t1", "t1", true, "granted"), null);
  assert.equal(notificationChannel(false, "t1", "t1", true, "granted"), "system");
  assert.equal(notificationChannel(false, null, "t1", false, "granted"), null);
  assert.equal(notificationChannel(false, null, "t1", true, "default"), null);
  assert.equal(notificationChannel(true, null, "t1", false, "unavailable"), "toast");
});
test("a notice opens the inbox's card for what its thread waits on, and a reply, which has no card, opens the thread", () => {
  assert.equal(noticeUrl({ id: "th-0123456789ab", attention: "failed" }), "/#needs-you:th-0123456789ab:failed");
  assert.equal(noticeUrl({ id: "th-0123456789ab", attention: "decision" }), "/#needs-you:th-0123456789ab:decision");
  assert.equal(noticeUrl({ id: "th-0123456789ab", attention: "reply" }), "/threads/th-0123456789ab");
  assert.deepEqual(needSelectors("#needs-you:th-0123456789ab:waiting"), ['.need[data-thread="th-0123456789ab"][data-attention="waiting"]', '.need[data-thread="th-0123456789ab"]'],
    "the thread's card for that attention, or else any of its cards");
  for (const hash of ["", "#needs-you", "#terminal", '#needs-you:th-1"],a:failed']) assert.equal(needSelectors(hash), null, hash);
});


test("a follow-up's final reply gets its own grace period even while attention stays reply", () => {
  const events = [];
  const update = coordinator((r) => events.push(r));
  const reply = (lastReplyAt, working = false) => ({ ...row("reply", working), lastReplyAt });
  update([row(null)], 0);
  update([reply(100)], 100);
  update([reply(100, true)], 1000);
  update([reply(100, true)], 2200);
  assert.deepEqual(events, []);
  update([reply(3000)], 3000);
  update([reply(3000)], 4999);
  assert.deepEqual(events, []);
  update([reply(3000)], 5000);
  update([reply(3000)], 8000);
  assert.deepEqual(events, [reply(3000)]);
  // Even a follow-up entirely between polls is a distinct reply.
  update([reply(9000)], 9000);
  update([reply(9000)], 11000);
  assert.deepEqual(events, [reply(3000), reply(9000)]);
});

test("a page owes a seen mark once for each reply it shows, so one marked unseen elsewhere stays unseen", () => {
  const conversation = { dataset: { renderedReplyAt: "1000" } };
  assert.deepEqual(owedSeen(conversation, null), { lastReplyAt: 1000 });
  assert.equal(owedSeen(conversation, 1000), null, "the reply it marked already");
  conversation.dataset.renderedReplyAt = "2000";
  assert.deepEqual(owedSeen(conversation, 1000), { lastReplyAt: 2000 });
  assert.equal(owedSeen({ dataset: { renderedReplyAt: "" } }, null), null, "a page that shows no reply marks nothing");
  assert.equal(owedSeen(null, null), null);
});

/**
 * One dashboard tab's attention code from rows.js, run on fakes of the browser. Tabs given the same `browser` share its
 * BroadcastChannel and its one Web Lock, which the first tab to ask holds.
 */
function tab(browser, { fetch, now = () => 0, notify = () => {}, shown = () => {}, closed = () => {}, health = () => {}, caughtUp = () => {}, changed = () => {}, conversation = null, focused = true, thread = "t1", shows = (show) => show(), timeout = (ms) => AbortSignal.timeout(ms), locks = true, visible = true }) {
  const timers = [];
  const clear = (timer) => { if (timers.includes(timer)) timers.splice(timers.indexOf(timer), 1); };
  const intervals = [];
  const favicon = { href: "/assets/favicon.svg?v=0123456789ab" };
  const doc = {
    title: "Threads · Nexus",
    getElementById: (id) => id === "convo" ? conversation : null,
    querySelector: (selector) => selector === 'link[rel="icon"]' ? favicon : null,
    visibilityState: visible ? "visible" : "hidden",
    listeners: [],
    addEventListener: (kind, listener) => { if (kind === "visibilitychange") doc.listeners.push(listener); },
  };
  class Channel {
    constructor() { browser.channels.push(this); this.listeners = []; }
    addEventListener(_, listener) { this.listeners.push(listener); }
    // As a browser's channel does, each message reaches the other tabs in a task of its own, after the poster's own task.
    postMessage(data) {
      browser.posts += 1;
      const to = browser.channels.filter((other) => other !== this);
      setImmediate(() => { for (const other of to) if (browser.channels.includes(other)) for (const l of other.listeners) l({ data }); });
    }
  }
  class Events {
    constructor(url) { browser.streams.push(this); this.url = url; this.closed = false; }
    close() { this.closed = true; }
  }
  const win = { BroadcastChannel: Channel, listeners: [], addEventListener: (kind, listener) => win.listeners.push({ kind, listener }) };
  const fire = (kind, event) => { for (const l of win.listeners) if (l.kind === kind) l.listener(event); };
  let code;
  let holds = false;
  const context = {
    window: win, BroadcastChannel: Channel, crypto: { randomUUID: () => `tab-${browser.tabs += 1}` }, EventSource: Events, URLSearchParams,
    navigator: locks ? { locks: { request: (_, hold) => {
      const take = () => { holds = true; browser.locked = true; hold(); };
      if (browser.locked) browser.waiting.push(take);
      else take();
      return new Promise(() => {});
    } } } : {},
    document: doc, fetch, Date: { now },
    AbortSignal: { timeout },
    setTimeout: (f, ms) => {
      const timer = { at: now() + ms, f: () => { clear(timer); f(); } };
      timers.push(timer);
      return timer;
    },
    clearTimeout: (timer) => clear(timer),
    setInterval: (f, ms) => intervals.push({ f, ms }), health, caughtUp, changed, owedSeen,
    notifications: coordinator((row) => {
      notify(row);
      const n = rowNotice(row, { focused, current: thread, secure: true, permission: "granted", raises: !focused && code.raises(row) });
      // As health.js's showRow keeps a notice that would open a page.
      if (n.channel === "system" && n.url !== null) code.keep(row, () => closed(n.tag));
      shown(n);
    }),
    raise: (row, quiet) => shows(() => {
      const n = rowNotice(row, { focused, current: thread, secure: true, permission: "granted", raises: true });
      shown({ ...n, quiet });
      return n.channel;
    }),
    currentThread: () => thread, focused: () => focused, activeTab: () => null, api: apiOver({ fetch }),
  };
  code = startRows(context, context);
  const show = (state) => { doc.visibilityState = state; for (const l of doc.listeners) l(); };
  const focus = (on) => { focused = on; fire(on ? "focus" : "blur"); };
  // As a browser unloads a page: pagehide, then the page goes hidden, and then its channel closes.
  const close = () => {
    fire("pagehide", { persisted: false });
    doc.visibilityState = "hidden";
    for (const l of doc.listeners) l();
    browser.channels.splice(browser.channels.indexOf(close.channel), 1);
    if (!holds) return;
    browser.locked = false;
    browser.waiting.shift()?.();
  };
  close.channel = browser.channels.at(-1);
  // As a crashed tab does, it stops hearing the channel and says nothing.
  const freeze = () => browser.channels.splice(browser.channels.indexOf(close.channel), 1);
  return { ...code, doc, favicon, timers, intervals, show, focus, close, freeze };
}
const browser = () => ({ channels: [], streams: [], locked: false, waiting: [], posts: 0, tabs: 0 });
const json = (body) => ({ ok: true, text: async () => JSON.stringify(body) });
const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

test("stalled attention requests time out, release their lock and retry", async (t) => {
  for (const method of ["GET", "POST"]) for (const phase of ["headers", "body"]) {
    await t.test(`${method} stalled at ${phase}`, async () => {
      let stall = true;
      const requests = [];
      const timeouts = [];
      const conversation = { dataset: { renderedReplyAt: "1000" }, querySelector: () => null };
      const waitForAbort = (signal) => new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      const page = tab(browser(), {
        conversation,
        timeout: (ms) => { timeouts.push(ms); return AbortSignal.timeout(20); },
        fetch: async (path, options) => {
          requests.push(options.method);
          assert.ok(options.signal, "each request has a deadline");
          const stuck = stall && options.method === method;
          if (stuck && phase === "headers") return waitForAbort(options.signal);
          return { ok: true, text: () => stuck ? waitForAbort(options.signal) : Promise.resolve(options.method === "GET" ? '[{"id":"t1","attention":"reply"}]' : "") };
        },
      });
      const call = method === "GET" ? page.readRows : page.markSeen;
      const sent = () => requests.filter((m) => m === method).length;
      if (method === "POST") void call();
      await call();
      assert.equal(sent(), 1, "a call while one is stalled sends nothing");
      await new Promise((resolve) => setTimeout(resolve, 50));
      stall = false;
      await call();
      assert.equal(sent(), 2, "the next call goes out once the stalled one gave up");
      assert.ok(timeouts.every((ms) => ms === 10_000));
    });
  }
});

test("threads that need the person leave the tab's title and icon as the page set them", async () => {
  let reads = 0;
  const listed = ["failed", "decision", "parked", "limited", "reply", "waiting"].flatMap((attention) => [row(attention, false, `${attention}-1`), row(attention, false, `${attention}-2`)]);
  const leader = tab(browser(), { fetch: async () => { reads += 1; return json(listed); } });
  await settle();
  assert.ok(reads > 0, "the tab read the threads");
  assert.equal(leader.doc.title, "Threads · Nexus");
  assert.equal(leader.favicon.href, "/assets/favicon.svg?v=0123456789ab");
});

test("a hidden tab notifies from the rows the tab that follows the events read, with no request of its own", async () => {
  let now = 0;
  let listed = [{ id: "t1", title: "Fix", attention: null, working: false, lastReplyAt: null }];
  const shared = browser();
  const reads = { leader: 0, hidden: 0 };
  const notified = { leader: [], hidden: [] };
  const page = (name) => tab(shared, {
    now: () => now, notify: (row) => notified[name].push(row.attention),
    fetch: async (path) => { assert.equal(path, "/v1/threads?status=open"); reads[name] += 1; return json(listed); },
  });
  const leader = page("leader");
  const hidden = page("hidden");
  await settle();
  assert.deepEqual(reads, { leader: 2, hidden: 0 }, "the tab that took the lock reads the list for itself and for the tab that asked");
  assert.equal(shared.streams.length, 1, "only the tab that took the lock follows the events");
  const query = new URL(shared.streams[0].url, "http://nexus").searchParams;
  assert.deepEqual([query.get("follow"), query.get("since"), query.getAll("kind")],
    ["true", "latest", ["attention.changed", "thread.turn-ended", "session.turn-started", "session.turn-ended", "session.waiting", "session.ended", "health.changed"]]);
  assert.deepEqual(leader.intervals.map((i) => i.ms), [10_000], "and reads the list every 10 s for what sends no event");
  assert.deepEqual(hidden.intervals, []);

  const stream = shared.streams[0];
  listed = [{ ...listed[0], attention: "waiting" }];
  stream.onmessage({});
  await settle();
  assert.deepEqual(notified, { leader: ["waiting"], hidden: ["waiting"] }, "every tab hears a change that needs the person at once");
  assert.equal(hidden.doc.title, "Threads · Nexus", "and leaves every tab's title as the page set it");

  now = 1000;
  listed = [{ ...listed[0], attention: "reply", lastReplyAt: 1000 }];
  stream.onmessage({});
  await settle();
  assert.deepEqual(notified.hidden, ["waiting"], "a reply is held back");
  assert.deepEqual(leader.timers.map((timer) => timer.at), [3000], "the following tab reads again when the reply comes due");
  now = 3000;
  leader.timers[0].f();
  await settle();
  assert.deepEqual(notified, { leader: ["waiting", "reply"], hidden: ["waiting", "reply"] }, "every tab holds the reply back to the same moment");
  assert.equal(reads.hidden, 0, "the hidden tab read nothing");
});

test("every tab reads its page again once when the rows it shows change, and not for rows it showed already", async () => {
  let listed = [{ id: "t1", title: "Fix", attention: null, working: false, lastReplyAt: null }];
  const shared = browser();
  const changes = { leader: 0, hidden: 0 };
  const page = (name) => tab(shared, { changed: () => { changes[name] += 1; }, fetch: async () => json(listed) });
  const leader = page("leader");
  page("hidden");
  await settle();
  assert.deepEqual(changes, { leader: 0, hidden: 0 }, "the rows the page loaded with are no change");
  await leader.readRows();
  assert.deepEqual(changes, { leader: 0, hidden: 0 }, "a read that finds the same rows reads no page");
  listed = [{ ...listed[0], attention: "failed" }];
  shared.streams[0].onmessage({});
  await settle();
  assert.deepEqual(changes, { leader: 1, hidden: 1 }, "a changed row reads each tab's page once");
  await leader.readRows();
  assert.deepEqual(changes, { leader: 1, hidden: 1 });
});

test("the tab that follows the events reads every second while a turn runs over an unread reply, as its stop sends no event", async () => {
  let now = 0;
  let listed = [{ id: "t1", title: "Fix", attention: null, working: false, lastReplyAt: null }];
  const notified = [];
  const leader = tab(browser(), { now: () => now, notify: (row) => notified.push(row.attention), fetch: async () => json(listed) });
  await settle();
  listed = [{ ...listed[0], attention: "reply", working: true, lastReplyAt: 100 }];
  now = 100;
  await leader.readRows();
  assert.deepEqual(leader.timers.map((timer) => timer.at), [1100]);
  listed = [{ ...listed[0], working: false }];
  now = 1100;
  leader.timers.at(-1).f();
  await settle();
  assert.deepEqual(leader.timers.map((timer) => timer.at), [3100], "the stop holds the reply back 2 s");
  now = 3100;
  leader.timers.at(-1).f();
  await settle();
  assert.deepEqual(notified, ["reply"]);
  assert.deepEqual(leader.timers, [], "and nothing more to read for");
});

test("the tab that follows the events reads again a second after a read failed", async () => {
  let fail = true;
  let read = 0;
  const shared = browser();
  const leader = tab(shared, { fetch: async () => { if (fail) throw new Error("connection reset"); read += 1; return json([{ id: "t1", attention: "failed" }]); } });
  await settle();
  assert.deepEqual(leader.timers.map((timer) => timer.at), [1000]);
  fail = false;
  leader.timers[0].f();
  await settle();
  assert.equal(read, 1);
  assert.deepEqual(leader.timers, [], "and stops retrying once it reads");
});

test("over plain HTTP, with no Web Locks, a visible tab follows the events itself and a hidden one holds no stream", async () => {
  const shared = browser();
  const reads = { visible: 0, hidden: 0 };
  const page = (name) => tab(shared, { locks: false, visible: name === "visible", fetch: async () => { reads[name] += 1; return json([]); } });
  const visible = page("visible");
  const hidden = page("hidden");
  await settle();
  assert.equal(shared.streams.length, 1, "only the visible tab follows the events");
  const query = new URL(shared.streams[0].url, "http://nexus").searchParams;
  assert.deepEqual(query.getAll("kind"), ["attention.changed", "thread.turn-ended", "session.turn-started", "session.turn-ended", "session.waiting", "session.ended", "health.changed"]);
  for (const each of [visible, hidden]) assert.deepEqual(each.intervals.map((i) => i.ms), [10_000], "every tab reads the list every 10 s, not every second");
  assert.deepEqual(reads, { visible: 1, hidden: 1 }, "each tab reads the list once as it loads");

  shared.streams[0].onmessage({});
  await settle();
  assert.equal(reads.visible, 2, "an event reads the list");
  visible.show("hidden");
  assert.ok(shared.streams[0].closed, "a tab that is hidden closes its stream");
  visible.show("visible");
  assert.equal(shared.streams.length, 2, "and opens another on return");
  assert.equal(shared.streams[1].closed, false);
  hidden.show("visible");
  assert.equal(shared.streams.length, 3);
  assert.equal(shared.posts, 0, "no tab hands rows to another");
});

test("a page marks each reply it shows seen once, so one marked unseen elsewhere stays unseen", async () => {
  const posts = [];
  const conversation = { dataset: { renderedReplyAt: "1000" }, querySelector: () => null };
  const page = tab(browser(), {
    conversation,
    fetch: async (path, options) => {
      if (options.method === "POST") posts.push([path, JSON.parse(options.body)]);
      return json([]);
    },
  });
  for (let i = 0; i < 5; i += 1) await page.markSeen();
  assert.deepEqual(posts, [["/v1/threads/t1/seen", { lastReplyAt: 1000 }]], "once, however long the page stays focused");
  conversation.dataset.renderedReplyAt = "2000";
  await page.markSeen();
  await page.markSeen();
  assert.deepEqual(posts.at(-1), ["/v1/threads/t1/seen", { lastReplyAt: 2000 }], "a newer reply shown is marked");
  assert.equal(posts.length, 2);
});

test("a usage-limit stop notifies at once, where the reply that recorded it would wait", () => {
  const events = [];
  const update = coordinator((r) => events.push(r));
  update([row("working")], 0);
  update([row("limited")], 100);
  update([row("limited")], 5000);
  assert.deepEqual(events.map((r) => r.attention), ["limited"]);
});

test("a check's change reaches every tab from the one that follows the events, and reads no rows", async () => {
  const shared = browser();
  let reads = 0;
  const heard = { leader: [], hidden: [] };
  const page = (name) => tab(shared, { health: (change) => heard[name].push(change.status), fetch: async () => { reads += 1; return json([]); } });
  page("leader");
  page("hidden");
  await settle();
  const before = reads;
  shared.streams[0].onmessage({ data: JSON.stringify({ id: "9", time: 0, thread: null, project: null, kind: "health.changed", payload: { id: 4, node: null, name: "backup", from: "ok", status: "warn", text: "the run failed" } }) });
  await settle();
  assert.deepEqual(heard, { leader: ["warn"], hidden: ["warn"] });
  assert.equal(reads, before);
  shared.streams[0].onmessage({ data: JSON.stringify({ id: "10", time: 0, thread: "t1", project: "p", kind: "attention.changed", payload: { attention: "waiting" } }) });
  await settle();
  assert.equal(reads, before + 1, "a row's event still reads the rows");
});

test("a follower whose stream opens again hands every tab the changes it missed while it was down, and its first open hands none", async () => {
  const shared = browser();
  const heard = { leader: [], hidden: [] };
  const catchUps = [];
  const page = (name) => tab(shared, { health: (change) => heard[name].push(change.id), caughtUp: (hand) => catchUps.push(hand), fetch: async () => json([]) });
  const leader = page("leader");
  page("hidden");
  await settle();
  shared.streams[0].onopen();
  assert.equal(catchUps.length, 0, "the page it loaded shows every change before its first stream");
  shared.streams[0].onerror();
  for (const timer of leader.timers.splice(0)) timer.f();
  assert.equal(shared.streams.length, 2);
  shared.streams[1].onopen();
  assert.equal(catchUps.length, 1);
  catchUps[0]({ id: 7, node: null, name: "backup", from: "ok", status: "warn", text: "the run failed" });
  await settle();
  assert.deepEqual(heard, { leader: [7], hidden: [7] });
});

test("three hidden tabs raise one system notification for a change, tagged with the thread and its attention", async () => {
  let listed = [{ id: "t1", title: "Fix", attention: null, working: false, lastReplyAt: null }];
  const shared = browser();
  const raised = [];
  const page = (name, thread) => tab(shared, { focused: false, visible: false, thread, shown: (n) => { if (n.channel !== null) raised.push({ name, ...n }); }, fetch: async () => json(listed) });
  page("leader", null);
  page("home", null);
  page("other", "t2");
  await settle();
  listed = [{ ...listed[0], attention: "waiting" }];
  shared.streams[0].onmessage({});
  await settle();
  assert.deepEqual(raised, [{ name: "leader", channel: "system", title: "Fix", body: "waiting for input", url: "/#needs-you:t1:waiting", tag: "t1:waiting" }],
    "the tab that follows the events raises it, as no tab shows the thread");
});

test("a hidden tab on the thread raises its notice, whose click only brings that tab forward", async () => {
  let listed = [{ id: "t1", title: "Fix", attention: null, working: false, lastReplyAt: null }];
  const shared = browser();
  const raised = [];
  const page = (name, thread) => tab(shared, { focused: false, visible: false, thread, shown: (n) => { if (n.channel !== null) raised.push({ name, ...n }); }, fetch: async () => json(listed) });
  page("leader", null);
  page("on-thread", "t1");
  page("other", "t2");
  await settle();
  listed = [{ ...listed[0], attention: "failed" }];
  shared.streams[0].onmessage({});
  await settle();
  assert.deepEqual(raised.map((n) => [n.name, n.channel, n.url, n.tag]), [["on-thread", "system", null, "t1:failed"]]);
});

test("while a tab has focus no tab raises a system notification, and one on the thread shows no notice at all", async () => {
  let listed = [{ id: "t1", title: "Fix", attention: null, working: false, lastReplyAt: null }, { id: "t2", title: "Docs", attention: null, working: false, lastReplyAt: null }];
  const shared = browser();
  const raised = [];
  const page = (name, thread, focused) => tab(shared, { focused, visible: focused, thread, shown: (n) => { if (n.channel !== null) raised.push([name, n.channel, n.tag]); }, fetch: async () => json(listed) });
  page("leader", null, false);
  const looking = page("looking", "t1", false);
  page("other", "t2", false);
  await settle();
  looking.focus(true);
  await settle();
  listed = [{ ...listed[0], attention: "decision" }, listed[1]];
  shared.streams[0].onmessage({});
  await settle();
  assert.deepEqual(raised, [], "the focused tab shows the thread, and the hidden ones leave it to that tab");
  listed = [listed[0], { ...listed[1], attention: "failed" }];
  shared.streams[0].onmessage({});
  await settle();
  assert.deepEqual(raised, [["looking", "toast", "t2:failed"]], "another thread's notice is the focused tab's toast alone");
  looking.focus(false);
  await settle();
  listed = [{ ...listed[0], attention: "parked" }, listed[1]];
  shared.streams[0].onmessage({});
  await settle();
  assert.deepEqual(raised.at(-1), ["looking", "system", "t1:parked"], "once the person looks away, the tab on the thread raises it");
  assert.equal(raised.length, 2);
});

test("a tab that closes leaves its notices to the tabs still open", async () => {
  let listed = [{ id: "t1", title: "Fix", attention: null, working: false, lastReplyAt: null }];
  const shared = browser();
  const raised = [];
  const page = (name, thread) => tab(shared, { focused: false, visible: false, thread, shown: (n) => { if (n.channel !== null) raised.push(n.name ?? name); }, fetch: async () => json(listed) });
  page("leader", null);
  const leaving = page("on-thread", "t1");
  await settle();
  leaving.close();
  await settle();
  listed = [{ ...listed[0], attention: "waiting" }];
  shared.streams[0].onmessage({});
  await settle();
  assert.deepEqual(raised, ["leader"]);
});

const hiddenTabs = (listed) => {
  const shared = browser();
  const raised = [];
  const page = (name, thread, options = {}) => tab(shared, { focused: false, visible: false, thread, shown: (n) => { if (n.channel !== null) raised.push([name, n.tag]); }, fetch: async () => json(listed()), ...options });
  return { shared, raised, page };
};

test("a tab that opens on the thread as it changes raises that change, though it read the change as its first state", async () => {
  let listed = [{ id: "t1", title: "Fix", attention: null, working: false, lastReplyAt: null }];
  const { raised, page } = hiddenTabs(() => listed);
  page("leader", null);
  await settle();
  listed = [{ ...listed[0], attention: "waiting" }];
  page("newcomer", "t1");
  await settle();
  assert.deepEqual(raised, [["newcomer", "t1:waiting"]]);
});

test("a reply held back while a tab opens on its thread is raised by that tab once it comes due", async () => {
  let now = 0;
  let listed = [{ id: "t1", title: "Fix", attention: null, working: false, lastReplyAt: null }];
  const { shared, raised, page } = hiddenTabs(() => listed);
  const leader = page("leader", null, { now: () => now });
  await settle();
  listed = [{ ...listed[0], attention: "reply", lastReplyAt: 1 }];
  shared.streams[0].onmessage({});
  await settle();
  page("newcomer", "t1", { now: () => now });
  await settle();
  now = 2000;
  leader.timers.find((timer) => timer.at === 2000).f();
  await settle();
  assert.deepEqual(raised, [["newcomer", "t1:reply"]]);
});

test("a notice handed to a tab that closes before it hears it, or never answers, is raised by the tab that handed it", async (t) => {
  for (const how of ["closes", "never answers"]) await t.test(how, async () => {
    let listed = [{ id: "t1", title: "Fix", attention: null, working: false, lastReplyAt: null }];
    const { shared, raised, page } = hiddenTabs(() => listed);
    const leader = page("leader", null);
    const leaving = page("on-thread", "t1");
    await settle();
    listed = [{ ...listed[0], attention: "failed" }];
    shared.streams[0].onmessage({});
    if (how === "closes") leaving.close();
    else leaving.freeze();
    await settle();
    if (how === "never answers") {
      assert.deepEqual(raised, [], "the leader waits for the tab on the thread to answer");
      assert.deepEqual(leader.timers.map((timer) => timer.at), [1000]);
      leader.timers[0].f();
    }
    assert.deepEqual(raised, [["leader", "t1:failed"]]);
  });
});

test("a tab on the thread that closes before its notice shows leaves it to the tab that handed it", async () => {
  let listed = [{ id: "t1", title: "Fix", attention: null, working: false, lastReplyAt: null }];
  const { shared, raised, page } = hiddenTabs(() => listed);
  page("leader", null);
  const leaving = page("on-thread", "t1", { shows: () => new Promise(() => {}) });
  await settle();
  listed = [{ ...listed[0], attention: "failed" }];
  shared.streams[0].onmessage({});
  await settle();
  assert.deepEqual(raised, [], "the tab on the thread is still loading what shows it");
  leaving.close();
  await settle();
  assert.deepEqual(raised, [["leader", "t1:failed"]]);
});

test("a notice taken back once a tab has focus raises no system notification, as the person is looking at the page", async () => {
  let listed = [{ id: "t1", title: "Fix", attention: null, working: false, lastReplyAt: null }];
  const { shared, raised, page } = hiddenTabs(() => listed);
  const leader = page("leader", null);
  const silent = page("on-thread", "t1");
  const other = page("other", "t2");
  await settle();
  silent.freeze();
  listed = [{ ...listed[0], attention: "failed" }];
  shared.streams[0].onmessage({});
  await settle();
  other.focus(true);
  await settle();
  leader.timers.find((timer) => timer.at === 1000).f();
  assert.deepEqual(raised, []);
});

test("when the tab that follows the events closes, the tab that takes the lock raises the next notice, once", async () => {
  let listed = [{ id: "t1", title: "Fix", attention: null, working: false, lastReplyAt: null }, { id: "t2", title: "Docs", attention: null, working: false, lastReplyAt: null }];
  const { shared, raised, page } = hiddenTabs(() => listed);
  const leader = page("leader", null);
  page("next", null);
  page("on-thread", "t1");
  await settle();
  leader.close();
  await settle();
  assert.equal(shared.streams.length, 2, "the next tab in line follows the events");
  listed = [{ ...listed[0], attention: "failed" }, { ...listed[1], attention: "decision" }];
  shared.streams[1].onmessage({});
  await settle();
  assert.deepEqual(raised.sort(), [["next", "t2:decision"], ["on-thread", "t1:failed"]]);
});

test("the tab that raises a thread's notice is the one on the thread, else the one that follows the events, and none while one has focus", () => {
  const tabs = [{ id: "b", thread: null, focused: false, leading: true }, { id: "c", thread: "t2", focused: false, leading: false }, { id: "d", thread: "t1", focused: false, leading: false }];
  assert.equal(raiser(tabs, "t1"), "d");
  assert.equal(raiser(tabs, "t3"), "b");
  assert.equal(raiser([...tabs, { id: "a", thread: "t1", focused: false, leading: false }], "t1"), "a", "the first of the thread's tabs by ID");
  assert.equal(raiser(tabs.filter((t) => !t.leading), "t3"), "c", "a tab that has not yet heard from the follower picks by ID");
  assert.equal(raiser([...tabs, { id: "e", thread: "t2", focused: true, leading: false }], "t1"), null);
  assert.equal(notificationChannel(false, null, "t1", true, "granted", false), null, "a background tab that does not raise shows nothing");
  assert.deepEqual(rowNotice({ id: "t1", title: "Fix", attention: "reply" }, { focused: false, current: "t1", secure: true, permission: "granted", raises: true }),
    { channel: "system", title: "Fix", body: "new reply", url: null, tag: "t1:reply" });
});

test("a system notification's click opens its page, unless the tab already shows the thread, where it only comes forward", async (t) => {
  const shown = [];
  class Notification {
    constructor(title, options) { Object.assign(this, { title, options, open: true }); shown.push(this); }
    close() { this.open = false; }
  }
  const assigned = [];
  let focuses = 0;
  const globals = { location: { assign: (url) => assigned.push(url) }, window: { focus: () => { focuses += 1; } }, Notification };
  const before = Object.fromEntries(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const [k, v] of Object.entries(globals)) Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  t.after(() => { for (const [k, d] of Object.entries(before)) d === undefined ? delete globalThis[k] : Object.defineProperty(globalThis, k, d); });
  await notice("system", "Fix", "waiting for input", null, "t1:waiting");
  await notice("system", "Docs", "failed", "/#needs-you:t2:failed", "t2:failed");
  assert.deepEqual(shown.map((n) => n.options), [{ body: "waiting for input", tag: "t1:waiting", renotify: true }, { body: "failed", tag: "t2:failed", renotify: true }]);
  shown[0].onclick();
  assert.deepEqual([focuses, assigned, shown[0].open], [1, [], false], "the tab on the thread keeps its page, draft and terminal");
  shown[1].onclick();
  assert.deepEqual([focuses, assigned], [2, ["/#needs-you:t2:failed"]]);
});

test("the notifications control reads the browser's permission, and asks for it only while unasked", async () => {
  const control = (permission, { secure = true, ask = permission } = {}) => {
    const status = { listeners: [], addEventListener: (_, l) => status.listeners.push(l) };
    const Notification = { permission, requestPermission: async () => { Notification.permission = ask; return ask; } };
    const window = secure ? { isSecureContext: true, Notification } : { isSecureContext: false };
    const button = { textContent: "", disabled: true };
    permissionControl(button, { window, navigator: { permissions: { query: async () => status } } });
    return { button, Notification, status };
  };
  const read = ({ textContent, disabled }) => [textContent, disabled];
  assert.deepEqual(read(control("granted").button), ["System notifications on", true]);
  assert.deepEqual(read(control("denied").button), ["System notifications blocked in the browser's site settings", true]);
  assert.deepEqual(read(control("default", { secure: false }).button), ["System notifications need HTTPS", true]);
  const unasked = control("default", { ask: "granted" });
  assert.deepEqual(read(unasked.button), ["Enable system notifications", false]);
  await unasked.button.onclick();
  assert.deepEqual(read(unasked.button), ["System notifications on", true], "the answer shows once the person gives it");
  await settle();
  unasked.Notification.permission = "denied";
  for (const l of unasked.status.listeners) l();
  assert.deepEqual(read(unasked.button), ["System notifications blocked in the browser's site settings", true], "a change in the site settings shows too");
});

test("a click on a notice that a tab on its thread did not take over opens a new tab, and keeps the clicked tab's page", async (t) => {
  const notifications = [];
  class Notification {
    constructor(title, options) { Object.assign(this, { title, options }); notifications.push(this); }
    close() {}
  }
  const assigned = [];
  const opened = [];
  let focuses = 0;
  const globals = { location: { assign: (url) => assigned.push(url) }, window: { focus: () => { focuses += 1; }, open: (url, target) => opened.push([url, target]) }, Notification };
  const before = Object.fromEntries(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const [k, v] of Object.entries(globals)) Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  t.after(() => { for (const [k, d] of Object.entries(before)) d === undefined ? delete globalThis[k] : Object.defineProperty(globalThis, k, d); });

  let listed = [{ id: "t1", title: "Fix", attention: null, working: false, lastReplyAt: null }];
  const shared = browser();
  const shown = [];
  const leader = tab(shared, { focused: false, visible: false, thread: null, shown: (n) => { if (n.channel !== null) shown.push(n); }, fetch: async () => json(listed) });
  await settle();
  const click = async () => {
    const n = shown.at(-1);
    await notice(n.channel, n.title, n.body, n.url, n.tag, { elsewhere: () => leader.elsewhere("t1") });
    notifications.at(-1).onclick();
    await settle();
  };
  listed = [{ ...listed[0], attention: "failed" }];
  shared.streams[0].onmessage({});
  await settle();
  assert.equal(shown.at(-1).url, "/#needs-you:t1:failed");
  await click();
  assert.deepEqual([assigned, opened, focuses], [["/#needs-you:t1:failed"], [], 1], "with no tab on the thread, the click opens the notice's page in its tab");

  listed = [{ ...listed[0], attention: "decision" }];
  shared.streams[0].onmessage({});
  await settle();
  tab(shared, { focused: false, visible: false, thread: "t1", fetch: async () => json(listed) });
  await settle();
  await click();
  assert.deepEqual([assigned.length, opened, focuses], [1, [["/#needs-you:t1:decision", "_blank"]], 2], "the clicked tab comes forward, keeps its page and opens the notice's in a new tab");
});

test("a tab that comes to show a thread takes over the notice another tab raised for it, so the click lands on the thread", async () => {
  let listed = [{ id: "t1", title: "Fix", attention: null, working: false, lastReplyAt: null }];
  const { shared, raised, page } = hiddenTabs(() => listed);
  const seen = [];
  page("leader", null);
  await settle();
  listed = [{ ...listed[0], attention: "decision" }];
  shared.streams[0].onmessage({});
  await settle();
  assert.deepEqual(raised, [["leader", "t1:decision"]]);
  page("opened", "t1", { shown: (n) => { if (n.channel !== null) seen.push(n); } });
  await settle();
  assert.deepEqual(seen.map((n) => [n.channel, n.url, n.tag, n.quiet]), [["system", null, "t1:decision", true]],
    "the tab on the thread raises it again under its tag, without a new alert, and its click opens no page");
  page("again", "t1");
  await settle();
  assert.equal(seen.length, 1, "a notice is taken over once");
});

test("a notice raised again quietly replaces its tag without a new alert, and a click or close ends it", async (t) => {
  const notifications = [];
  class Notification {
    constructor(title, options) { Object.assign(this, { title, options }); notifications.push(this); }
    close() {}
  }
  const globals = { location: { assign: () => {} }, window: { focus: () => {} }, Notification };
  const before = Object.fromEntries(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const [k, v] of Object.entries(globals)) Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  t.after(() => { for (const [k, d] of Object.entries(before)) d === undefined ? delete globalThis[k] : Object.defineProperty(globalThis, k, d); });
  let ended = 0;
  await notice("system", "Fix", "needs your decision", null, "t1:decision", { quiet: true, ended: () => { ended += 1; } });
  assert.deepEqual(notifications[0].options, { body: "needs your decision", tag: "t1:decision", renotify: false });
  notifications[0].onclick();
  notifications[0].onclose();
  assert.equal(ended, 2);
});

test("a tab focused on the thread as it opens retires the notice another tab raised for it, which no later tab raises again", async () => {
  let listed = [{ id: "t1", title: "Fix", attention: null, working: false, lastReplyAt: null }];
  const { shared, raised, page } = hiddenTabs(() => listed);
  const closed = [];
  page("leader", null, { closed: (tag) => closed.push(tag) });
  await settle();
  listed = [{ ...listed[0], attention: "decision" }];
  shared.streams[0].onmessage({});
  await settle();
  const looking = page("looking", "t1", { focused: true, visible: true });
  await settle();
  assert.deepEqual(closed, ["t1:decision"], "the person reads the thread, so its notice goes");
  looking.focus(false);
  page("later", "t1");
  await settle();
  assert.deepEqual(raised, [["leader", "t1:decision"]], "and neither the blur nor a later tab brings it back");
});

test("a notice whose thread's attention moved on is no longer handed to a tab that comes to show the thread", async () => {
  let listed = [{ id: "t1", title: "Fix", attention: null, working: false, lastReplyAt: null }];
  const { shared, raised, page } = hiddenTabs(() => listed);
  page("leader", null);
  await settle();
  listed = [{ ...listed[0], attention: "decision" }];
  shared.streams[0].onmessage({});
  await settle();
  listed = [{ ...listed[0], attention: "working" }];
  shared.streams[0].onmessage({});
  await settle();
  page("opened", "t1");
  await settle();
  assert.deepEqual(raised, [["leader", "t1:decision"]]);
});

test("a handed notice whose need newer rows no longer show is not raised by the tab that handed it", async (t) => {
  const change = {
    "work resumed": (row) => ({ ...row, working: true }),
    "a newer reply came": (row) => ({ ...row, lastReplyAt: 9 }),
    "the reply was seen": (row) => ({ ...row, attention: null }),
  };
  for (const [name, after] of Object.entries(change)) for (const ending of ["the fallback fires", "the tab leaves"]) await t.test(`${name}, then ${ending}`, async () => {
    let now = 0;
    let listed = [{ id: "t1", title: "Fix", attention: null, working: false, lastReplyAt: null }];
    const { shared, raised, page } = hiddenTabs(() => listed);
    const leader = page("leader", null, { now: () => now });
    const silent = page("on-thread", "t1", { now: () => now, shows: () => new Promise(() => {}) });
    await settle();
    listed = [{ ...listed[0], attention: "reply", lastReplyAt: 1 }];
    shared.streams[0].onmessage({});
    await settle();
    now = 2000;
    leader.timers.find((timer) => timer.at === 2000).f();
    await settle();
    assert.equal(leader.timers.filter((timer) => timer.at === 3000).length, 1, "the reply is handed to the tab on the thread");
    listed = [after(listed[0])];
    await leader.readRows();
    await settle();
    if (ending === "the fallback fires") for (const timer of leader.timers.filter((timer) => timer.at === 3000)) timer.f();
    else silent.close();
    await settle();
    assert.deepEqual(raised, []);
  });
});

test("rows.js cancels a pending 3 s stream reconnect timer when superseded by hiding, reconnecting, or another error", async () => {
  let reads = 0;
  const shared = browser();
  const visible = tab(shared, { locks: false, visible: true, fetch: async () => { reads += 1; return json([]); } });
  await settle();
  const readsBefore = reads;
  assert.equal(shared.streams.length, 1);

  shared.streams[0].onerror();
  assert.deepEqual(visible.timers.map((t) => t.at), [3000], "onerror schedules one 3 s retry");

  visible.show("hidden");
  assert.deepEqual(visible.timers, [], "hiding a plain-HTTP tab cancels the pending reconnect timer");

  visible.show("visible");
  assert.equal(shared.streams.length, 2, "returning visible opens a fresh stream immediately");
  shared.streams[1].onerror();
  assert.deepEqual(visible.timers.map((t) => t.at), [3000]);
  visible.show("visible");
  assert.equal(shared.streams.length, 3, "reconnecting early supersedes the pending retry");
  assert.deepEqual(visible.timers, [], "and cancels the superseded 3 s timer");
  assert.equal(reads, readsBefore, "no extra read ran from a cancelled timer");
});

test("markSeen immediately sends a newer renderedReplyAt that arrives while an earlier mark is in flight", async () => {
  const posts = [];
  const pending = [];
  const conversation = { dataset: { renderedReplyAt: "1000" }, querySelector: () => null };
  const page = tab(browser(), {
    conversation,
    fetch: (path, options) => {
      if (options.method === "POST") {
        posts.push(JSON.parse(options.body));
        return new Promise((resolve) => pending.push(() => resolve(json(null))));
      }
      return Promise.resolve(json([]));
    },
  });
  const first = page.markSeen();
  await settle();
  assert.deepEqual(posts, [{ lastReplyAt: 1000 }]);
  conversation.dataset.renderedReplyAt = "2000";
  await page.markSeen();
  assert.equal(posts.length, 1, "waits for the in-flight mark");
  pending.shift()();
  await first;
  await settle();
  assert.deepEqual(posts, [{ lastReplyAt: 1000 }, { lastReplyAt: 2000 }], "marks the newer reply as soon as the first completes");
  pending.shift()();
  await settle();
});
