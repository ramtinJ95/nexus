import { test } from "node:test";
import assert from "node:assert/strict";
import { node, setupReviewReload } from "./review-reload-kit.js";

// An archived thread's page has no composer, and an unarchive swaps one in.
const { thread, draft, stored, prompt, ids, reviewBox } = await setupReviewReload({ withComposer: false });
const composer = Object.defineProperty(node({ id: "composer", contains: () => false }), "innerHTML", { set() { ids.set("prompt-text", prompt); } });
const { swap } = await import("./page.js");

test("a page with no composer keeps the review as composed, and the composer an unarchive brings counts what its draft holds", () => {
  assert.equal(JSON.parse(stored.get(`nexus.review.${thread}`)).composed.ids.length, 2, "the kept review is as it was");
  swap([[composer, "<form id=prompt>…</form>"]]);
  assert.equal(prompt.value, draft, "the composer took its draft");
  assert.match(reviewBox.textContent, /^Review: 2 notes, 1 in the message box/);
  assert.deepEqual(JSON.parse(stored.get(`nexus.review.${thread}`)).composed.ids, ["note:1"], "the kept review says so too");
});
