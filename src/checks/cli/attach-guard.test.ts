import { test } from "node:test";
import assert from "node:assert/strict";
import { assertAttachTargetSafe, isLocalControlPlaneUrl, parseUntouchable, refuseUntouchable } from "./attach-guard.ts";

test("parseUntouchable combines repeatable flags, comma-separated values, and env without duplicates", () => {
  assert.deepEqual(parseUntouchable(undefined, undefined), []);
  assert.deepEqual(
    parseUntouchable(["th-1111, th-2222", "th-3333"], "th-2222, ,th-4444"),
    ["th-1111", "th-2222", "th-3333", "th-4444"],
  );
});

test("isLocalControlPlaneUrl accepts only loopback http(s) URLs", () => {
  assert.equal(isLocalControlPlaneUrl("http://127.0.0.1:7470"), true);
  assert.equal(isLocalControlPlaneUrl("http://localhost:7470"), true);
  assert.equal(isLocalControlPlaneUrl("https://[::1]:7470"), true);
  assert.equal(isLocalControlPlaneUrl("https://control.tail.ts.net"), false);
  assert.equal(isLocalControlPlaneUrl("http://100.64.0.1:7470"), false);
  assert.equal(isLocalControlPlaneUrl("not-a-url"), false);
  assert.equal(isLocalControlPlaneUrl(undefined), false);
});

test("assertAttachTargetSafe refuses non-local control planes without protected thread IDs", () => {
  assert.doesNotThrow(() => assertAttachTargetSafe({ url: "http://127.0.0.1:7470", untouchable: [] }));
  assert.doesNotThrow(() => assertAttachTargetSafe({ envUrl: "http://localhost:7470", untouchable: [] }));
  assert.doesNotThrow(() => assertAttachTargetSafe({ url: "https://control.tail.ts.net", untouchable: ["th-aaaa"] }));
  assert.doesNotThrow(() => assertAttachTargetSafe({ untouchable: ["th-aaaa"] }));
  assert.throws(() => assertAttachTargetSafe({ untouchable: [] }), /non-local control plane/);
  assert.throws(() => assertAttachTargetSafe({ url: "https://control.tail.ts.net", untouchable: [] }), /non-local control plane/);
  assert.throws(() => assertAttachTargetSafe({ url: "https://control.tail.ts.net", envUrl: "http://127.0.0.1:7470", untouchable: [] }), /non-local control plane/);
});

test("refuseUntouchable blocks commands or scripts that mention a protected thread ID", () => {
  assert.doesNotThrow(() => refuseUntouchable(["th-aaaa"], ["show", "th-bbbb"]));
  assert.throws(() => refuseUntouchable(["th-aaaa", "th-bbbb"], ["delete th-aaaa"]), /refusing to touch th-aaaa/);
});
