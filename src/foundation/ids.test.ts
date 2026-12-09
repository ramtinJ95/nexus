import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  checkpointId, isArtifactId, isCheckpointId, isItemId, isNodeName, isPipelineRequestId, isPortableArtifactId, isPylonId,
  bundleIdFrom, isBundleId, itemIdFrom, newItemId, newThreadId, pylonIdOf, requestIds, shutdownCheckpointId, threadOfPylon, type ItemId, type ThreadId,
} from "./ids.ts";
import { nodeNameSchema, pylonIdSchema } from "../protocol/fields.ts";

test("each ID's check takes its grammar and refuses a near miss of it", () => {
  const nodeNames: [string[], string[]] = [["rj-firebat", "7", "a".repeat(63)], ["auto", "Rj-firebat", "-firebat", "rj.firebat", " rj-firebat", "a".repeat(64), ""]];
  const pylons: [string[], string[]] = [["pylon-th-0123456789ab", "p".repeat(40)], ["Pylon-t1", "1pylon", "pylon-t1.", " pylon-t1", "p".repeat(41), ""]];
  const checks: [string, (id: string) => boolean, string[], string[]][] = [
    ["item", isItemId, ["it-0123456789ab"], ["it-0123456789abx", "it-0123456789a", "IT-0123456789AB", " it-0123456789ab", "it-0123456789ab."]],
    ["pipeline request", isPipelineRequestId, ["pipeline:it-0123456789ab"], ["brief:th-0123456789ab", " pipeline:it-0123456789ab", "PIPELINE:it-0123456789ab"]],
    ["checkpoint", isCheckpointId, ["ckpt-th-0123456789ab-3"], ["img-aaaaaaaaaaaa", "CKPT-th-0123456789ab-3", " ckpt-th-0123456789ab-3"]],
    ["artifact", isArtifactId, ["ckpt-th-0123456789ab-3", "img-aaaaaaaaaaaa", "tpl-bbbbbbbbbbbb", "bnd-0123456789ab"], ["img-", "IMG-aaaaaaaaaaaa", "tpl-bbbbbbbbbbbb.", "pylon-t1"]],
    ["node name", isNodeName, ...nodeNames],
    ["node name schema", (name) => nodeNameSchema.safeParse(name).success, ...nodeNames],
    ["pylon", isPylonId, ...pylons],
    ["pylon schema", (id) => pylonIdSchema.safeParse(id).success, ...pylons],
  ];
  for (const [kind, check, takes, refuses] of checks) assert.deepEqual([takes.filter((id) => !check(id)), refuses.filter(check)], [[], []], kind);
});

test("minted IDs are the strings their callers used to build", () => {
  const thread = "th-0123456789ab" as ThreadId;
  const item = "it-0123456789ab" as ItemId;
  assert.match(newThreadId(), /^th-[0-9a-f]{12}$/);
  assert.ok(isItemId(newItemId()));
  assert.equal(pylonIdOf(thread), `pylon-${thread}`);
  assert.ok(isPylonId(pylonIdOf(thread)));
  assert.equal(threadOfPylon(pylonIdOf(thread)), thread);
  assert.equal(itemIdFrom("plan:th-1:abc:01"), `it-${createHash("sha256").update("plan:th-1:abc:01").digest("hex").slice(0, 12)}`);
  const digest = createHash("sha256").update("recipe").digest("hex");
  assert.equal(bundleIdFrom(digest), `bnd-${digest.slice(0, 12)}`);
  assert.ok(isBundleId(bundleIdFrom(digest)) && isPortableArtifactId(bundleIdFrom(digest)), "a bundle moves between nodes as images and templates do");
  assert.ok(!isBundleId("bnd-0123456789ab/..") && !isBundleId("bnd-0123456789AB"), "a bundle ID names one directory of the store");
  assert.equal(checkpointId(thread, 3), `ckpt-${thread}-3`);
  assert.equal(shutdownCheckpointId(pylonIdOf(thread), 1700), `ckpt-${pylonIdOf(thread).replace(/^pylon-/, "")}-shutdown-1700`);
  assert.deepEqual(
    [requestIds.pipeline(item), requestIds.brief(thread), requestIds.queued(thread), requestIds.nudge(thread, 7), requestIds.resume(thread, 7)],
    [`pipeline:${item}`, `brief:${thread}`, `queued:${thread}`, `nudge:${thread}:7`, `resume:${thread}:7`],
  );
});
