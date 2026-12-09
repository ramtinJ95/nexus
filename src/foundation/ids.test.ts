import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  isArtifactId, isBundleId, isCheckpointId, isItemId, isNodeName, isPipelineRequestId, isPylonId, itemIdFrom, requestIds, type ItemId,
} from "./ids.ts";
import { nodeNameSchema, pylonIdSchema } from "../protocol/fields.ts";

test("each ID's check takes its grammar and refuses a near miss of it", () => {
  const nodeNames: [string[], string[]] = [["rj-firebat", "7", "a".repeat(63)], ["auto", "Rj-firebat", "-firebat", "rj.firebat", " rj-firebat", "a".repeat(64), ""]];
  const pylons: [string[], string[]] = [["pylon-th-0123456789ab", "p".repeat(40)], ["Pylon-t1", "1pylon", "pylon-t1.", " pylon-t1", "p".repeat(41), ""]];
  const checks: [string, (id: string) => boolean, string[], string[]][] = [
    ["item", isItemId, ["it-0123456789ab"], ["it-0123456789abx", "it-0123456789a", "IT-0123456789AB", " it-0123456789ab", "it-0123456789ab."]],
    ["bundle", isBundleId, ["bnd-0123456789ab"], ["bnd-0123456789ab/..", "bnd-0123456789AB"]],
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

test("stored ID derivations keep their persisted format", () => {
  const item = "it-0123456789ab" as ItemId;
  assert.equal(itemIdFrom("plan:th-1:abc:01"), `it-${createHash("sha256").update("plan:th-1:abc:01").digest("hex").slice(0, 12)}`);
  assert.equal(requestIds.pipeline(item), `pipeline:${item}`);
});
