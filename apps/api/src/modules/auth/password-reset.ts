import { randomBytes, createHash } from "node:crypto";
import type { Collection } from "mongodb";

/**
 * Self-service password-reset tokens.
 *
 *  - Token = 256-bit CSPRNG, sent ONLY by email (in the URL fragment, so it
 *    never reaches server logs, proxies or a Referer header). Only its SHA-256
 *    is stored: a DB read cannot mint a working link.
 *  - Short-lived ({@link RESET_TTL_MS}) and SINGLE-USE: `consume` is an atomic
 *    conditional update, so two parallel submits cannot both succeed.
 *  - Issuing a new token invalidates the user's earlier ones.
 *  - Each token allows {@link RESET_MAX_ATTEMPTS} wrong second-factor codes,
 *    then it is burned (the account's own 2FA lockout applies as well).
 *  - A Mongo TTL index on `expireAt` garbage-collects old rows.
 */
export const RESET_TTL_MS = 30 * 60 * 1000;
export const RESET_MAX_ATTEMPTS = 5;

export interface PasswordResetToken {
  tokenHash: string;
  userId: string;
  createdAt: string;
  expiresAt: string;
  /** Same instant as `expiresAt`, as a BSON Date for the TTL index. */
  expireAt: Date;
  usedAt: string | null;
  attempts: number;
  ip: string;
  userAgent: string;
}

export const generateResetToken = (): string => randomBytes(32).toString("base64url");
export const hashResetToken = (token: string): string => createHash("sha256").update(token).digest("hex");

export const isResetUsable = (t: PasswordResetToken, nowMs: number): boolean => {
  return !t.usedAt && nowMs < Date.parse(t.expiresAt) && t.attempts < RESET_MAX_ATTEMPTS;
};

export interface PasswordResetStore {
  /** Insert a new token, invalidating the user's previous unused ones. */
  issue(token: PasswordResetToken): Promise<void>;
  find(tokenHash: string): Promise<PasswordResetToken | null>;
  /** Count one wrong second-factor attempt; returns the new count. */
  recordAttempt(tokenHash: string): Promise<number>;
  /**
   * Atomically mark the token used IF it is still usable at `nowIso`. Returns
   * false when it was already used / expired / exhausted (lost the race).
   */
  consume(tokenHash: string, nowIso: string): Promise<boolean>;
  /** Invalidate every outstanding token of a user (after a successful reset or password change). */
  invalidateAllForUser(userId: string, nowIso: string): Promise<void>;
}

export class MongoPasswordResetStore implements PasswordResetStore {
  constructor(private readonly col: Collection<PasswordResetToken>) {}

  async ensureIndexes(): Promise<void> {
    await this.col.createIndex({ tokenHash: 1 }, { unique: true });
    await this.col.createIndex({ userId: 1 });
    await this.col.createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 });
  }
  async issue(token: PasswordResetToken): Promise<void> {
    await this.invalidateAllForUser(token.userId, token.createdAt);
    await this.col.insertOne(token as never);
  }
  async find(tokenHash: string): Promise<PasswordResetToken | null> {
    return (await this.col.findOne({ tokenHash }, { projection: { _id: 0 } })) as PasswordResetToken | null;
  }
  async recordAttempt(tokenHash: string): Promise<number> {
    const res = await this.col.findOneAndUpdate(
      { tokenHash },
      { $inc: { attempts: 1 } },
      { returnDocument: "after", projection: { _id: 0, attempts: 1 } },
    );
    return (res as { attempts?: number } | null)?.attempts ?? RESET_MAX_ATTEMPTS;
  }
  async consume(tokenHash: string, nowIso: string): Promise<boolean> {
    const res = await this.col.updateOne(
      { tokenHash, usedAt: null, expiresAt: { $gt: nowIso }, attempts: { $lt: RESET_MAX_ATTEMPTS } },
      { $set: { usedAt: nowIso } },
    );
    return res.modifiedCount === 1;
  }
  async invalidateAllForUser(userId: string, nowIso: string): Promise<void> {
    await this.col.updateMany({ userId, usedAt: null }, { $set: { usedAt: nowIso } });
  }
}
