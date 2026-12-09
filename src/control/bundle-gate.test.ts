/** The bundle gate between the cleanup's drops and the starts that put a bundle, one per node. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { bundleGate } from "./bundle-gate.ts";
import type { NodeName } from "../foundation/ids.ts";

const [one, two] = ["node-1", "node-2"] as NodeName[] as [NodeName, NodeName];

test("a start waits for at most one drop: no drop starts while it waits, and none while it holds", async () => {
  const gate = bundleGate();
  const drop = gate.drop(one)!;
  assert.equal(gate.drop(one), null, "one drop at a time");
  assert.notEqual(gate.drop(two), null, "each node has its own gate");
  let held = false;
  const start = gate.hold(one).then((release) => { held = true; return release; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(held, false, "the start waits for the drop in flight");
  drop();
  assert.equal(gate.drop(one), null, "no drop takes the node from the start that waited");
  const release = await start;
  assert.equal(gate.drop(one), null, "no drop while the start holds the node");
  const other = await gate.hold(one);
  release();
  release();
  assert.equal(gate.drop(one), null, "a start released twice lets go once, and the other start still holds the node");
  other();
  const next = gate.drop(one);
  assert.notEqual(next, null, "once both let go, a drop may start");
  next!();
});
