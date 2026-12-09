/**
 * Shared check that `nexus watch --json` follows a streamed answer from the scripted model: live partial
 * events arrive several times a second, each a longer prefix of the answer, the final assistant entry arrives
 * before the live event that clears the partial, and (when `quietMs` is set) a quiet watch stays open past
 * the CLI's idle timeout without error.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { request, type Api } from "../../cli/client.ts";
import { threadRoutes } from "../../contract/threads.ts";
import { streamedAnswer, streamedWordMs } from "../../control/harness/test-fixture.ts";
import { pollUntil } from "../../util/poll-until.ts";

const cli = fileURLToPath(new URL("../../cli/nexus.ts", import.meta.url));

export interface TimedWatchEvent {
  at: number;
  event: any;
}

export interface WatchStreamStats {
  words: number;
  liveCount: number;
  firstMs: number;
  spanSec: number;
  rate: number;
  medianGapMs: number;
  maxGapMs: number;
  entryAfterLastLiveMs: number;
}

export interface WatchStreamCheckOptions {
  /** Base URL of the control plane (e.g. `http://127.0.0.1:12345`). */
  url: string;
  /** Thread ID to watch and send the streamed prompt to. */
  threadId: string;
  /** Typed CLI API function used to send the prompt through `threadRoutes.message`. */
  api: Api;
  /** Duration in seconds for the scripted answer. */
  seconds: number;
  /** Request ID for the `stream: <words>` message. */
  requestId: string;
  /** Optional exact initial event types to assert before sending (e.g. `["reset", "state", "live"]`). */
  expectInitialTypes?: readonly string[];
  /** Optional hook called once the watch is live and before the message is sent. */
  beforeSend?: () => Promise<void> | void;
  /** Optional upper bound in ms between send and first partial event. */
  maxFirstMs?: number;
  /** Optional minimum fraction of `seconds` that the partial events must span. */
  minSpanRatio?: number;
  /** When set, keeps the watch open this long after the answer completes and checks it stays up with no error. */
  quietMs?: number;
  /** Called once the streamed answer assertions pass, before any quiet wait. */
  onStreamPassed?: (stats: WatchStreamStats) => void;
  /** Called once the quiet wait passes. */
  onQuietPassed?: () => void;
  /** How to wire child stderr (`"pipe"` captures for error messages; `"inherit"` forwards directly). */
  stderr?: "pipe" | "inherit";
}

async function waitFor<T>(what: string, timeoutMs: number, check: () => T | undefined): Promise<T> {
  const found = await pollUntil(check, { timeoutMs, intervalMs: 100 });
  if (found === null) throw new Error(`timed out after ${timeoutMs / 1000} s waiting until ${what}`);
  return found;
}

/**
 * Pure verification of the `nexus watch --json` event stream recorded for one `stream: <words>` prompt.
 * Checks prefix monotonicity, ordering relative to the assistant entry and clearing live event, and streaming cadence.
 */
export function verifyWatchedStreamEvents(options: {
  lines: readonly TimedWatchEvent[];
  startIndex: number;
  sentAt: number;
  words: number;
  seconds: number;
  maxFirstMs?: number | undefined;
  minSpanRatio?: number | undefined;
}): WatchStreamStats {
  const { lines, startIndex, sentAt, words, seconds, maxFirstMs, minSpanRatio } = options;
  const answer = streamedAnswer(words);
  const tail = lines.slice(startIndex);
  const entryIdx = tail.findIndex((l) => l.event.type === "entry" && l.event.entry?.kind === "pi.assistant");
  assert.ok(entryIdx >= 0, "the streamed answer's entry was printed");
  const entry = tail[entryIdx]!;
  const firstPartialIdx = tail.findIndex((l) => l.event.type === "live" && l.event.partial !== null);
  assert.ok(firstPartialIdx >= 0, "at least one live partial event was printed");
  const clearedIdx = tail.findIndex((l, i) => i > firstPartialIdx && l.event.type === "live" && l.event.partial === null);
  assert.ok(clearedIdx >= 0, "the live event that drops the partial was printed");

  assert.equal(entry.event.text, answer, "the entry holds the whole answer");
  assert.ok(entryIdx < clearedIdx, "the answer's entry comes before the live event that drops its partial");

  const lives: TimedWatchEvent[] = [];
  for (let i = 0; i < clearedIdx; i++) {
    const l = tail[i]!;
    if (l.event.type !== "live" || l.event.partial === null) continue;
    assert.ok(i < entryIdx, "no partial after the answer's entry");
    assert.ok(answer.startsWith(l.event.partial), "each partial is a prefix of the answer");
    assert.ok(l.event.partial.length > (lives.at(-1)?.event.partial.length ?? 0), "each partial is longer than the one before");
    lives.push(l);
  }
  assert.ok(lives.length >= 2, `at least two live partial events arrived (got ${lives.length})`);

  const spanSec = (lives.at(-1)!.at - lives[0]!.at) / 1000;
  const gaps = lives.slice(1).map((l, i) => l.at - lives[i]!.at);
  const rate = (lives.length - 1) / spanSec;
  const medianGapMs = Math.round(gaps.toSorted((a, b) => a - b)[gaps.length >> 1]!);
  const maxGapMs = Math.round(Math.max(...gaps));
  const firstMs = Math.round(lives[0]!.at - sentAt);
  const entryAfterLastLiveMs = Math.round(entry.at - lives.at(-1)!.at);

  // An answer held back until it ends would also come as many close events, all at its end.
  if (maxFirstMs !== undefined) assert.ok(firstMs < maxFirstMs, `the first partial comes soon after the send: ${firstMs} ms`);
  if (minSpanRatio !== undefined) assert.ok(spanSec >= minSpanRatio * seconds, `the partials span most of the answer's ${seconds} s: ${spanSec.toFixed(1)} s`);
  assert.ok(rate >= 3, `several live events a second: ${rate.toFixed(1)}`);
  assert.ok(maxGapMs < 1000, `no gap of a poll's length: ${maxGapMs} ms`);

  return { words, liveCount: lives.length, firstMs, spanSec, rate, medianGapMs, maxGapMs, entryAfterLastLiveMs };
}

/**
 * Spawns `nexus watch <threadId> --json`, sends a scripted streaming prompt via `threadRoutes.message`,
 * verifies live partial cadence and entry ordering, and optionally holds the watch open quietly past the CLI idle timeout.
 */
export async function checkWatchedStream(options: WatchStreamCheckOptions): Promise<WatchStreamStats> {
  const {
    url, threadId, api, seconds, requestId, expectInitialTypes, beforeSend,
    maxFirstMs, minSpanRatio, quietMs, onStreamPassed, onQuietPassed, stderr: stderrMode = "pipe",
  } = options;
  const words = Math.round((seconds * 1000) / streamedWordMs);
  const watch = spawn(process.execPath, [cli, "watch", threadId, "--json", "--url", url, "--socks", "none"], {
    stdio: ["ignore", "pipe", stderrMode],
  });
  let stderr = "";
  watch.stderr?.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const exited = new Promise<number | null>((resolve) => watch.on("exit", resolve));
  const lines: TimedWatchEvent[] = [];
  createInterface({ input: watch.stdout! }).on("line", (line) => {
    lines.push({ at: performance.now(), event: JSON.parse(line) });
  });

  let code: number | null;
  let stats: WatchStreamStats;
  try {
    if (expectInitialTypes !== undefined) {
      await waitFor(`the watch prints its initial ${expectInitialTypes.join(", ")} events`, 30_000, () =>
        lines.length >= expectInitialTypes.length ? true : undefined,
      );
      assert.deepEqual(
        lines.slice(0, expectInitialTypes.length).map((l) => l.event.type),
        [...expectInitialTypes],
        "the watch opens with the expected initial events",
      );
    } else {
      await waitFor("the watch prints its first live event", 30_000, () =>
        lines.some((l) => l.event.type === "live") ? true : undefined,
      );
    }

    await beforeSend?.();
    const startIndex = lines.length;
    const sentAt = performance.now();
    await request(api, threadRoutes.message, {
      thread: threadId,
      body: { text: `stream: ${words}`, requestId },
    });

    const entry = await waitFor("the streamed answer's entry is printed", seconds * 1000 + 60_000, () =>
      lines.slice(startIndex).find((l) => l.event.type === "entry" && l.event.entry?.kind === "pi.assistant"),
    );
    await waitFor("the live event that drops the partial is printed", 30_000, () =>
      lines.slice(startIndex).find((l) => l.at >= entry.at && l.event.type === "live" && l.event.partial === null),
    );

    stats = verifyWatchedStreamEvents({ lines, startIndex, sentAt, words, seconds, maxFirstMs, minSpanRatio });
    onStreamPassed?.(stats);

    if (quietMs !== undefined) {
      const quiet = lines.length;
      const held = await Promise.race([delay(quietMs, true), exited.then(() => false)]);
      assert.ok(held, `the watch exited while quiet: ${stderr}`);
      const errors = lines.slice(quiet).filter((l) => l.event.type === "error");
      assert.deepEqual(errors, [], "a quiet watch keeps its stream");
      onQuietPassed?.();
    }
  } finally {
    watch.kill("SIGTERM");
    code = await exited;
  }
  assert.equal(code, 0, `the watch exits 0 at SIGTERM: ${stderr}`);
  return stats;
}
