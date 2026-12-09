import { test } from "node:test";
import assert from "node:assert/strict";
import { setupReviewReload } from "./review-reload-kit.js";

const { thread, draft, stored, prompt, reviewBox } = await setupReviewReload({ withComposer: true });

test("after a reload, the review's bar counts only the notes the composer's restored draft still holds", () => {
  assert.equal(prompt.value, draft, "the composer took its draft");
  assert.match(reviewBox.textContent, /^Review: 2 notes, 1 in the message box/);
  assert.deepEqual(JSON.parse(stored.get(`nexus.review.${thread}`)).composed.ids, ["note:1"], "the kept review says so too");
});
