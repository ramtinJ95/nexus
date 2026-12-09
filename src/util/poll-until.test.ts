import assert from "node:assert/strict";
import { test } from "node:test";
import { pollUntil } from "./poll-until.ts";

function fakeClock(start = 1000) {
  let time = start;
  const sleeps: number[] = [];
  const now = () => time;
  const sleep = async (ms: number, signal?: AbortSignal) => {
    if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
    sleeps.push(ms);
    time += ms;
  };
  return { now, sleep, sleeps, set: (t: number) => { time = t; } };
}

test("pollUntil returns immediately on first non-nullish result (including falsy values)", async () => {
  const clock = fakeClock();
  for (const value of [0, false, "", { ok: true }] as const) {
    let calls = 0;
    const result = await pollUntil(() => { calls++; return value; }, { timeoutMs: 500, intervalMs: 50, now: clock.now, sleep: clock.sleep });
    assert.deepEqual(result, value);
    assert.equal(calls, 1);
  }
  assert.deepEqual(clock.sleeps, []);
});

test("pollUntil retries with intervalMs until check succeeds", async () => {
  const clock = fakeClock(0);
  let calls = 0;
  const result = await pollUntil(async () => {
    calls++;
    return calls === 3 ? "ready" : calls === 1 ? null : undefined;
  }, { timeoutMs: 1000, intervalMs: 100, now: clock.now, sleep: clock.sleep });
  assert.equal(result, "ready");
  assert.equal(calls, 3);
  assert.deepEqual(clock.sleeps, [100, 100]);
});

test("pollUntil clamps the final sleep to the remaining deadline and returns null on timeout", async () => {
  const clock = fakeClock(0);
  let calls = 0;
  const result = await pollUntil(() => {
    calls++;
    return null;
  }, { timeoutMs: 250, intervalMs: 100, now: clock.now, sleep: clock.sleep });
  assert.equal(result, null);
  assert.equal(calls, 4);
  assert.deepEqual(clock.sleeps, [100, 100, 50]);
});

test("pollUntil with zero timeout runs check once without sleeping", async () => {
  const clock = fakeClock(0);
  let calls = 0;
  const result = await pollUntil(() => { calls++; return null; }, { timeoutMs: 0, intervalMs: 100, now: clock.now, sleep: clock.sleep });
  assert.equal(result, null);
  assert.equal(calls, 1);
  assert.deepEqual(clock.sleeps, []);
});

test("pollUntil rejects immediately when signal is already aborted or aborts during sleep", async () => {
  const clock = fakeClock(0);
  const already = new AbortController();
  const reason = new Error("stopped");
  already.abort(reason);
  let calls = 0;
  await assert.rejects(
    pollUntil(() => { calls++; return "never"; }, { timeoutMs: 500, intervalMs: 50, signal: already.signal, now: clock.now, sleep: clock.sleep }),
    (err) => err === reason,
  );
  assert.equal(calls, 0);

  const mid = new AbortController();
  const midReason = new Error("cancelled mid-wait");
  let midCalls = 0;
  await assert.rejects(
    pollUntil(() => {
      midCalls++;
      return null;
    }, {
      timeoutMs: 500,
      intervalMs: 50,
      signal: mid.signal,
      now: clock.now,
      sleep: async (ms, sig) => {
        clock.sleeps.push(ms);
        mid.abort(midReason);
        if (sig?.aborted) throw sig.reason;
      },
    }),
    (err) => err === midReason,
  );
  assert.equal(midCalls, 1);
});

test("pollUntil propagates errors thrown by check", async () => {
  const clock = fakeClock(0);
  await assert.rejects(
    pollUntil(() => { throw new Error("boom"); }, { timeoutMs: 500, intervalMs: 50, now: clock.now, sleep: clock.sleep }),
    /boom/,
  );
  assert.deepEqual(clock.sleeps, []);
});
