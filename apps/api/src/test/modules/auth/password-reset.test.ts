import { describe, it, expect } from "vitest";
import { createLogger, AppError } from "@billy/shared";
import { generateSync } from "otplib";
import type { DomainEventEmitter } from "@/platform/service.js";
import { AuthService, type AuthMailer, maskEmail } from "@/modules/auth/auth-service.js";
import { seedFirstAdmin } from "@/modules/auth/first-run.js";
import type { User, UserStore } from "@/modules/auth/users.js";
import type { Session, SessionStore, RevokedReason } from "@/modules/auth/sessions.js";
import type { TotpChallenge, TotpChallengeStore } from "@/modules/auth/totp.js";
import {
  type PasswordResetStore,
  type PasswordResetToken,
  hashResetToken,
  RESET_MAX_ATTEMPTS,
  RESET_TTL_MS,
} from "@/modules/auth/password-reset.js";
import { passwordWeakness } from "@/modules/auth/password-policy.js";
import { lockDurationMs, LOCK_MS, MAX_LOCK_MS } from "@/modules/auth/lockout.js";
import { MemoryRateLimiter } from "@/platform/rate-limit.js";
import { UserAdminService } from "@/modules/auth/user-admin.js";
import { authContextFor } from "@/modules/auth/users.js";

// ── In-memory fakes ──────────────────────────────────────────────────────────

class Users implements UserStore {
  readonly byId = new Map<string, User>();
  async findByEmail(email: string) {
    return [...this.byId.values()].find((u) => u.email === email.toLowerCase() && !u.deletedAt) ?? null;
  }
  async findById(id: string) {
    const u = this.byId.get(id);
    return u && !u.deletedAt ? u : null;
  }
  async create(u: User) {
    this.byId.set(u.id, u);
  }
  async update(id: string, patch: Partial<User>) {
    const u = this.byId.get(id);
    if (u) this.byId.set(id, { ...u, ...patch });
  }
  async incrementCounter(id: string, field: "failedLoginCount" | "totpFailedCount") {
    const u = this.byId.get(id)!;
    const next = (u[field] ?? 0) + 1;
    this.byId.set(id, { ...u, [field]: next });
    return next;
  }
  async countActiveAdmins() {
    return [...this.byId.values()].filter((u) => u.status === "active" && u.role !== "member").length;
  }
  async countActiveAdminsInAccount(accountId: string) {
    return [...this.byId.values()].filter((u) => u.role === "administrator" && u.accountId === accountId).length;
  }
  async countActiveSysadmins() {
    return [...this.byId.values()].filter((u) => u.role === "sysadmin" && u.status === "active").length;
  }
  async listActiveAdminIds() {
    return [];
  }
  async list(accountId: string) {
    return [...this.byId.values()].filter((u) => u.accountId === accountId);
  }
}

class Sessions implements SessionStore {
  readonly byId = new Map<string, Session>();
  async create(s: Session) {
    this.byId.set(s.id, s);
  }
  async findByTokenHash(hash: string) {
    return [...this.byId.values()].find((s) => s.sessionTokenHash === hash) ?? null;
  }
  async updateIdle() {}
  async update(id: string, patch: Partial<Session>) {
    const s = this.byId.get(id);
    if (s) this.byId.set(id, { ...s, ...patch });
  }
  async revoke(id: string, reason: RevokedReason) {
    const s = this.byId.get(id);
    if (s) this.byId.set(id, { ...s, revokedAt: new Date().toISOString(), revokedReason: reason });
  }
  async revokeAllForUser(userId: string, reason: RevokedReason, exceptSessionId?: string) {
    for (const [id, s] of this.byId) if (s.userId === userId && !s.revokedAt && id !== exceptSessionId) await this.revoke(id, reason);
  }
  live(userId: string) {
    return [...this.byId.values()].filter((s) => s.userId === userId && !s.revokedAt);
  }
}

class Challenges implements TotpChallengeStore {
  readonly byHash = new Map<string, TotpChallenge>();
  async create(c: TotpChallenge) {
    this.byHash.set(c.tokenHash, c);
  }
  async findByTokenHash(hash: string) {
    return this.byHash.get(hash) ?? null;
  }
  async delete(hash: string) {
    this.byHash.delete(hash);
  }
}

class Resets implements PasswordResetStore {
  readonly rows = new Map<string, PasswordResetToken>();
  async issue(t: PasswordResetToken) {
    await this.invalidateAllForUser(t.userId, t.createdAt);
    this.rows.set(t.tokenHash, t);
  }
  async find(h: string) {
    return this.rows.get(h) ?? null;
  }
  async recordAttempt(h: string) {
    const r = this.rows.get(h)!;
    r.attempts += 1;
    return r.attempts;
  }
  async consume(h: string, nowIso: string) {
    const r = this.rows.get(h);
    if (!r || r.usedAt || r.expiresAt <= nowIso || r.attempts >= RESET_MAX_ATTEMPTS) return false;
    r.usedAt = nowIso;
    return true;
  }
  async invalidateAllForUser(userId: string, nowIso: string) {
    for (const r of this.rows.values()) if (r.userId === userId && !r.usedAt) r.usedAt = nowIso;
  }
}

class Mailer implements AuthMailer {
  readonly resets: { to: string; link: string; accountId: string }[] = [];
  readonly changed: { to: string }[] = [];
  async sendPasswordReset(p: { to: string; link: string; accountId: string }) {
    this.resets.push(p);
  }
  async sendPasswordChanged(p: { to: string }) {
    this.changed.push(p);
  }
}

const logger = createLogger({ level: "silent", pretty: false, service: "test" });
const emitter: DomainEventEmitter = { emit() {} };
const EMAIL = "owner@example.com";
const PASSWORD = "Correct-Horse-Battery-Staple-1";
const NEW_PASSWORD = "Fresh-Orbit-Lantern-42";
const KEY = "unit-test-data-encryption-key-0123456789";

const setup = async (opts: { now?: () => number } = {}) => {
  const users = new Users();
  const sessions = new Sessions();
  const challenges = new Challenges();
  const resets = new Resets();
  const mailer = new Mailer();
  const limiter = new MemoryRateLimiter(opts.now);
  const svc = new AuthService({
    users,
    sessions,
    challenges,
    resets,
    mailer,
    limiter,
    emitter,
    logger,
    encryptionKey: KEY,
    appUrl: "https://billy.example.com/",
    ...(opts.now ? { now: opts.now } : {}),
  });
  await seedFirstAdmin({ users, emitter, logger, email: EMAIL, password: PASSWORD });
  const user = (await users.findByEmail(EMAIL))!;
  await users.update(user.id, { mustChangePassword: false });
  return { users, sessions, challenges, resets, mailer, limiter, svc, user };
};

const expectCode = async (p: Promise<unknown>, code: string) => {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(AppError);
  expect((err as AppError).code).toBe(code);
};

/** Request a reset and return the raw token from the mailed link. */
const requestToken = async (s: Awaited<ReturnType<typeof setup>>, email = EMAIL, ip = "10.0.0.1") => {
  const { done } = await s.svc.requestPasswordReset(email, ip, "ua");
  await done;
  const link = s.mailer.resets.at(-1)?.link ?? "";
  return link.split("#token=")[1] ?? "";
};

const nextCode = (secret: string, steps = 1) =>
  generateSync({ secret, epoch: Math.floor(Date.now() / 1000) + 30 * steps });

const enableTotp = async (s: Awaited<ReturnType<typeof setup>>) => {
  const { secret } = await s.svc.totpSetup(s.user.id);
  const { backupCodes } = await s.svc.totpEnable(s.user.id, generateSync({ secret }));
  return { secret, backupCodes };
};

// ── Password policy ──────────────────────────────────────────────────────────

describe("password policy", () => {
  it("requires 12+ chars and rejects common, repetitive and email-based passwords", () => {
    expect(passwordWeakness("short-pw-1")).toBe("tooShort");
    expect(passwordWeakness("password1234")).toBe("common");
    expect(passwordWeakness("abababababab")).toBe("repetitive");
    expect(passwordWeakness("owner-rules-2027", { email: "owner@example.com" })).toBe("containsEmail");
    expect(passwordWeakness(NEW_PASSWORD, { email: EMAIL })).toBeNull();
  });
});

describe("lockout schedule", () => {
  it("locks from the 5th failure, doubling up to 24h", () => {
    expect(lockDurationMs(4)).toBe(0);
    expect(lockDurationMs(5)).toBe(LOCK_MS);
    expect(lockDurationMs(6)).toBe(LOCK_MS * 2);
    expect(lockDurationMs(50)).toBe(MAX_LOCK_MS);
  });
});

// ── Request ──────────────────────────────────────────────────────────────────

describe("password reset — request", () => {
  it("mails a fragment link to an active user and stores only the token hash", async () => {
    const s = await setup();
    const token = await requestToken(s);
    expect(s.mailer.resets[0]!.link).toMatch(/^https:\/\/billy\.example\.com\/reset-password#token=[\w-]{43}$/u);
    expect(s.mailer.resets[0]!.accountId).toBe("default"); // sysadmin (accountId null) → default SMTP
    const row = [...s.resets.rows.values()][0]!;
    expect(row.tokenHash).toBe(hashResetToken(token));
    expect(JSON.stringify(row)).not.toContain(token);
  });

  it("answers the same for an unknown address and sends nothing (no enumeration)", async () => {
    const s = await setup();
    const { done } = await s.svc.requestPasswordReset("nobody@example.com", "10.0.0.1", "ua");
    await done;
    expect(s.mailer.resets).toHaveLength(0);
  });

  it("does not mail disabled users", async () => {
    const s = await setup();
    await s.users.update(s.user.id, { status: "disabled" });
    await requestToken(s);
    expect(s.mailer.resets).toHaveLength(0);
  });

  it("is rate limited per address (3/hour) regardless of IP", async () => {
    const s = await setup();
    for (let i = 0; i < 3; i++) await requestToken(s, EMAIL, `10.0.0.${i}`);
    await expectCode(s.svc.requestPasswordReset(EMAIL, "10.9.9.9", "ua"), "RATE_LIMITED");
  });

  it("a newer link voids the older one", async () => {
    const s = await setup();
    const first = await requestToken(s);
    await requestToken(s, EMAIL, "10.0.0.2");
    expect(await s.svc.inspectPasswordReset(first, "ip")).toEqual({ valid: false });
  });
});

// ── Confirm ──────────────────────────────────────────────────────────────────

describe("password reset — confirm", () => {
  it("sets the new password, clears the lockout, revokes sessions, is single-use, and mails a notice", async () => {
    const s = await setup();
    const outcome = await s.svc.login(EMAIL, PASSWORD, "ip", "ua");
    expect(outcome.status).toBe("authenticated");
    await s.users.update(s.user.id, { failedLoginCount: 7, lockedUntil: new Date(Date.now() + 3_600_000).toISOString() });
    const token = await requestToken(s);
    expect(await s.svc.inspectPasswordReset(token, "ip")).toEqual({ valid: true, twoFactorRequired: false, email: "ow***@example.com" });

    await s.svc.completePasswordReset(token, NEW_PASSWORD, undefined, "ip");

    expect(s.sessions.live(s.user.id)).toHaveLength(0);
    const u = (await s.users.findById(s.user.id))!;
    expect(u.failedLoginCount).toBe(0);
    expect(u.lockedUntil).toBeNull();
    expect(s.mailer.changed).toHaveLength(1);
    expect((await s.svc.login(EMAIL, NEW_PASSWORD, "ip", "ua")).status).toBe("authenticated");
    await expectCode(s.svc.login(EMAIL, PASSWORD, "ip", "ua"), "INVALID_CREDENTIALS");
    await expectCode(s.svc.completePasswordReset(token, "Another-Strong-Pass-7", undefined, "ip"), "RESET_TOKEN_INVALID");
  });

  it("rejects a weak password without using up the link", async () => {
    const s = await setup();
    const token = await requestToken(s);
    await expectCode(s.svc.completePasswordReset(token, "password1234", undefined, "ip"), "VALIDATION_FAILED");
    await s.svc.completePasswordReset(token, NEW_PASSWORD, undefined, "ip");
  });

  it("rejects an expired link", async () => {
    let now = Date.now();
    const s = await setup({ now: () => now });
    const token = await requestToken(s);
    now += RESET_TTL_MS + 1;
    await expectCode(s.svc.completePasswordReset(token, NEW_PASSWORD, undefined, "ip"), "RESET_TOKEN_INVALID");
  });

  it("rejects a garbage token", async () => {
    const s = await setup();
    await expectCode(s.svc.completePasswordReset("not-a-token", NEW_PASSWORD, undefined, "ip"), "RESET_TOKEN_INVALID");
  });
});

describe("password reset — two-factor users", () => {
  it("requires the second factor: missing → TWO_FACTOR_REQUIRED, wrong → TWO_FACTOR_INVALID, right → done", async () => {
    const s = await setup();
    const { secret } = await enableTotp(s);
    const token = await requestToken(s);
    expect(await s.svc.inspectPasswordReset(token, "ip")).toMatchObject({ valid: true, twoFactorRequired: true });
    await expectCode(s.svc.completePasswordReset(token, NEW_PASSWORD, undefined, "ip"), "TWO_FACTOR_REQUIRED");
    await expectCode(s.svc.completePasswordReset(token, NEW_PASSWORD, "000000", "ip"), "TWO_FACTOR_INVALID");
    await s.svc.completePasswordReset(token, NEW_PASSWORD, nextCode(secret), "ip");
    // 2FA stays ON — a reset never bypasses or removes it.
    expect((await s.users.findById(s.user.id))!.totpEnabled).toBe(true);
    expect((await s.svc.login(EMAIL, NEW_PASSWORD, "ip", "ua")).status).toBe("2fa_required");
  });

  it("accepts a backup code and consumes it", async () => {
    const s = await setup();
    const { backupCodes } = await enableTotp(s);
    const token = await requestToken(s);
    await s.svc.completePasswordReset(token, NEW_PASSWORD, backupCodes[0]!, "ip");
    expect((await s.users.findById(s.user.id))!.totpBackupCodes).toHaveLength(backupCodes.length - 1);
  });

  it("burns the link after repeated wrong codes", async () => {
    const s = await setup();
    const { secret } = await enableTotp(s);
    const token = await requestToken(s);
    for (let i = 1; i < RESET_MAX_ATTEMPTS; i++) {
      await expectCode(s.svc.completePasswordReset(token, NEW_PASSWORD, "000000", "ip"), "TWO_FACTOR_INVALID");
    }
    await expectCode(s.svc.completePasswordReset(token, NEW_PASSWORD, "000000", "ip"), "RESET_TOKEN_INVALID");
    await s.users.update(s.user.id, { totpLockedUntil: null });
    await expectCode(s.svc.completePasswordReset(token, NEW_PASSWORD, nextCode(secret), "ip"), "RESET_TOKEN_INVALID");
  });
});

// ── Login hardening ──────────────────────────────────────────────────────────

describe("login hardening", () => {
  it("locks after 5 wrong passwords — even the right password is refused while locked", async () => {
    const s = await setup();
    for (let i = 0; i < 5; i++) await expectCode(s.svc.login(EMAIL, "wrong-password-x", `10.0.1.${i}`, "ua"), "INVALID_CREDENTIALS");
    await expectCode(s.svc.login(EMAIL, PASSWORD, "10.0.2.1", "ua"), "INVALID_CREDENTIALS");
    expect((await s.users.findById(s.user.id))!.lockedUntil).not.toBeNull();
  });

  it("rate limits one IP spraying many accounts", async () => {
    const s = await setup();
    for (let i = 0; i < 30; i++) await expectCode(s.svc.login(`u${i}@example.com`, "x", "10.0.0.9", "ua"), "INVALID_CREDENTIALS");
    await expectCode(s.svc.login(EMAIL, PASSWORD, "10.0.0.9", "ua"), "RATE_LIMITED");
  });

  it("a TOTP code cannot be used twice", async () => {
    const s = await setup();
    const { secret } = await enableTotp(s);
    const code = nextCode(secret);
    const first = await s.svc.login(EMAIL, PASSWORD, "ip", "ua");
    if (first.status !== "2fa_required") throw new Error("expected 2fa");
    await s.svc.verifyLoginTwoFactor(first.pendingToken, code, "ip", "ua");
    const second = await s.svc.login(EMAIL, PASSWORD, "ip", "ua");
    if (second.status !== "2fa_required") throw new Error("expected 2fa");
    await expectCode(s.svc.verifyLoginTwoFactor(second.pendingToken, code, "ip", "ua"), "INVALID_CREDENTIALS");
  });

  it("change-password keeps the caller's session, revokes the others, and counts wrong guesses", async () => {
    const s = await setup();
    const a = await s.svc.login(EMAIL, PASSWORD, "ip", "ua");
    await s.svc.login(EMAIL, PASSWORD, "ip", "ua");
    if (a.status !== "authenticated") throw new Error("expected session");
    const current = s.sessions.live(s.user.id)[0]!.id;
    await expectCode(s.svc.changePassword(s.user.id, "bad-guess", NEW_PASSWORD, { currentSessionId: current }), "INVALID_CREDENTIALS");
    expect((await s.users.findById(s.user.id))!.failedLoginCount).toBe(1);
    await s.svc.changePassword(s.user.id, PASSWORD, NEW_PASSWORD, { currentSessionId: current });
    expect(s.sessions.live(s.user.id).map((x) => x.id)).toEqual([current]);
    expect(s.mailer.changed).toHaveLength(1);
  });
});

describe("admin 2FA reset", () => {
  it("lets an admin clear another user's 2FA (not their own) and revokes their sessions", async () => {
    const s = await setup();
    const admin = new UserAdminService({ users: s.users, emitter, logger, authService: s.svc });
    const sysCtx = authContextFor(s.user, "default");
    await admin.create(sysCtx, { email: "staff@example.com", displayName: "Staff", role: "member", password: PASSWORD });
    const staff = (await s.users.findByEmail("staff@example.com"))!;
    await s.users.update(staff.id, { totpEnabled: true, totpSecret: "x", totpBackupCodes: ["h"] });
    const res = await admin.resetTwoFactor(sysCtx, staff.id);
    expect(res.totpEnabled).toBe(false);
    expect((await s.users.findById(staff.id))!.totpSecret).toBeNull();
    await s.users.update(s.user.id, { totpEnabled: true });
    await expectCode(admin.resetTwoFactor(sysCtx, s.user.id), "FORBIDDEN");
  });
});

describe("maskEmail", () => {
  it("keeps the domain and a hint of the local part", () => {
    expect(maskEmail("ann@example.com")).toBe("a**@example.com");
    expect(maskEmail("a@b.c")).toBe("a**@b.c");
  });
});
