import { test } from "node:test";
import assert from "node:assert/strict";

const listeners = new Map();
const posted = [];
const replies = new Map();
const statusEl = { textContent: "", hidden: true };
const errorEl = {
  textContent: "",
  hidden: true,
  children: [],
  replaceChildren(...nodes) {
    this.children = nodes;
    this.textContent = nodes.map((n) => typeof n === "string" ? n : n.textContent).join("");
  },
};
const promptText = { id: "prompt-text", value: "", form: { dataset: { thread: "th-1" } } };

const byId = new Map([
  ["action-status", statusEl],
  ["action-error", errorEl],
  ["prompt-text", promptText],
]);

Object.assign(globalThis, {
  Element: class {},
  HTMLImageElement: class {},
  EventSource: { OPEN: 1, CLOSED: 2 },
  location: { href: "http://nexus.test/threads/th-1", pathname: "/threads/th-1", search: "", reload() {} },
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  addEventListener() {},
  setTimeout: (fn) => { setImmediate(fn); return 1; },
  clearTimeout() {},
  DOMParser: class {
    parseFromString() {
      return { querySelector: () => null, querySelectorAll: () => [], getElementById: () => null };
    }
  },
  fetch: async (url, init = {}) => {
    const path = String(url);
    if (init.method === "POST" && path.endsWith("/messages")) {
      const body = JSON.parse(init.body);
      posted.push({ path, body });
    }
    const queue = replies.get(`${init.method ?? "GET"} ${path}`);
    if (queue !== undefined && queue.length > 0) {
      const [status, body] = queue.shift();
      return { ok: status < 300, status, headers: new Headers(), text: async () => JSON.stringify(body) };
    }
    return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ sent: true }) };
  },
  document: {
    documentElement: { dataset: {} },
    body: { append() {} },
    activeElement: null,
    getElementById: (id) => byId.get(id) ?? null,
    querySelector: (s) => s === "main" ? { dataset: { pollMs: "60000" } } : null,
    querySelectorAll: () => [],
    createElement: (tag) => ({ tag, textContent: "", children: [], style: {}, dataset: {}, append(...c) { this.children.push(...c); }, setAttribute() {}, addEventListener() {} }),
    addEventListener: (type, fn) => listeners.set(type, [...listeners.get(type) ?? [], fn]),
  },
});

await import("./composer.js");

function makeForm(dataset, text) {
  const button = { disabled: false };
  const form = {
    id: "prompt",
    dataset,
    elements: { text: { value: text } },
    matches: (selector) => selector === "#prompt",
    querySelectorAll: (selector) => selector === "button[type=submit]" ? [button] : [],
  };
  promptText.form = form;
  promptText.value = text;
  return form;
}

async function submit(form) {
  for (const fn of listeners.get("submit") ?? []) {
    await fn({ target: form, preventDefault() {} });
  }
}

test("a Codex worker's composer sends /help while a Claude Code worker's refuses it", async () => {
  posted.length = 0;
  errorEl.textContent = "";
  errorEl.hidden = true;

  const codex = makeForm({ thread: "th-codex", worker: "Codex" }, "/help");
  await submit(codex);
  assert.equal(posted.length, 1, "Codex sends /help instead of refusing it");
  assert.equal(posted[0].path, "/v1/threads/th-codex/messages");
  assert.equal(posted[0].body.text, "/help");
  assert.equal(errorEl.hidden, true);

  const claude = makeForm({ thread: "th-claude", worker: "Claude", terminalSlash: "" }, "/help");
  await submit(claude);
  assert.equal(posted.length, 1, "Claude Code does not send /help");
  assert.equal(errorEl.hidden, false);
  assert.match(errorEl.textContent, /\/help opens a picker that only keys drive.*nexus attach th-claude/);
});

test("the waking notice names the thread's worker, not Claude", async () => {
  posted.length = 0;
  const seenStatuses = [];
  const origStatus = Object.getOwnPropertyDescriptor(statusEl, "textContent");
  let current = "";
  Object.defineProperty(statusEl, "textContent", {
    configurable: true,
    get: () => current,
    set: (v) => { current = v; if (v !== "") seenStatuses.push(v); },
  });
  try {
    replies.set("POST /v1/threads/th-codex/messages", [
      [409, { error: "pylon is paused", code: "not-running", retryable: true }],
      [200, { sent: true }],
    ]);
    replies.set("GET /v1/threads/th-codex", [
      [200, { thread: { status: "active" }, pylon: { actualState: "paused" } }],
    ]);
    await submit(makeForm({ thread: "th-codex", worker: "Codex" }, "run the tests"));
    assert.deepEqual(seenStatuses, ["Waking the pylon. The message sends once Codex runs."]);
  } finally {
    if (origStatus !== undefined) Object.defineProperty(statusEl, "textContent", origStatus);
  }
});

test("the composer branches on refusal codes rather than bare 422 and 503 statuses", async () => {
  posted.length = 0;
  replies.set("POST /v1/threads/th-codex/messages", [
    [422, { error: "an earlier send failed partway", code: "send-uncertain", retryable: false }],
    [200, { sent: true }],
  ]);
  await submit(makeForm({ thread: "th-codex", worker: "Codex" }, "retry me"));
  assert.match(errorEl.textContent, /^an earlier send failed partway/);
  await submit(makeForm({ thread: "th-codex", worker: "Codex" }, "retry me"));
  assert.notEqual(posted[0].body.requestId, posted[1].body.requestId, "send-uncertain drops the request ID");

  posted.length = 0;
  replies.set("POST /v1/threads/th-codex/messages", [
    [422, { error: "other unprocessable refusal", code: null, retryable: false }],
    [200, { sent: true }],
  ]);
  await submit(makeForm({ thread: "th-codex", worker: "Codex" }, "keep id"));
  assert.match(errorEl.textContent, /^The message was not sent: other unprocessable refusal/);
  await submit(makeForm({ thread: "th-codex", worker: "Codex" }, "keep id"));
  assert.equal(posted[0].body.requestId, posted[1].body.requestId, "an unprocessable refusal without send-uncertain keeps the request ID");

  posted.length = 0;
  replies.set("POST /v1/threads/th-codex/messages", [
    [503, { error: "probe unreachable, may still reach Codex", code: "probe-unreachable", retryable: false }],
    [200, { sent: true }],
  ]);
  await submit(makeForm({ thread: "th-codex", worker: "Codex" }, "probe down"));
  assert.match(errorEl.textContent, /^probe unreachable, may still reach Codex/);
  await submit(makeForm({ thread: "th-codex", worker: "Codex" }, "probe down"));
  assert.equal(posted[0].body.requestId, posted[1].body.requestId, "probe-unreachable keeps the request ID");
});
