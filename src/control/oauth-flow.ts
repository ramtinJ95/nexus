/**
 * Shared OAuth sign-in primitives: safe OAuth error-code parsing (so arbitrary upstream response text never enters an
 * error message) and the single-slot pending-OAuth state machine shared by Antigravity and ChatGPT login flows.
 */

/** Safe OAuth error code pattern so no secret or arbitrary response text enters an error message. */
const oauthErrorCodePattern = /^[a-z0-9_]{1,64}$/;

/** Returns `value` when it is a safe OAuth error code string, or null otherwise. */
export const parseOAuthErrorCode = (value: unknown): string | null =>
  typeof value === "string" && oauthErrorCodePattern.test(value) ? value : null;

export interface PendingOAuth<T> {
  readonly data: T;
  readonly endsAt: number;
  readonly taken: boolean;
}

/**
 * Single-slot pending OAuth sign-in state machine. Tracks one pending sign-in with its expiry, prevents concurrent
 * starts while a claimed sign-in is exchanging its code, and ensures each pending entry is claimed at most once while
 * rejected inputs leave it pending.
 */
export function pendingOAuthSlot<T>(now: () => number = Date.now) {
  let current: { data: T; endsAt: number; taken: boolean } | null = null;
  let exchanging = false;

  return {
    /** The installed entry, whether pending, expired, or taken, or null when empty. */
    peek: (): PendingOAuth<T> | null => current,
    /** Whether a claimed sign-in is currently exchanging its authorization code. */
    isExchanging: (): boolean => exchanging || current?.taken === true,
    /** The installed entry when not yet claimed and not expired, or null otherwise. */
    active(): PendingOAuth<T> | null {
      return current !== null && !current.taken && now() < current.endsAt ? current : null;
    },
    /** Installs a new pending entry with `endsAt`, replacing any prior entry. */
    install(data: T, endsAt: number): PendingOAuth<T> {
      const entry = { data, endsAt, taken: false };
      current = entry;
      return entry;
    },
    /** Clears `entry` if it is still the installed entry. */
    clear(entry: PendingOAuth<T>): void {
      if (current === entry) current = null;
    },
    /**
     * Marks `entry` taken and runs `exchange` while `isExchanging()` is true. With `clearOnClaim`, drops the slot
     * immediately on claim so a later finish sees no pending sign-in.
     */
    async claim<R>(entry: PendingOAuth<T>, exchange: () => Promise<R>, { clearOnClaim = false } = {}): Promise<R> {
      if (current !== entry || entry.taken) throw new Error("pending OAuth sign-in is no longer claimable");
      (entry as { taken: boolean }).taken = true;
      if (clearOnClaim) current = null;
      exchanging = true;
      try {
        return await exchange();
      } finally {
        exchanging = false;
      }
    },
  };
}
