import { test } from "node:test";
import assert from "node:assert/strict";
import { settled, type Inspection } from "./contracts.ts";

const inspection = (state: Inspection["status"]["state"]): Inspection => ({ name: "pylon-settle", labels: {}, status: { name: "pylon-settle", state } } as Inspection);

test("a settle reads again soon at first, so a state that leaves at once ends the wait well under the half second it later waits between reads", async () => {
	let reads = 0;
	const waits: number[] = [];
	const found = await settled(
		async () => inspection(++reads < 3 ? "starting" : "running"),
		["starting"],
		AbortSignal.timeout(5_000),
		async (ms) => { waits.push(ms); },
	);
	assert.equal(found?.status.state, "running");
	assert.equal(reads, 3);
	assert.deepEqual(waits, [25, 50], `two waits of 25 and 50 ms, not 500 ms each, waited ${waits.join(", ")} ms`);
});

test("a settle that keeps reading the same state waits longer between reads, up to half a second", async () => {
	const at: number[] = [];
	const waits: number[] = [];
	let elapsed = 0;
	const deadline = new AbortController();
	await assert.rejects(settled(
		async () => {
			at.push(elapsed);
			return inspection("starting");
		},
		["starting"],
		deadline.signal,
		async (ms, signal) => {
			waits.push(ms);
			if (elapsed + ms >= 1_500) {
				elapsed = 1_500;
				deadline.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
				signal.throwIfAborted();
			}
			elapsed += ms;
		},
	), /aborted/, "the deadline ends the wait");
	// 25, 50, 100, 200, then 500 each.
	assert.deepEqual(waits.slice(0, 6), [25, 50, 100, 200, 500, 500], `waits ${waits.join(", ")} ms`);
	assert.ok(at.length <= 8, `${at.length} reads in 1.5 seconds`);
});
