import { test } from "node:test";
import assert from "node:assert/strict";
import { parseOAuthErrorCode, pendingOAuthSlot } from "./oauth-flow.ts";

test("parseOAuthErrorCode accepts safe OAuth error codes and rejects non-strings, empty strings, and arbitrary text", () => {
  assert.equal(parseOAuthErrorCode("invalid_grant"), "invalid_grant");
  assert.equal(parseOAuthErrorCode("access_denied"), "access_denied");
  assert.equal(parseOAuthErrorCode("error_2"), "error_2");
  assert.equal(parseOAuthErrorCode(""), null);
  assert.equal(parseOAuthErrorCode("Invalid_Grant"), null);
  assert.equal(parseOAuthErrorCode("invalid grant with secret"), null);
  assert.equal(parseOAuthErrorCode("a".repeat(65)), null);
  assert.equal(parseOAuthErrorCode(null), null);
  assert.equal(parseOAuthErrorCode(400), null);
});

test("pendingOAuthSlot tracks expiry, prevents double-claim, and reports exchanging during the async claim", async () => {
  let clock = 1_000;
  const slot = pendingOAuthSlot<{ state: string }>(() => clock);

  assert.equal(slot.peek(), null);
  assert.equal(slot.active(), null);
  assert.equal(slot.isExchanging(), false);

  const first = slot.install({ state: "s1" }, clock + 500);
  assert.equal(slot.active(), first);
  clock = 1_500;
  assert.equal(slot.active(), null, "expired entry is no longer active");
  assert.equal(slot.peek(), first, "expired entry remains peekable until cleared or replaced");

  const second = slot.install({ state: "s2" }, clock + 500);
  assert.equal(slot.active(), second);
  slot.clear(first);
  assert.equal(slot.active(), second, "clearing an older entry leaves the newer one intact");

  const gate = Promise.withResolvers<string>();
  const claimed = slot.claim(second, async () => {
    assert.equal(slot.isExchanging(), true);
    assert.equal(slot.active(), null);
    assert.equal(slot.peek(), null);
    return await gate.promise;
  }, { clearOnClaim: true });
  assert.equal(slot.isExchanging(), true);
  await assert.rejects(() => slot.claim(second, async () => "again"), /no longer claimable/);
  gate.resolve("ok");
  assert.equal(await claimed, "ok");
  assert.equal(slot.isExchanging(), false);
});

test("pendingOAuthSlot stops exchanging once a claim that keeps its entry settles", async () => {
  const slot = pendingOAuthSlot<string>(() => 0);
  const entry = slot.install("s", 10);
  await slot.claim(entry, async () => {});
  assert.equal(slot.isExchanging(), false);
  assert.equal(slot.peek(), entry, "the taken entry stays until its owner clears it");
});

test("pendingOAuthSlot refuses to claim an expired entry and never runs its exchange", async () => {
  let clock = 0;
  const slot = pendingOAuthSlot<string>(() => clock);
  const entry = slot.install("s", 10);
  clock = 10;
  let exchanged = false;
  await assert.rejects(slot.claim(entry, async () => { exchanged = true; }), /no longer claimable/);
  assert.equal(exchanged, false);
  assert.equal(slot.isExchanging(), false);
});
