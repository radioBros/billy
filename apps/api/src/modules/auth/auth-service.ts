import { ObjectId } from "mongodb";
import { AppError, type Logger } from "@billy/shared";
import type { AuthContext } from "@billy/types";
import type { DomainEventEmitter } from "@/platform/service.js";
import { encryptField, decryptField } from "@/platform/crypto.js";
import { hashPassword, verifyPassword, dummyVerify } from "@/modules/auth/password.js";
import {
  generateSessionToken,
  hashSessionToken,
  computeExpiries,
  extendIdle,
  isSessionValid,
} from "@/modules/auth/session.js";
import { lockDurationMs, MAX_FAILS } from "@/modules/auth/lockout.js";
import { passwordWeakness } from "@/modules/auth/password-policy.js";
import {
  type PasswordResetStore,
  generateResetToken,
  hashResetToken,
  isResetUsable,
  RESET_TTL_MS,
  RESET_MAX_ATTEMPTS,
} from "@/modules/auth/password-reset.js";
import { type RateLimiter, enforceLimits, LIMITS } from "@/platform/rate-limit.js";
import {
  type UserStore,
  type User,
  type Principal,
  toPrincipal,
  authContextFor,
  PasswordPolicy,
} from "@/modules/auth/users.js";
import type { SessionStore, Session, RevokedReason } from "@/modules/auth/sessions.js";
import {
  type TotpChallengeStore,
  type TotpChallenge,
  createTotpSecret,
  verifyTotpStep,
  generateBackupCodes,
  consumeBackupCode,
  generatePendingToken,
  hashPendingToken,
  isChallengeValid,
  CHALLENGE_TTL_MS,
} from "@/modules/auth/totp.js";

export interface AuthServiceDeps {
  users: UserStore;
  sessions: SessionStore;
  emitter: DomainEventEmitter;
  logger: Logger;
  /** Two-factor challenge store (pending-2FA login state). Optional so legacy tests without 2FA still construct. */
  challenges?: TotpChallengeStore;
  /** Key material for TOTP-secret field encryption (config.DATA_ENCRYPTION_KEY). */
  encryptionKey?: string;
  /** injectable clock for deterministic tests */
  now?: () => number;
  /**
   * Minimal account lookup for the sysadmin assume-account flow (verifies the
   * target account exists + is active). Optional so legacy constructions still work.
   */
  accounts?: { findByIdRaw(id: string): Promise<{ deletedAt?: string | null; status: string } | null> };
  /** Brute-force rate limiter (Redis in the app). Optional: absent → no rate limiting (unit tests). */
  limiter?: RateLimiter;
  /** Password-reset token store. Absent → the reset flow is disabled. */
  resets?: PasswordResetStore;
  /** Transactional mail for the auth flows (reset link, "password changed"). */
  mailer?: AuthMailer;
  /** Public web origin, used to build the reset link (config.APP_URL). */
  appUrl?: string;
}

/** Locale of an auth email (matches the email catalog). */
export type AuthMailLocale = "en" | "es" | "it" | "fr" | "ru" | "pt" | "de";

/** Outbound auth mail port (implemented over EmailService in index.ts). */
export interface AuthMailer {
  sendPasswordReset(p: { to: string; link: string; locale: AuthMailLocale; accountId: string }): Promise<void>;
  sendPasswordChanged(p: { to: string; resetLink: string; locale: AuthMailLocale; accountId: string }): Promise<void>;
}

/** What the reset page learns from a token (nothing if it's not usable). */
export type ResetTokenInfo = { valid: false } | { valid: true; twoFactorRequired: boolean; email: string };

export interface LoginResult {
  token: string;
  maxAgeMs: number;
  principal: Principal;
}

/** Login outcome: either a full session, or a 2FA challenge the client must complete. */
export type LoginOutcome =
  | ({ status: "authenticated" } & LoginResult)
  | { status: "2fa_required"; pendingToken: string; expiresInMs: number };

export interface ResolvedSession {
  user: User;
  session: Session;
  authContext: AuthContext;
  principal: Principal;
}

export class AuthService {
  private readonly users: UserStore;
  private readonly sessions: SessionStore;
  private readonly emitter: DomainEventEmitter;
  private readonly logger: Logger;
  private readonly challenges?: TotpChallengeStore;
  private readonly encryptionKey?: string;
  private readonly now: () => number;
  private readonly accounts?: AuthServiceDeps["accounts"];
  private readonly limiter?: RateLimiter;
  private readonly resets?: PasswordResetStore;
  private readonly mailer?: AuthMailer;
  private readonly appUrl: string;

  constructor(deps: AuthServiceDeps) {
    this.users = deps.users;
    this.sessions = deps.sessions;
    this.emitter = deps.emitter;
    this.logger = deps.logger;
    this.challenges = deps.challenges;
    this.encryptionKey = deps.encryptionKey;
    this.now = deps.now ?? (() => Date.now());
    this.accounts = deps.accounts;
    this.limiter = deps.limiter;
    this.resets = deps.resets;
    this.mailer = deps.mailer;
    this.appUrl = (deps.appUrl ?? "http://localhost:8080").replace(/\/+$/u, "");
  }

  /** Count an attempt against the given rules (no-op without a limiter). */
  private async limit(checks: Parameters<typeof enforceLimits>[1]): Promise<void> {
    if (this.limiter) await enforceLimits(this.limiter, checks);
  }

  /**
   * Record one failed password check atomically and (re)lock the account once
   * the count reaches MAX_FAILS, with a growing lock (see lockDurationMs).
   */
  private async recordPasswordFailure(user: User, nowMs: number, reason: string): Promise<void> {
    const fails = await this.users.incrementCounter(user.id, "failedLoginCount");
    const lockMs = lockDurationMs(fails);
    if (lockMs > 0) {
      await this.users.update(user.id, { lockedUntil: new Date(nowMs + lockMs).toISOString() });
      if (fails === MAX_FAILS) this.emit("auth.account_locked", user.id, user.id);
    }
    this.emitLoginFailed(user.id, reason);
  }

  /** Same for second-factor codes (independent counter + lock). */
  private async recordTotpFailure(user: User, nowMs: number, reason: string): Promise<void> {
    const fails = await this.users.incrementCounter(user.id, "totpFailedCount");
    const lockMs = lockDurationMs(fails);
    if (lockMs > 0) {
      await this.users.update(user.id, { totpLockedUntil: new Date(nowMs + lockMs).toISOString() });
    }
    this.emitLoginFailed(user.id, reason);
  }

  /**
   * Check a second factor: a live TOTP code (single-use per time step) or a
   * single-use backup code. Returns the user patch that records the use, or
   * null when the code is wrong. Does NOT count failures (callers do).
   */
  private async checkSecondFactor(user: User, code: string): Promise<Partial<User> | null> {
    const secret = this.decryptSecret(user.totpSecret);
    const step = secret ? verifyTotpStep(secret, code, user.totpLastTimeStep ?? null) : null;
    if (step !== null) return { totpLastTimeStep: step };
    const remaining = await consumeBackupCode(user.totpBackupCodes, code);
    if (remaining) {
      this.emit("auth.two_factor_backup_used", user.id, user.id);
      return { totpBackupCodes: remaining };
    }
    return null;
  }

  /**
   * Login. Enumeration-safe (dummy verify on unknown/
   * inactive user, uniform INVALID_CREDENTIALS), per-account lockout, session
   * rotation on success (a fresh session; no fixation).
   */
  async login(email: string, password: string, ip: string, ua: string): Promise<LoginOutcome> {
    const normalized = email.trim().toLowerCase();
    // Rate limits first (per IP + per target account): cheap, and they stop
    // password spraying and targeted guessing before any argon2 work.
    await this.limit([
      { rule: LIMITS.loginIp, key: ip },
      { rule: LIMITS.loginAccount, key: normalized },
    ]);
    const nowMs = this.now();
    const user = await this.users.findByEmail(normalized);

    if (!user || user.status !== "active") {
      await dummyVerify(password); // spend comparable time
      throw invalidCredentials();
    }

    if (user.lockedUntil && Date.parse(user.lockedUntil) > nowMs) {
      await dummyVerify(password); // no timing tell that the account is locked
      this.emitLoginFailed(user.id, "locked");
      throw invalidCredentials();
    }

    const ok = await verifyPassword(user.passwordHash, password);
    if (!ok) {
      await this.recordPasswordFailure(user, nowMs, "bad_password");
      throw invalidCredentials();
    }

    // Password correct — reset lockout counters.
    if (user.failedLoginCount || user.lockedUntil) {
      await this.users.update(user.id, { failedLoginCount: 0, lockedUntil: null });
    }
    await this.limiter?.reset(`${LIMITS.loginAccount.name}:${normalized}`);

    // Second factor gate: a 2FA-enabled user does NOT get a session yet — issue a
    // short-lived pending challenge that /login/verify-2fa must complete.
    if (user.totpEnabled) {
      return this.issueChallenge(user, ip, ua, nowMs);
    }

    return this.completeLogin(user, ip, ua, nowMs, false);
  }

  /** Password-verified 2FA user → issue a single-use pending challenge (no session yet). */
  private async issueChallenge(user: User, ip: string, ua: string, nowMs: number): Promise<LoginOutcome> {
    if (!this.challenges) {
      throw new AppError("INTERNAL_ERROR", "2FA challenge store not configured");
    }
    const pendingToken = generatePendingToken();
    const challenge: TotpChallenge = {
      tokenHash: hashPendingToken(pendingToken),
      userId: user.id,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + CHALLENGE_TTL_MS).toISOString(),
      ip,
      userAgent: ua,
    };
    await this.challenges.create(challenge);
    this.emit("auth.two_factor_challenged", user.id, user.id);
    return { status: "2fa_required", pendingToken, expiresInMs: CHALLENGE_TTL_MS };
  }

  /** Mint + persist a full session and return the authenticated outcome. */
  private async completeLogin(
    user: User,
    ip: string,
    ua: string,
    nowMs: number,
    amrTwoFactor: boolean,
  ): Promise<LoginOutcome> {
    const { token, session } = this.mintSession(user, ip, ua, nowMs, amrTwoFactor);
    await this.sessions.create(session);
    this.emit("auth.login", user.id, user.id);
    return {
      status: "authenticated",
      token,
      maxAgeMs: Date.parse(session.idleExpiresAt) - nowMs,
      principal: toPrincipal(user, session.amrTwoFactor),
    };
  }

  /**
   * Complete the second factor. Exchanges a valid pending
   * challenge for a full session, after verifying a live TOTP code OR consuming a
   * single-use backup code. Enumeration-safe: any failure → INVALID_CREDENTIALS
   * (the challenge token is the only thing the client holds; a bad token and a
   * bad code are indistinguishable). Per-account lockout on repeated bad codes.
   */
  async verifyLoginTwoFactor(pendingToken: string, code: string, ip: string, ua: string): Promise<LoginResult> {
    if (!this.challenges) {
      throw new AppError("INTERNAL_ERROR", "2FA challenge store not configured");
    }
    await this.limit([{ rule: LIMITS.twoFactorIp, key: ip }]);
    const nowMs = this.now();
    const challenge = await this.challenges.findByTokenHash(hashPendingToken(pendingToken));
    if (!challenge || !isChallengeValid(challenge, nowMs)) {
      if (challenge) await this.challenges.delete(challenge.tokenHash);
      throw invalidCredentials();
    }

    const user = await this.users.findById(challenge.userId);
    // A challenge issued before the password was last changed/reset is void.
    const staleChallenge =
      !!user?.passwordChangedAt && Date.parse(challenge.createdAt) < Date.parse(user.passwordChangedAt);
    if (!user || user.status !== "active" || !user.totpEnabled || staleChallenge) {
      await this.challenges.delete(challenge.tokenHash);
      throw invalidCredentials();
    }

    // Code-verification lockout (independent of the password lockout).
    if (user.totpLockedUntil && Date.parse(user.totpLockedUntil) > nowMs) {
      throw invalidCredentials();
    }

    const used = await this.checkSecondFactor(user, code);
    if (!used) {
      await this.recordTotpFailure(user, nowMs, "bad_2fa");
      throw invalidCredentials();
    }

    // Success — consume the single-use challenge, record the code use, reset the 2FA lockout, mint session.
    await this.challenges.delete(challenge.tokenHash);
    await this.users.update(user.id, { ...used, totpFailedCount: 0, totpLockedUntil: null });
    const outcome = await this.completeLogin(user, ip, ua, nowMs, true);
    // completeLogin always returns "authenticated" here.
    const { status: _s, ...result } = outcome as { status: "authenticated" } & LoginResult;
    return result;
  }

  async logout(token: string | undefined): Promise<void> {
    if (!token) return;
    const s = await this.sessions.findByTokenHash(hashSessionToken(token));
    if (s && !s.revokedAt) {
      await this.sessions.revoke(s.id, "logout");
      this.emit("auth.logout", s.userId, s.id);
      void this.emitter.emit({ name: "auth.session_revoked", actorId: s.userId, entityType: "session", entityId: s.id, payload: { userId: s.userId } });
    }
  }

  /** Resolve a cookie token → principal/authContext, or null. */
  async resolve(token: string | undefined): Promise<ResolvedSession | null> {
    if (!token) return null;
    const nowMs = this.now();
    const session = await this.sessions.findByTokenHash(hashSessionToken(token));
    if (!session || !isSessionValid(session, nowMs)) return null;
    const user = await this.users.findById(session.userId);
    if (!user || user.status !== "active") return null;
    // Only a sysadmin's assumed account is honored. For a normal user the
    // session's activeAccountId is IGNORED — authContextFor keys off
    // user.accountId, so a non-sysadmin can never move their own scope.
    const activeAccountId = user.role === "sysadmin" ? session.activeAccountId ?? null : null;
    return {
      user,
      session,
      authContext: authContextFor(user, activeAccountId),
      principal: toPrincipal(user, session.amrTwoFactor, activeAccountId),
    };
  }

  /**
   * SYSADMIN account switch: set the session's active account. Hard-gated to the
   * sysadmin role — any other caller is rejected. The next request resolves under
   * the assumed account. Verifies the target account exists + is active.
   */
  async assumeAccount(token: string | undefined, accountId: string): Promise<boolean> {
    if (!token) return false;
    const session = await this.sessions.findByTokenHash(hashSessionToken(token));
    if (!session || !isSessionValid(session, this.now())) return false;
    const user = await this.users.findById(session.userId);
    if (!user || user.status !== "active" || user.role !== "sysadmin") return false;
    const account = await this.accounts?.findByIdRaw(accountId);
    if (!account || account.deletedAt || account.status !== "active") return false;
    await this.sessions.update(session.id, { activeAccountId: accountId });
    return true;
  }

  /** Sliding-expiry renewal. Returns new maxAge + principal. */
  async refresh(token: string | undefined): Promise<LoginResult | null> {
    const resolved = await this.resolve(token);
    if (!resolved || !token) return null;
    const nowMs = this.now();
    const newIdle = extendIdle(resolved.session, nowMs);
    await this.sessions.updateIdle(resolved.session.id, newIdle, new Date(nowMs).toISOString());
    return { token, maxAgeMs: Date.parse(newIdle) - nowMs, principal: resolved.principal };
  }

  private mintSession(
    user: User,
    ip: string,
    ua: string,
    nowMs: number,
    amrTwoFactor: boolean,
  ): { token: string; session: Session } {
    const token = generateSessionToken();
    const exp = computeExpiries(nowMs);
    const iso = new Date(nowMs).toISOString();
    const session: Session = {
      id: new ObjectId().toHexString(),
      sessionTokenHash: hashSessionToken(token),
      userId: user.id,
      createdAt: iso,
      lastSeenAt: iso,
      idleExpiresAt: exp.idleExpiresAt,
      absoluteExpiresAt: exp.absoluteExpiresAt,
      revokedAt: null,
      revokedReason: null,
      ipAddress: ip,
      userAgent: ua,
      // true only after the second factor completed. A
      // password-only login of a non-2FA user stays false.
      amrTwoFactor,
    };
    return { token, session };
  }

  // ── TOTP field-encryption helpers ──────────────────────────────────────────

  private encryptSecret(plaintext: string): string {
    if (!this.encryptionKey) throw new AppError("INTERNAL_ERROR", "encryption key not configured");
    return encryptField(plaintext, this.encryptionKey);
  }

  private decryptSecret(ciphertext: string | null | undefined): string | null {
    if (!ciphertext || !this.encryptionKey) return null;
    try {
      return decryptField(ciphertext, this.encryptionKey);
    } catch {
      return null;
    }
  }

  // ── Self-service password change ────────────────────────────────────────────

  /**
   * Change the caller's own password. Re-authenticates with `currentPassword`
   * (uniform INVALID_CREDENTIALS on mismatch; wrong guesses count toward the
   * account lockout and are rate limited, so a stolen session cannot be used to
   * brute-force the password), enforces the password policy, clears
   * `mustChangePassword`, revokes every OTHER session (the caller's current one
   * is kept), voids outstanding reset links, and emails a "password changed"
   * notice.
   */
  async changePassword(
    userId: string,
    currentPassword: string,
    newPassword: string,
    opts: { currentSessionId?: string; locale?: AuthMailLocale } = {},
  ): Promise<void> {
    await this.limit([{ rule: LIMITS.reauthUser, key: userId }]);
    const nowMs = this.now();
    const user = await this.users.findById(userId);
    if (!user || user.status !== "active") throw invalidCredentials();
    if (user.lockedUntil && Date.parse(user.lockedUntil) > nowMs) throw invalidCredentials();

    const ok = await verifyPassword(user.passwordHash, currentPassword);
    if (!ok) {
      await this.recordPasswordFailure(user, nowMs, "change_password_bad_current");
      throw invalidCredentials();
    }

    this.assertStrongPassword(newPassword, user.email);
    if (await verifyPassword(user.passwordHash, newPassword)) {
      throw new AppError("VALIDATION_FAILED", "The new password must differ from the current one", {
        details: { newPassword: "password.sameAsCurrent" },
      });
    }

    const iso = new Date(nowMs).toISOString();
    const passwordHash = await hashPassword(newPassword);
    await this.users.update(user.id, {
      passwordHash,
      passwordChangedAt: iso,
      mustChangePassword: false,
      failedLoginCount: 0,
      lockedUntil: null,
    });
    await this.sessions.revokeAllForUser(user.id, "password_change", opts.currentSessionId);
    this.emitSessionsRevoked(user.id, opts.currentSessionId);
    await this.resets?.invalidateAllForUser(user.id, iso);
    this.emit("auth.password_changed", user.id, user.id);
    this.notifyPasswordChanged(user, opts.locale ?? "en");
  }

  /** Throw VALIDATION_FAILED (field `newPassword`) if the password is weak. */
  private assertStrongPassword(password: string, email: string): void {
    const weakness = passwordWeakness(password, { email });
    if (weakness) {
      throw new AppError("VALIDATION_FAILED", "The new password does not meet the password policy", {
        details: { newPassword: `password.${weakness}` },
      });
    }
  }

  /** Fire-and-forget "your password was changed" notice (never blocks or fails the change). */
  private notifyPasswordChanged(user: User, locale: AuthMailLocale): void {
    if (!this.mailer) return;
    void this.mailer
      .sendPasswordChanged({
        to: user.email,
        resetLink: `${this.appUrl}/forgot-password`,
        locale,
        accountId: user.accountId ?? "default",
      })
      .catch((err: unknown) => this.logger.warn({ err, userId: user.id }, "password-changed notice not sent"));
  }

  // ── Self-service password reset ─────────────────────────────────────────────

  /**
   * Start a reset. ALWAYS resolves the same way whether or not the email
   * belongs to an account (no enumeration); the token issue + email enqueue run
   * in the background so the response time doesn't tell either. Only active
   * users get a mail. Rate limited per IP and per address.
   */
  async requestPasswordReset(
    email: string,
    ip: string,
    ua: string,
    locale: AuthMailLocale = "en",
  ): Promise<{ done: Promise<void> }> {
    const normalized = email.trim().toLowerCase();
    await this.limit([
      { rule: LIMITS.resetRequestIp, key: ip },
      { rule: LIMITS.resetRequestAccount, key: normalized },
    ]);
    const done = this.issueReset(normalized, ip, ua, locale).catch((err: unknown) => {
      this.logger.error({ err }, "password reset request failed");
    });
    return { done };
  }

  private async issueReset(email: string, ip: string, ua: string, locale: AuthMailLocale): Promise<void> {
    if (!this.resets || !this.mailer) {
      this.logger.warn("password reset requested but the reset flow is not configured");
      return;
    }
    const user = await this.users.findByEmail(email);
    if (!user || user.status !== "active") return;
    const nowMs = this.now();
    const token = generateResetToken();
    const expiresAt = new Date(nowMs + RESET_TTL_MS);
    await this.resets.issue({
      tokenHash: hashResetToken(token),
      userId: user.id,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: expiresAt.toISOString(),
      expireAt: expiresAt,
      usedAt: null,
      attempts: 0,
      ip,
      userAgent: ua,
    });
    // Token in the URL FRAGMENT: never sent to any server, so it can't land in
    // access logs, proxies or a Referer header. The page reads and strips it.
    const link = `${this.appUrl}/reset-password#token=${token}`;
    await this.mailer.sendPasswordReset({ to: user.email, link, locale, accountId: user.accountId ?? "default" });
    this.emit("auth.password_reset_requested", user.id, user.id);
  }

  /** Load a token + its user if both are still usable. */
  private async loadReset(token: string): Promise<{ tokenHash: string; user: User } | null> {
    if (!this.resets || !token) return null;
    const tokenHash = hashResetToken(token);
    const row = await this.resets.find(tokenHash);
    if (!row || !isResetUsable(row, this.now())) return null;
    const user = await this.users.findById(row.userId);
    if (!user || user.status !== "active") return null;
    return { tokenHash, user };
  }

  /** What the reset page needs: is the link usable, and must it ask for a 2FA code. */
  async inspectPasswordReset(token: string, ip: string): Promise<ResetTokenInfo> {
    await this.limit([{ rule: LIMITS.resetConfirmIp, key: ip }]);
    const found = await this.loadReset(token);
    if (!found) return { valid: false };
    return { valid: true, twoFactorRequired: !!found.user.totpEnabled, email: maskEmail(found.user.email) };
  }

  /**
   * Complete a reset: a usable single-use token + (for a 2FA user) a valid TOTP
   * or backup code + a policy-compliant password. 2FA is NOT bypassed by a
   * reset — the email link alone only proves mailbox access. A user who lost
   * both password and authenticator (and backup codes) needs an administrator
   * to reset their 2FA. On success: new password, lockouts cleared, every
   * session revoked, every other reset link voided, notice mailed. No auto-login:
   * the user signs in normally (2FA included).
   */
  async completePasswordReset(
    token: string,
    newPassword: string,
    code: string | undefined,
    ip: string,
    opts: { locale?: AuthMailLocale } = {},
  ): Promise<void> {
    await this.limit([{ rule: LIMITS.resetConfirmIp, key: ip }]);
    const found = await this.loadReset(token);
    if (!found) throw resetTokenInvalid();
    const { tokenHash, user } = found;
    const nowMs = this.now();

    // Cheap, side-effect-free check first so a weak password never burns a backup code.
    this.assertStrongPassword(newPassword, user.email);

    let secondFactorPatch: Partial<User> = {};
    if (user.totpEnabled) {
      if (!code) throw new AppError("TWO_FACTOR_REQUIRED", "A two-factor code is required");
      if (user.totpLockedUntil && Date.parse(user.totpLockedUntil) > nowMs) {
        throw new AppError("TWO_FACTOR_INVALID", "Invalid two-factor code");
      }
      const used = await this.checkSecondFactor(user, code);
      if (!used) {
        const attempts = await this.resets!.recordAttempt(tokenHash);
        await this.recordTotpFailure(user, nowMs, "reset_bad_2fa");
        if (attempts >= RESET_MAX_ATTEMPTS) throw resetTokenInvalid();
        throw new AppError("TWO_FACTOR_INVALID", "Invalid two-factor code");
      }
      secondFactorPatch = { ...used, totpFailedCount: 0, totpLockedUntil: null };
    }

    const iso = new Date(nowMs).toISOString();
    // Atomic single use: of two parallel submits only one wins.
    if (!(await this.resets!.consume(tokenHash, iso))) throw resetTokenInvalid();

    await this.users.update(user.id, {
      ...secondFactorPatch,
      passwordHash: await hashPassword(newPassword),
      passwordChangedAt: iso,
      mustChangePassword: false,
      failedLoginCount: 0,
      lockedUntil: null,
    });
    await this.sessions.revokeAllForUser(user.id, "password_reset");
    this.emitSessionsRevoked(user.id);
    await this.resets!.invalidateAllForUser(user.id, iso);
    await this.limiter?.reset(`${LIMITS.loginAccount.name}:${user.email}`);
    this.emit("auth.password_reset", user.id, user.id);
    this.notifyPasswordChanged(user, opts.locale ?? "en");
  }

  // ── TOTP enrolment ──────────────────────────────────────────────────────────

  /**
   * Begin TOTP enrolment. Generates a fresh secret, stores it ENCRYPTED as the
   * *pending* secret (not yet enabled — verify-before-enable), and returns the
   * otpauth URL for the client to render as a QR code. Re-running replaces any
   * prior pending secret.
   */
  async totpSetup(userId: string): Promise<{ secret: string; otpauthUrl: string }> {
    const user = await this.users.findById(userId);
    if (!user || user.status !== "active") throw new AppError("UNAUTHENTICATED", "Not authenticated");
    if (user.totpEnabled) throw new AppError("FORBIDDEN", "Two-factor is already enabled");

    const { secret, otpauthUrl } = createTotpSecret(user.email);
    await this.users.update(user.id, { totpPendingSecret: this.encryptSecret(secret) });
    return { secret, otpauthUrl };
  }

  /**
   * Confirm enrolment: verify a live code against the PENDING secret, then
   * promote it to the live secret, set `totpEnabled`, and mint + return N
   * one-time backup codes (plaintext ONCE; stored hashed). Backup codes are
   * mandatory recovery — returned here and never again.
   */
  async totpEnable(userId: string, code: string): Promise<{ backupCodes: string[] }> {
    const user = await this.users.findById(userId);
    if (!user || user.status !== "active") throw new AppError("UNAUTHENTICATED", "Not authenticated");
    if (user.totpEnabled) throw new AppError("FORBIDDEN", "Two-factor is already enabled");

    const pending = this.decryptSecret(user.totpPendingSecret);
    if (!pending) throw new AppError("FORBIDDEN", "No pending two-factor setup — call setup first");
    const step = verifyTotpStep(pending, code);
    if (step === null) throw new AppError("TWO_FACTOR_INVALID", "Invalid verification code");

    const { plaintext, hashes } = await generateBackupCodes();
    await this.users.update(user.id, {
      totpSecret: this.encryptSecret(pending),
      totpPendingSecret: null,
      totpEnabled: true,
      totpBackupCodes: hashes,
      totpFailedCount: 0,
      totpLockedUntil: null,
      // The enrolment code counts as used: it can't be replayed to sign in.
      totpLastTimeStep: step,
    });
    this.emit("auth.two_factor_enabled", user.id, user.id);
    return { backupCodes: plaintext };
  }

  /**
   * Disable TOTP. Requires re-authentication: a valid current TOTP code OR the
   * account password. Clears the secret, backup codes, and enabled flag.
   */
  async totpDisable(userId: string, opts: { code?: string; password?: string }): Promise<void> {
    await this.limit([{ rule: LIMITS.reauthUser, key: userId }]);
    const user = await this.users.findById(userId);
    if (!user || user.status !== "active") throw new AppError("UNAUTHENTICATED", "Not authenticated");
    if (!user.totpEnabled) throw new AppError("FORBIDDEN", "Two-factor is not enabled");

    const reauthed = await this.reauthenticate(user, opts);
    if (!reauthed) {
      // A wrong re-auth counts like a failed login (stolen-session guessing).
      await this.recordPasswordFailure(user, this.now(), "totp_disable_bad_reauth");
      throw invalidCredentials();
    }

    await this.users.update(user.id, {
      totpSecret: null,
      totpPendingSecret: null,
      totpEnabled: false,
      totpBackupCodes: null,
      totpFailedCount: 0,
      totpLockedUntil: null,
      totpLastTimeStep: null,
    });
    this.emit("auth.two_factor_disabled", user.id, user.id);
  }

  /** Re-auth for a sensitive action: a valid live TOTP code OR the password. */
  private async reauthenticate(user: User, opts: { code?: string; password?: string }): Promise<boolean> {
    if (opts.code) {
      const secret = this.decryptSecret(user.totpSecret);
      if (secret && verifyTotpStep(secret, opts.code, user.totpLastTimeStep ?? null) !== null) return true;
      if (await consumeBackupCode(user.totpBackupCodes, opts.code)) {
        // A backup code proves possession; it's about to be wiped on disable anyway.
        return true;
      }
    }
    if (opts.password) {
      if (await verifyPassword(user.passwordHash, opts.password)) return true;
    }
    return false;
  }

  private emit(name: string, actorId: string | null, entityId: string): void {
    void this.emitter.emit({ name, actorId, entityType: "session", entityId });
  }
  private emitLoginFailed(userId: string, _reason: string): void {
    void this.emitter.emit({ name: "auth.login_failed", actorId: userId, entityType: "user", entityId: userId });
  }

  /** Revoke all of a user's sessions (password change etc.). */
  async revokeAll(userId: string, reason: RevokedReason, exceptSessionId?: string): Promise<void> {
    await this.sessions.revokeAllForUser(userId, reason, exceptSessionId);
    this.emitSessionsRevoked(userId, exceptSessionId);
  }

  /** Tells observers (realtime) to drop the user's sockets, except the kept session's. */
  private emitSessionsRevoked(userId: string, exceptSessionId?: string): void {
    void this.emitter.emit({
      name: "auth.sessions_revoked",
      actorId: userId,
      entityType: "user",
      entityId: userId,
      payload: { userId, ...(exceptSessionId ? { exceptSessionId } : {}) },
    });
  }
}

const invalidCredentials = (): AppError => {
  return new AppError("INVALID_CREDENTIALS", "Invalid credentials");
};

const resetTokenInvalid = (): AppError => {
  return new AppError("RESET_TOKEN_INVALID", "This reset link is invalid or has expired");
};

/** `ann@example.com` → `a**@example.com` (enough for the owner to recognise it). */
export const maskEmail = (email: string): string => {
  const [local = "", domain = ""] = email.split("@");
  const shown = local.slice(0, Math.min(2, Math.max(1, local.length - 2)));
  return `${shown}${"*".repeat(Math.max(2, local.length - shown.length))}@${domain}`;
};
