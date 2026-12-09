import { test } from "node:test";
import assert from "node:assert/strict";
import { streamedAnswer } from "../../control/harness/test-fixture.ts";
import { verifyWatchedStreamEvents, type TimedWatchEvent } from "./stream-check-kit.ts";

function makeStream(words: number, { stepMs = 200, firstDelayMs = 100, clearedBeforeEntry = false, partialAfterEntry = false } = {}): { lines: TimedWatchEvent[]; sentAt: number } {
  const answer = streamedAnswer(words);
  const parts = answer.split(" ");
  const sentAt = 1_000;
  const lines: TimedWatchEvent[] = [
    { at: 100, event: { type: "reset" } },
    { at: 110, event: { type: "state" } },
    { at: 120, event: { type: "live", partial: null } },
  ];
  let at = sentAt + firstDelayMs;
  for (let i = 1; i < parts.length; i++) {
    lines.push({ at, event: { type: "live", partial: parts.slice(0, i).join(" ") } });
    at += stepMs;
  }
  if (clearedBeforeEntry) {
    lines.push({ at, event: { type: "live", partial: null } });
    lines.push({ at: at + 10, event: { type: "entry", entry: { kind: "pi.assistant" }, text: answer } });
  } else {
    lines.push({ at, event: { type: "entry", entry: { kind: "pi.assistant" }, text: answer } });
    if (partialAfterEntry) lines.push({ at: at + 5, event: { type: "live", partial: answer } });
    lines.push({ at: at + 10, event: { type: "live", partial: null } });
  }
  return { lines, sentAt };
}

test("verifyWatchedStreamEvents accepts a monotonic stream and reports cadence stats", () => {
  const words = 10;
  const { lines, sentAt } = makeStream(words, { stepMs: 200, firstDelayMs: 120 });
  const stats = verifyWatchedStreamEvents({
    lines,
    startIndex: 3,
    sentAt,
    words,
    seconds: 2,
    maxFirstMs: 2000,
    minSpanRatio: 0.8,
  });
  assert.equal(stats.words, words);
  assert.equal(stats.liveCount, words - 1);
  assert.equal(stats.firstMs, 120);
  assert.equal(stats.medianGapMs, 200);
  assert.equal(stats.maxGapMs, 200);
  assert.ok(stats.rate >= 3);
});

test("verifyWatchedStreamEvents rejects clearing the partial before the assistant entry", () => {
  const { lines, sentAt } = makeStream(8, { clearedBeforeEntry: true });
  assert.throws(
    () => verifyWatchedStreamEvents({ lines, startIndex: 3, sentAt, words: 8, seconds: 2 }),
    /entry comes before the live event/,
  );
});

test("verifyWatchedStreamEvents rejects a partial emitted after the assistant entry", () => {
  const { lines, sentAt } = makeStream(8, { partialAfterEntry: true });
  assert.throws(
    () => verifyWatchedStreamEvents({ lines, startIndex: 3, sentAt, words: 8, seconds: 2 }),
    /no partial after the answer's entry/,
  );
});

test("verifyWatchedStreamEvents rejects poll-sized gaps", () => {
  const { lines, sentAt } = makeStream(5, { stepMs: 1200 });
  assert.throws(
    () => verifyWatchedStreamEvents({ lines, startIndex: 3, sentAt, words: 5, seconds: 5 }),
    /several live events a second|no gap of a poll's length/,
  );
});
