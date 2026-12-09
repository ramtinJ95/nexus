import { test } from "node:test";
import assert from "node:assert/strict";
import type { ConversationId, EntryId, EntryRecord } from "@earendil-works/pi-durable";
import type { RunLiveEvent, ThreadStateEvent, WatchEvent } from "../../contract/watch.ts";
import { streamedAnswer } from "../../control/harness/test-fixture.ts";
import { verifyWatchedStreamEvents, type TimedWatchEvent } from "./stream-check-kit.ts";

const thread = "th-000000000001";
const liveEvent = (partial: string | null): RunLiveEvent => ({ type: "live", thread, queued: [], tools: [], partial, retry: null });
const stateEvent = (): ThreadStateEvent => ({
  type: "state", thread, status: "active", run: "idle", parkedTasks: 0, queued: 0, pylon: "running", failed: null, ports: [],
});
const entryEvent = (text: string): Extract<WatchEvent, { type: "entry" }> => {
  const entry: EntryRecord = { id: 1 as EntryId, conversationId: 1 as ConversationId, kind: "pi.assistant" };
  return { type: "entry", thread, entry, text };
};

function makeStream(words: number, { stepMs = 200, firstDelayMs = 100, clearedBeforeEntry = false, partialAfterEntry = false } = {}): { lines: TimedWatchEvent[]; sentAt: number } {
  const answer = streamedAnswer(words);
  const parts = answer.split(" ");
  const sentAt = 1_000;
  const lines: TimedWatchEvent[] = [
    { at: 100, event: { type: "reset", thread, entries: [] } },
    { at: 110, event: stateEvent() },
    { at: 120, event: liveEvent(null) },
  ];
  let at = sentAt + firstDelayMs;
  for (let i = 1; i < parts.length; i++) {
    lines.push({ at, event: liveEvent(parts.slice(0, i).join(" ")) });
    at += stepMs;
  }
  if (clearedBeforeEntry) {
    lines.push({ at, event: liveEvent(null) });
    lines.push({ at: at + 10, event: entryEvent(answer) });
  } else {
    lines.push({ at, event: entryEvent(answer) });
    if (partialAfterEntry) lines.push({ at: at + 5, event: liveEvent(answer) });
    lines.push({ at: at + 10, event: liveEvent(null) });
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
