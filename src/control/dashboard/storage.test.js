import { test } from "node:test";
import assert from "node:assert/strict";
import { keeping, lastActive, storageKeys } from "./contract.ts";

test("readJson and writeJson round-trip JSON, remove on null, and survive missing, corrupt, or refusing storage", () => {
  const items = new Map();
  const store = keeping(() => ({
    getItem: (k) => items.get(k) ?? null,
    setItem: (k, v) => void items.set(k, String(v)),
    removeItem: (k) => void items.delete(k),
  }));

  assert.deepEqual(store.readJson(storageKeys.folded, []), [], "missing key returns fallback");
  store.writeJson(storageKeys.folded, ["group-acme", "group-beta"]);
  assert.deepEqual(store.readJson(storageKeys.folded, []), ["group-acme", "group-beta"]);

  items.set(storageKeys.folded, "{not valid json");
  assert.deepEqual(store.readJson(storageKeys.folded, ["fallback"]), ["fallback"], "corrupt JSON returns fallback");

  store.writeJson(storageKeys.folded, null);
  assert.equal(items.has(storageKeys.folded), false, "writing null removes the key");

  const quotaExceeded = () => { throw new DOMException("Quota exceeded.", "QuotaExceededError"); };
  const full = keeping(() => ({ getItem: quotaExceeded, setItem: quotaExceeded, removeItem: quotaExceeded }));
  assert.doesNotThrow(() => full.writeJson(storageKeys.folded, ["group-acme"]));
  assert.doesNotThrow(() => full.writeJson(storageKeys.folded, null));
  assert.deepEqual(full.readJson(storageKeys.folded, { ok: false }), { ok: false });

  const missing = keeping(() => undefined);
  assert.doesNotThrow(() => missing.writeJson(storageKeys.folded, ["group-acme"]));
  assert.deepEqual(missing.readJson(storageKeys.folded, []), []);
});

test("lastActive considers createdAt, human activity, agent activity, and lastReplyAt, matching shell.ts", async () => {
  const { lastActive: shellLastActive } = await import("./shell.ts");
  assert.equal(lastActive({ createdAt: 10, lastHumanActivityAt: 20, lastAgentActivityAt: 30, lastReplyAt: 50 }), 50);
  assert.equal(lastActive({ createdAt: 10, lastHumanActivityAt: 40, lastAgentActivityAt: 30, lastReplyAt: null }), 40);
  assert.equal(lastActive({ createdAt: 15 }), 15);
  for (const sample of [
    { createdAt: 10, lastHumanActivityAt: 20, lastAgentActivityAt: 30, lastReplyAt: 50 },
    { createdAt: 10, lastHumanActivityAt: 40, lastAgentActivityAt: 30, lastReplyAt: null },
    { createdAt: 100, lastHumanActivityAt: 20, lastAgentActivityAt: 30, lastReplyAt: undefined },
    { createdAt: 10, lastHumanActivityAt: 20, lastAgentActivityAt: 90, lastReplyAt: 80 },
  ]) {
    assert.equal(lastActive(sample), shellLastActive(sample));
  }
});
