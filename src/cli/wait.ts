/**
 * Polling, waking, reconnect and consumer-lifetime loops shared by CLI commands.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { threadRoutes } from "../contract/threads.ts";
import { CliError } from "./errors.ts";
import { formatError, noteTo } from "./format.ts";
import { request, type Api } from "./client.ts";
import type { Io } from "./command.ts";

export const waitMs = 120_000;
export const waitPollMs = 1_000;

/**
 * What a wait says on the run's stderr `to` while it waits: its state, each time that changes, and on Ctrl-C what
 * carries on without it.
 */
interface Shown { to: Io["stderr"]; state: () => string | undefined; stopped: () => string }

/**
 * A wait rides through an unreachable control plane, since every deploy restarts it and a step that reads finishes
 * on the next try. A step that sends what it waits on passes `tolerateUnreachable: false`, because an
 * unreachable answer may hide a request that ran. With `shown`, a terminal sees the wait's state, and Ctrl-C ends
 * the wait with exit code 130 once it said what carries on.
 */
export async function pollUntil<T>(o: { deadlineMs: number; everyMs: number | (() => number); tolerateUnreachable?: boolean; tolerateStatus?: readonly number[]; delayFirst?: boolean; timedOut: () => CliError; shown?: Shown }, step: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + o.deadlineMs;
  const shown = o.shown?.to.isTTY === true ? o.shown : undefined;
  const note = shown === undefined ? () => {} : noteTo(shown.to);
  const nextDelay = () => typeof o.everyMs === "function" ? o.everyMs() : o.everyMs;
  let said: string | undefined;
  const show = () => {
    const state = shown?.state();
    if (state !== undefined && state !== said) note(said = state);
  };
  const stop = () => {
    note(shown!.stopped());
    process.exit(130);
  };
  if (shown !== undefined) process.once("SIGINT", stop);
  try {
    show();
    if (o.delayFirst === true) {
      const wait = nextDelay();
      if (wait > 0) await sleep(wait);
    }
    for (;;) {
      let lost: CliError | null = null;
      try {
        const done = await step();
        if (done !== undefined) return done;
      } catch (err) {
        const transient = err instanceof CliError && (
          (o.tolerateUnreachable !== false && err.kind === "unreachable") ||
          (o.tolerateStatus !== undefined && err.status != null && o.tolerateStatus.includes(err.status))
        );
        if (!transient) throw err;
        lost = err;
      }
      show();
      if (Date.now() >= deadline) {
        const timedOut = o.timedOut();
        throw lost === null ? timedOut : new CliError(timedOut.kind, `${formatError(timedOut)}\nThe last poll failed: ${formatError(lost)}`);
      }
      const wait = nextDelay();
      if (wait > 0) await sleep(wait);
    }
  } finally {
    process.off("SIGINT", stop);
  }
}

/** Each try is human activity, so the first wakes a paused pylon. `deadlineMs` is longer for a pylon that boots for the first time. */
export async function whenRunning<T>(api: Api, io: Io, id: string, send: () => Promise<T>, undone: string, deadlineMs = waitMs): Promise<T> {
  let refused: CliError | undefined;
  let sending = false;
  return pollUntil({
    deadlineMs, everyMs: waitPollMs, tolerateUnreachable: false,
    timedOut: () => new CliError("failed", `the pylon of ${id} did not run within ${deadlineMs / 1000} s, so ${undone}. ${refused!.message}`),
    shown: {
      to: io.stderr,
      state: () => refused && `Waiting up to ${deadlineMs / 1000} s for the pylon of ${id} to run: ${refused.message}`,
      stopped: () => sending ? `Stopped waiting while a try was out, so it may have gone through. The pylon of ${id} keeps waking` : `Stopped waiting, so ${undone}. The pylon of ${id} keeps waking`,
    },
  }, async () => {
    try {
      sending = true;
      return await send();
    } catch (err) {
      if (!(err instanceof CliError) || !err.retryable) throw err;
      sending = false;
      const { thread: { status }, pylon, said } = await request(api, threadRoutes.show, { thread: id });
      if (status === "archived" || status === "deleted") throw err;
      // A failed pylon runs again only once it is retried, which no wait does.
      if (pylon.actualState === "failed") throw new CliError("failed", `the pylon of ${id} failed, so ${undone}${pylon.failed === null ? "" : `: ${pylon.failed}`}. \`nexus retry-pylon ${id}\` retries it`);
      // A hold that has lasted ends no sooner for the wait, so the answer is its reason now, not the deadline's in two minutes.
      if (pylon.held?.lasting && said.held) throw new CliError("failed", `the pylon of ${id} does not run, so ${undone}. ${said.held}`);
      refused = pylon.held === undefined || !said.held ? err : new CliError(err.kind, `${err.message}. ${said.held}`, err.status, err.code, err.retryable);
      return undefined;
    }
  });
}

export const reconnectMs = (failed: number, maxMs = 30_000) => Math.min(maxMs, 1000 * 2 ** failed);

/**
 * Shared reconnect loop for streaming followers (`events`, `watch`). Runs `connect(reset)` repeatedly until `signal`
 * aborts or `onError` returns `"stop"`. Calling `reset()` inside `connect` resets backoff once a message arrives.
 */
export async function followWithReconnect(
  o: {
    signal: AbortSignal;
    delayMs?: (attempt: number) => number;
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
    onError: (err: unknown) => "retry" | "stop" | void;
  },
  connect: (reset: () => void) => Promise<void>,
): Promise<void> {
  const delay = o.delayMs ?? ((attempt) => reconnectMs(attempt));
  const pause = o.sleep ?? ((ms, signal) => sleep(ms, undefined, { signal }).catch(() => undefined));
  for (let attempt = 0; !o.signal.aborted; attempt++) {
    try {
      await connect(() => { attempt = 0; });
    } catch (err) {
      if (o.onError(err) === "stop") return;
    }
    await pause(delay(attempt), o.signal);
  }
}

/**
 * A consumer killed outright never closes the pipe, and a quiet stream writes nothing that would find it closed, so
 * the parent is checked every second. A consumer that closes the pipe ends the CLI at its entry, nexus.ts.
 */
export function untilConsumerGone(onEnd: () => void): () => void {
  const parent = process.ppid;
  const orphan = setInterval(() => { if (process.ppid !== parent) onEnd(); }, 1000);
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.once(signal, onEnd);
  return () => {
    clearInterval(orphan);
    for (const signal of signals) process.removeListener(signal, onEnd);
  };
}
