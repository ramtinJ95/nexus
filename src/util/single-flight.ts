/**
 * Runs `run` one at a time. A call while a run is in flight either joins it, or asks for one more run after it, which
 * every later call joins until that run starts. Once `stopped` holds, no run starts.
 */
export function singleFlight(run: () => Promise<void>, stopped: () => boolean = () => false) {
  let flight: Promise<void> | null = null;
  let again = false;
  function rerun(): Promise<void> {
    if (stopped()) return Promise.resolve();
    again = true;
    flight ??= (async () => {
      try {
        while (again && !stopped()) {
          again = false;
          await run();
        }
      } finally {
        flight = null;
      }
    })();
    return flight;
  }
  return {
    /** Starts a run, or joins the one in flight. */
    join: (): Promise<void> => flight ?? rerun(),
    /** Starts a run, or asks for one more after the one in flight. Settles after the last run. */
    rerun,
    /** Whether a run is in flight. */
    busy: (): boolean => flight !== null,
    /** Settles once no run is in flight. */
    async settled(): Promise<void> { await flight; },
  };
}

export type SingleFlight = ReturnType<typeof singleFlight>;

/**
 * Runs `run` one at a time, over everything (null) or over the keys asked for since the run before began. A poll
 * joins a run over everything in flight, and otherwise asks for one. A wake asks for its key in the next run, which
 * every wake before that run starts shares. A failed run ends the flight and fails every call that waited on it, so
 * what those calls asked for is dropped, not carried into the next flight.
 */
export function scopedFlight<K>(run: (only: ReadonlySet<K> | null) => Promise<void>, stopped: () => boolean = () => false) {
  let all = false;
  let keys = new Set<K>();
  let whole = false;
  const flight = singleFlight(async () => {
    const only = all ? null : keys;
    all = false;
    keys = new Set();
    whole = only === null;
    try { await run(only); } finally { whole = false; }
  }, stopped);
  const dropFailed = () => {
    if (flight.busy()) return;
    all = false;
    keys = new Set();
  };
  return {
    poll(): Promise<void> {
      if (whole) return flight.join();
      dropFailed();
      all = true;
      return flight.rerun();
    },
    wake(key: K): Promise<void> {
      dropFailed();
      keys.add(key);
      return flight.rerun();
    },
    settled: flight.settled,
  };
}

/** Runs each `work` after the one before it settles. A failure goes to its own caller and does not stop the next. */
export function serialQueue() {
  let last: Promise<unknown> = Promise.resolve();
  return {
    run<T>(work: () => Promise<T>): Promise<T> {
      const next = last.then(() => work());
      last = next.catch(() => undefined);
      return next;
    },
  };
}

/** Per-key serial queues that drop settled entries so long-running processes do not retain idle keys. */
export function keyedSerialQueue<K>() {
  const queues = new Map<K, Promise<unknown>>();
  return {
    run<T>(key: K, work: () => Promise<T>): Promise<T> {
      const next = (queues.get(key) ?? Promise.resolve()).catch(() => undefined).then(work);
      queues.set(key, next);
      void next.finally(() => { if (queues.get(key) === next) queues.delete(key); }).catch(() => undefined);
      return next;
    },
  };
}
