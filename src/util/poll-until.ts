export interface PollOptions {
  /** Maximum total wait time in milliseconds before returning null. */
  timeoutMs: number;
  /** Delay between checks in milliseconds. */
  intervalMs: number;
  /** Optional abort signal to stop polling early. */
  signal?: AbortSignal;
  /** Injectable clock in milliseconds (defaults to `Date.now`). */
  now?: () => number;
  /** Injectable sleeper (defaults to a browser-safe `setTimeout` that honors `signal`). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason ?? new DOMException("The operation was aborted.", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

/**
 * Polls `check` until it returns a non-nullish value, `timeoutMs` elapses, or `signal` aborts.
 * Returns the first non-nullish result from `check`, or `null` if the deadline is reached.
 */
export async function pollUntil<T>(
  check: () => Promise<T | null | undefined> | T | null | undefined,
  { timeoutMs, intervalMs, signal, now = Date.now, sleep = defaultSleep }: PollOptions,
): Promise<T | null> {
  const deadline = now() + timeoutMs;
  for (;;) {
    throwIfAborted(signal);
    const result = await check();
    if (result !== null && result !== undefined) return result;
    const remaining = deadline - now();
    if (remaining <= 0) return null;
    await sleep(Math.min(intervalMs, remaining), signal);
  }
}
