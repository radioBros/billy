/**
 * Per-account brute-force lockout logic. Pure decision
 * function over the consecutive-failure count: after `MAX_FAILS` the account is
 * temporarily locked; before that, escalating backoff. The counter resets on a
 * successful login. Responses stay uniform (`INVALID_CREDENTIALS`) — this only
 * decides timing/lock, never reveals account state.
 */

export const MAX_FAILS = 5;
export const LOCK_MS = 15 * 60 * 1000; // 15 min
export const BACKOFF_START_AFTER = 3;

export interface LockoutState {
  locked: boolean;
  /** Delay to apply before the next attempt is allowed (ms). */
  backoffMs: number;
}

export const lockoutState = (consecutiveFailures: number): LockoutState => {
  if (consecutiveFailures >= MAX_FAILS) {
    return { locked: true, backoffMs: LOCK_MS };
  }
  if (consecutiveFailures >= BACKOFF_START_AFTER) {
    // exponential: 3→1s, 4→2s
    const backoffMs = 2 ** (consecutiveFailures - BACKOFF_START_AFTER) * 1000;
    return { locked: false, backoffMs };
  }
  return { locked: false, backoffMs: 0 };
};

/** Longest a single lockout can last. */
export const MAX_LOCK_MS = 24 * 60 * 60 * 1000;

/**
 * Lock duration after `consecutiveFailures` failures: none below MAX_FAILS,
 * then LOCK_MS doubling with every further failure (15 min, 30 min, 1 h, …),
 * capped at {@link MAX_LOCK_MS}. The counter only resets on a successful login
 * or a password reset, so a slow, patient guesser keeps meeting longer locks —
 * while the real owner can always unlock via "Forgot password".
 */
export const lockDurationMs = (consecutiveFailures: number): number => {
  if (consecutiveFailures < MAX_FAILS) return 0;
  const exp = Math.min(consecutiveFailures - MAX_FAILS, 10);
  return Math.min(LOCK_MS * 2 ** exp, MAX_LOCK_MS);
};
