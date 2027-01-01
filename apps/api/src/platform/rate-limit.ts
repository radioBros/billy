import type { Redis } from "ioredis";
import { AppError, type Logger } from "@billy/shared";

/**
 * Fixed-window rate limiting for abuse-prone endpoints (login, 2FA, password
 * reset, re-auth). Keys are namespaced and hashed-free (callers pass an ip /
 * normalized email / user id). Redis-backed in the app, in-memory in tests.
 *
 * FAIL-OPEN: if Redis is unreachable the request is allowed (and logged) — the
 * per-account lockout in the DB remains as the backstop, and an outage of the
 * limiter must not lock every user out of the product.
 */
export interface RateLimitResult {
  allowed: boolean;
  /** Attempts counted in the current window (including this one). */
  count: number;
  /** Milliseconds until the window resets. */
  retryAfterMs: number;
}

export interface RateLimiter {
  hit(key: string, limit: number, windowMs: number): Promise<RateLimitResult>;
  /** Forget a key (e.g. clear the per-email login counter after a success). */
  reset(key: string): Promise<void>;
}

export class RedisRateLimiter implements RateLimiter {
  constructor(
    private readonly redis: Redis,
    private readonly logger: Logger,
    private readonly prefix = "rl:",
  ) {}

  async hit(key: string, limit: number, windowMs: number): Promise<RateLimitResult> {
    const k = this.prefix + key;
    try {
      const res = await this.redis.multi().incr(k).pexpire(k, windowMs, "NX").pttl(k).exec();
      const count = Number(res?.[0]?.[1] ?? 0);
      const ttl = Number(res?.[2]?.[1] ?? windowMs);
      return { allowed: count <= limit, count, retryAfterMs: ttl > 0 ? ttl : windowMs };
    } catch (err) {
      this.logger.warn({ err, key: key.split(":")[0] }, "rate limiter unavailable — failing open");
      return { allowed: true, count: 0, retryAfterMs: 0 };
    }
  }

  async reset(key: string): Promise<void> {
    try {
      await this.redis.del(this.prefix + key);
    } catch {
      // best effort
    }
  }
}

/** Process-local limiter (tests, and a fallback when no Redis is wired). */
export class MemoryRateLimiter implements RateLimiter {
  readonly #windows = new Map<string, { count: number; resetAt: number }>();
  constructor(private readonly now: () => number = () => Date.now()) {}

  async hit(key: string, limit: number, windowMs: number): Promise<RateLimitResult> {
    const nowMs = this.now();
    let w = this.#windows.get(key);
    if (!w || w.resetAt <= nowMs) {
      w = { count: 0, resetAt: nowMs + windowMs };
      this.#windows.set(key, w);
    }
    w.count += 1;
    return { allowed: w.count <= limit, count: w.count, retryAfterMs: w.resetAt - nowMs };
  }

  async reset(key: string): Promise<void> {
    this.#windows.delete(key);
  }
}

export interface LimitRule {
  /** Namespace, e.g. "login:ip". */
  name: string;
  limit: number;
  windowMs: number;
}

/**
 * Count one attempt against every rule; throw RATE_LIMITED (429, with
 * `retryAfterSeconds` in details) if any is over its limit. All rules are
 * counted even when an earlier one trips, so a blocked client keeps paying.
 */
export const enforceLimits = async (
  limiter: RateLimiter,
  checks: ReadonlyArray<{ rule: LimitRule; key: string }>,
): Promise<void> => {
  const results = await Promise.all(
    checks.map(({ rule, key }) => limiter.hit(`${rule.name}:${key}`, rule.limit, rule.windowMs)),
  );
  const blocked = results.filter((r) => !r.allowed);
  if (blocked.length > 0) {
    const retryAfterMs = Math.max(...blocked.map((r) => r.retryAfterMs));
    throw new AppError("RATE_LIMITED", "Too many attempts — try again later", {
      details: { retryAfterSeconds: String(Math.ceil(retryAfterMs / 1000)) },
    });
  }
};

const MIN = 60 * 1000;
/** The limits in force. Per-IP limits stop spraying; per-account limits stop targeted guessing. */
export const LIMITS = {
  loginIp: { name: "login:ip", limit: 30, windowMs: 15 * MIN },
  loginAccount: { name: "login:acct", limit: 10, windowMs: 15 * MIN },
  twoFactorIp: { name: "2fa:ip", limit: 30, windowMs: 15 * MIN },
  resetRequestIp: { name: "reset-req:ip", limit: 5, windowMs: 15 * MIN },
  resetRequestAccount: { name: "reset-req:acct", limit: 3, windowMs: 60 * MIN },
  resetConfirmIp: { name: "reset-confirm:ip", limit: 20, windowMs: 15 * MIN },
  reauthUser: { name: "reauth:user", limit: 10, windowMs: 15 * MIN },
} as const satisfies Record<string, LimitRule>;
