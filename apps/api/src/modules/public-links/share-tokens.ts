import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Collection, Db } from "mongodb";

/**
 * Share-token store. The RAW token is high-entropy
 * (256-bit CSPRNG, base64url) and returned to the caller ONCE (it goes in the
 * share URL); only its **SHA-256 hash** is persisted — no raw token is ever
 * stored or logged. Resolution hashes the incoming token, does an INDEXED lookup
 * by `tokenHash`, then a constant-time compare, and treats any miss identically
 * (the caller maps to a uniform 404 → no enumeration/timing oracle).
 *
 * Expiry: a freshly minted token expires after SHARE_LINK_TTL_DAYS (default 90,
 * overridable via the env var of the same name or the constructor). Legacy rows
 * with NO `expiresAt` (already emailed to clients) never expire. Revoking
 * deletes the row, so a revoked link is indistinguishable from an unknown one.
 *
 * One active token per document: re-sharing ROTATES (supersedes the prior row),
 * so the old link stops resolving. This is why a hashed store cannot "return the
 * existing raw token" — the raw is unrecoverable by design.
 */

export const SHARE_TOKENS_COLLECTION = "shareTokens";

/** Default lifetime of a newly minted share link, in days. */
export const DEFAULT_SHARE_LINK_TTL_DAYS = 90;

const ttlDaysFromEnv = (): number => {
  const n = Number(process.env.SHARE_LINK_TTL_DAYS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_SHARE_LINK_TTL_DAYS;
};

export type ShareDocumentType = "quote" | "invoice";

export interface ShareToken {
 /** SHA-256 hex of the raw token — the only representation at rest. Unique-indexed. */
  tokenHash: string;
  documentType: ShareDocumentType;
  documentId: string;
  createdBy: string;
  createdAt: string; // UTC ISO
 /** Expiry/revocation. A missing/null `expiresAt` (legacy link) never expires. */
  expiresAt?: string | null;
  revokedAt?: string | null;
  lastAccessedAt?: string | null;
}

export const hashToken = (raw: string): string => {
  return createHash("sha256").update(raw, "utf8").digest("hex");
};

const timingSafeHexEqual = (a: string, b: string): boolean => {
  const ab = Buffer.from(a, "hex");
  const bb = Buffer.from(b, "hex");
  if (ab.length !== bb.length || ab.length === 0) return false;
  return timingSafeEqual(ab, bb);
};

export class ShareTokenStore {
  private readonly col: Collection<ShareToken>;
  private readonly ttlDays: number;
  constructor(db: Db, opts: { ttlDays?: number } = {}) {
    this.col = db.collection<ShareToken>(SHARE_TOKENS_COLLECTION);
    this.ttlDays = opts.ttlDays ?? ttlDaysFromEnv();
  }

 /** Idempotently ensure the indexes (unique tokenHash; lookup by document). */
  async ensureIndexes(): Promise<void> {
    await this.col.createIndex({ tokenHash: 1 }, { unique: true });
    await this.col.createIndex({ documentType: 1, documentId: 1 });
  }

 /**
 * Mint a fresh share token for a document, ROTATING any prior token (one active
 * per document — the old link dies). Returns the RAW token (caller puts it in
 * the URL); only the hash is stored. 256-bit entropy.
 */
  async mint(documentType: ShareDocumentType, documentId: string, createdBy: string): Promise<string> {
    return (await this.mintWithExpiry(documentType, documentId, createdBy)).token;
  }

  /** Like {@link mint}, but also returns the link's expiry (UTC ISO). */
  async mintWithExpiry(
    documentType: ShareDocumentType,
    documentId: string,
    createdBy: string,
  ): Promise<{ token: string; expiresAt: string }> {
    const raw = randomBytes(32).toString("base64url"); // 256-bit
    const tokenHash = hashToken(raw);
    const nowDate = new Date();
    const now = nowDate.toISOString();
    const expiresAt = new Date(nowDate.getTime() + this.ttlDays * 86_400_000).toISOString();
 // Supersede any existing token(s) for this document (rotation).
    await this.col.deleteMany({ documentType, documentId } as never);
    await this.col.insertOne({
      tokenHash,
      documentType,
      documentId,
      createdBy,
      createdAt: now,
      expiresAt,
      revokedAt: null,
      lastAccessedAt: null,
    });
    return { token: raw, expiresAt };
  }

 /** Revoke all tokens for a document (delete the rows → links stop resolving). */
  async revokeForDocument(documentType: ShareDocumentType, documentId: string): Promise<void> {
    await this.col.deleteMany({ documentType, documentId } as never);
  }

 /**
 * Resolve a RAW token → its document ref, or null (miss/revoked/expired all →
 * null; the caller returns a uniform 404). Indexed hash lookup + constant-time
 * compare. Rows without `expiresAt` (legacy) stay valid.
 */
  async resolve(raw: string): Promise<{ documentType: ShareDocumentType; documentId: string } | null> {
    if (!raw) return null;
    const tokenHash = hashToken(raw);
    const row = await this.col.findOne({ tokenHash } as never, { projection: { _id: 0 } });
    if (!row) return null;
 // Defense-in-depth constant-time compare (the indexed lookup already matched
 // the full hash, but the timing-safe compare is mandated explicitly).
    if (!timingSafeHexEqual(row.tokenHash, tokenHash)) return null;
    if (row.revokedAt) return null;
    if (row.expiresAt && row.expiresAt <= new Date().toISOString()) return null;
    return { documentType: row.documentType, documentId: row.documentId };
  }
}
