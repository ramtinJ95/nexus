/** The bundle gate between the cleanup's drops and the starts that put a bundle, one per node. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { placementMemory } from "./placement-model.ts";
import type { NodeName } from "../ids.ts";

const [one, two] = ["node-1", "node-2"] as NodeName[] as [NodeName, NodeName];

test("a start waits for at most one drop: no drop starts while it waits, and none while it holds", async () => {
  const gate = placementMemory(() => 0);
  const drop = gate.dropBundles(one)!;
  assert.equal(gate.dropBundles(one), null, "one drop at a time");
  assert.notEqual(gate.dropBundles(two), null, "each node has its own gate");
  let held = false;
  const start = gate.holdBundles(one).then((release) => { held = true; return release; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(held, false, "the start waits for the drop in flight");
  drop();
  assert.equal(gate.dropBundles(one), null, "no drop takes the node from the start that waited");
  const release = await start;
  assert.equal(gate.dropBundles(one), null, "no drop while the start holds the node");
  const other = await gate.holdBundles(one);
  release();
  release();
  assert.equal(gate.dropBundles(one), null, "a start released twice lets go once, and the other start still holds the node");
  other();
  const next = gate.dropBundles(one);
  assert.notEqual(next, null, "once both let go, a drop may start");
  next!();
});
