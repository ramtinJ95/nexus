import { test } from "node:test";
import assert from "node:assert/strict";
import { settled, type Inspection } from "./contracts.ts";

const inspection = (state: Inspection["status"]["state"]): Inspection => ({ name: "pylon-settle", labels: {}, status: { name: "pylon-settle", state } } as Inspection);

test("a settle reads again soon at first, so a state that leaves at once ends the wait well under the half second it later waits between reads", async () => {
	let reads = 0;
	const started = performance.now();
	const found = await settled(async () => inspection(++reads < 3 ? "starting" : "running"), ["starting"], AbortSignal.timeout(5_000));
	const took = performance.now() - started;
	assert.equal(found?.status.state, "running");
	assert.equal(reads, 3);
	assert.ok(took >= 75 && took < 400, `two waits of 25 and 50 ms, not 500 ms each, took ${took} ms`);
});

test("a settle that keeps reading the same state waits longer between reads, up to half a second", async () => {
	const at: number[] = [];
	const started = performance.now();
	await assert.rejects(settled(async () => {
		at.push(performance.now() - started);
		return inspection("starting");
	}, ["starting"], AbortSignal.timeout(1_500)), /aborted/, "the deadline ends the wait");
	const waits = at.slice(1).map((t, i) => t - at[i]!);
	// 25, 50, 100, 200, then 500 each: timers fire late, never early.
	assert.deepEqual(waits.slice(0, 5).map((w, i) => w >= [25, 50, 100, 200, 500][i]! - 2), [true, true, true, true, true], `waits ${waits.map(Math.round).join(", ")} ms`);
	assert.ok(at.length <= 8, `${at.length} reads in 1.5 seconds`);
});
