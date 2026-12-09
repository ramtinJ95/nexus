import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { boundedMap } from "./bounded-map.ts";

test("a bounded map refuses a limit that is not a whole number of at least 1, and runs nothing", async () => {
  for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    let ran = 0;
    await assert.rejects(boundedMap([1, 2], limit, async (x) => { ran++; return x; }), /a bounded map needs a whole limit of at least 1/, String(limit));
    assert.equal(ran, 0, `nothing ran under limit ${limit}`);
  }
});

test("a bounded map of nothing resolves to nothing, and a limit above the item count runs each item once", async () => {
  assert.deepEqual(await boundedMap([], 4, async () => assert.fail("no item to run")), []);
  const ran: number[] = [];
  assert.deepEqual(await boundedMap([1, 2, 3], 10, async (x) => { ran.push(x); return x * 2; }), [2, 4, 6]);
  assert.deepEqual(ran.sort(), [1, 2, 3]);
});

test("a bounded map runs at most `limit` items at once, starts the next as one ends, and keeps the items' order however they finish", async () => {
  let running = 0;
  let most = 0;
  // The earlier items take longest, so they finish last.
  const items = [60, 50, 40, 30, 20, 10, 5];
  const results = await boundedMap(items, 3, async (ms) => {
    most = Math.max(most, ++running);
    await delay(ms);
    running--;
    return `waited ${ms}`;
  });
  assert.equal(most, 3);
  assert.deepEqual(results, items.map((ms) => `waited ${ms}`));
});

test("a bounded map rejects with the first rejection, starts no item after it, and lets the runs already started finish", async () => {
  const started: number[] = [];
  const finished: number[] = [];
  const map = boundedMap([0, 1, 2, 3, 4, 5], 2, async (i) => {
    started.push(i);
    if (i === 0) {
      await delay(5);
      throw new Error("item 0 failed");
    }
    await delay(20);
    finished.push(i);
    return i;
  });
  await assert.rejects(map, /item 0 failed/);
  await delay(60);
  assert.deepEqual(started, [0, 1], "no item started after item 0 rejected");
  assert.deepEqual(finished, [1], "item 1, started before, ran to its end");
});
