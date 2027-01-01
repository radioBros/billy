import { randomUUID } from "node:crypto";
import { Readable, Transform } from "node:stream";
import type { AuthContext, BaseDoc, ListMeta } from "@billy/types";
import { AppError, errors } from "@billy/shared";
import { BaseService, type ServiceDeps } from "@/platform/service.js";
import type { MinioConn } from "@/infrastructure/minio.js";
import type { FileObjectRepository } from "@/modules/files-storage/repository.js";
import {
  ALLOWED_MIME_TYPES,
  DEFAULT_MAX_UPLOAD_BYTES,
  FILE_LIST_WHITELIST,
  type ConfirmUploadInput,
  type RequestUploadInput,
} from "@/modules/files-storage/schema.js";
import type { FileAuthorizer, FileObject, FileScanner } from "@/modules/files-storage/types.js";

/**
 * File-storage business logic (authorize-before-sign; MIME allow-list + size cap).
 * All logic lives here, never in controllers. Every repository
 * call threads the mandatory `authContext`.
 *
 * The signed-URL flow enforces **authorize-before-sign**: the injectable
 * {@link FileAuthorizer} runs — and must pass — BEFORE any presigned URL is minted
 * or any pending doc is written. MIME allow-list + size cap also
 * precede signing. Object keys are server-generated (never from the client filename).
 *
 * The AV {@link FileScanner} is pluggable with no hard dependency: absent ⇒
 * files default to `clean`; present ⇒ its verdict is recorded and an `infected`
 * (or still-`pending`) file is never signable for download.
 */

/**
 * Bucket name for the files object store. `MinioConn` carries no bucket, so it is a
 * module constant here (integration note: keep in sync with the `minio-init`
 * bucket). Private bucket only — all access
 * is via signed URLs.
 */
export const FILES_BUCKET = "billy-files";

/** Default authorizer — allow. Real per-entity authorization is injected by consumers. */
const allowAll: FileAuthorizer = () => {
  /* no-op: default-allow; deny-capable authorizers are injected */
};

export interface FileServiceDeps extends ServiceDeps<FileObject> {
  repo: FileObjectRepository;
  minio: MinioConn;
  /** Injectable authorize-before-sign hook. Default allows. */
  authorizer?: FileAuthorizer;
  /** Pluggable AV scan hook. Absent ⇒ scanStatus defaults to `clean`. */
  scanner?: FileScanner;
  /** Configurable per-file size cap. */
  maxUploadBytes?: number;
  bucket?: string;
}

export interface RequestUploadResult {
  file: FileObject;
  objectKey: string;
}

const MAGIC_HEAD_BYTES = 12;

/** Returns an error message when `head` does not match the declared type's signature, else null. */
const magicMismatch = (contentType: string, head: Buffer): string | null => {
  const startsWith = (sig: number[], offset = 0): boolean =>
    head.length >= offset + sig.length && sig.every((b, i) => head[offset + i] === b);
  let ok: boolean;
  switch (contentType) {
    case "image/png":
      ok = startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      break;
    case "image/jpeg":
      ok = startsWith([0xff, 0xd8, 0xff]);
      break;
    case "image/gif":
      ok = startsWith([0x47, 0x49, 0x46, 0x38]);
      break;
    case "image/webp":
      ok = startsWith([0x52, 0x49, 0x46, 0x46]) && startsWith([0x57, 0x45, 0x42, 0x50], 8);
      break;
    case "application/pdf":
      ok = startsWith([0x25, 0x50, 0x44, 0x46]);
      break;
    default:
      return null;
  }
  return ok ? null : `File content does not match declared type: ${contentType}`;
};

export class FileService extends BaseService<FileObject> {
  protected override readonly repo: FileObjectRepository;
  private readonly minio: MinioConn;
  private readonly authorizer: FileAuthorizer;
  private readonly scanner?: FileScanner;
  private readonly maxUploadBytes: number;
  private readonly bucket: string;

  constructor(deps: FileServiceDeps) {
    super(deps);
    this.repo = deps.repo;
    this.minio = deps.minio;
    this.authorizer = deps.authorizer ?? allowAll;
    this.scanner = deps.scanner;
    this.maxUploadBytes = deps.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
    this.bucket = deps.bucket ?? FILES_BUCKET;
  }

  /**
   * Request an upload. Order is load-bearing:
   *   authorize → MIME allow-list → size cap → server-generate key → pending doc → presign PUT.
   * Nothing is signed until authorization AND validation pass.
   */
  async requestUpload(ctx: AuthContext, input: RequestUploadInput): Promise<RequestUploadResult> {
    // 1) Authorize BEFORE anything is signed or written.
    await this.authorize(ctx, { ownerType: input.ownerType, ownerId: input.ownerId }, "upload");

    // 2) MIME allow-list — reject disallowed type before signing.
    this.assertAllowedMime(input.contentType);

    // 3) Size cap — reject oversize before signing.
    this.assertWithinSize(input.sizeBytes);

    // 4) Server-generated object key — never derived from the client filename
    //    (path-traversal control). Namespaced by accountId so stored objects are
    //    physically partitioned per tenant (defense in depth on top of the
    //    account-scoped FileObject metadata).
    const objectKey = `${ctx.accountId}/${input.ownerType}/${input.ownerId}/${randomUUID()}`;

    // 5) Record a PENDING FileObject (not downloadable until confirmed + scanned clean).
    const file = await this.repo.insert(ctx, {
      ownerType: input.ownerType,
      ownerId: input.ownerId,
      filename: input.filename,
      contentType: input.contentType,
      sizeBytes: input.sizeBytes,
      objectKey,
      scanStatus: "pending",
      uploadedBy: ctx.userId,
    } as Omit<FileObject, keyof BaseDoc>);

    // 6) No presigned URL: the browser uploads the bytes SAME-ORIGIN via
    //    PUT /files/:id/content (streamUpload). A presigned PUT would be signed for
    //    MinIO's internal Docker host, unreachable from a real browser in prod.
    await this.emit({
      name: "file.upload_requested",
      actorId: ctx.userId,
      entityType: "file",
      entityId: file.id,
      payload: { ownerType: file.ownerType, ownerId: file.ownerId },
    });
    return { file, objectKey };
  }

  /**
   * Confirm an upload: record the stored object's real
   * size/type and run the AV scan hook. Absent scanner ⇒ `clean`.
   */
  async confirmUpload(ctx: AuthContext, id: string, input: ConfirmUploadInput): Promise<FileObject> {
    const existing = await this.repo.findById(ctx, id);
    if (!existing) throw errors.notFound();
    await this.authorize(ctx, { ownerType: existing.ownerType, ownerId: existing.ownerId }, "upload");

    // Re-validate against the confirmed values (defense in depth — client PUT is untrusted).
    const contentType = input.contentType ?? existing.contentType;
    this.assertAllowedMime(contentType);
    this.assertWithinSize(input.sizeBytes);

    // AV scan hook: present ⇒ record verdict; absent ⇒ default `clean` (self-host tradeoff).
    const scanStatus = this.scanner ? await this.scanner.scan(existing.objectKey) : "clean";

    const updated = await this.repo.updateVersioned(ctx, id, existing.version, {
      sizeBytes: input.sizeBytes,
      contentType,
      scanStatus,
    } as Partial<FileObject>);

    await this.emit({
      name: "file.confirmed",
      actorId: ctx.userId,
      entityType: "file",
      entityId: updated.id,
      payload: { scanStatus },
    });
    return updated;
  }

  /**
   * Stream an upload's bytes THROUGH the API into MinIO (same-origin), then record
   * size/type + run the AV scan hook — collapsing the browser PUT + confirm into one
   * call. This is the counterpart to {@link streamDownload}: a presigned PUT is signed
   * for MinIO's internal Docker host (`minio:9000`), which is unreachable from a real
   * browser in a self-host deployment, so the browser must never PUT to MinIO directly.
   * The pending FileObject must already exist (via {@link requestUpload}); this
   * authorizes against it, writes the object server-side, and marks it confirmed.
   */
  async streamUpload(
    ctx: AuthContext,
    id: string,
    body: Readable,
    meta: { contentType?: string; sizeBytes?: number },
  ): Promise<FileObject> {
    const existing = await this.repo.findById(ctx, id);
    if (!existing) throw errors.notFound();
    await this.authorize(ctx, { ownerType: existing.ownerType, ownerId: existing.ownerId }, "upload");

    // Re-validate against the stored/declared type (client stream is untrusted).
    const contentType = meta.contentType ?? existing.contentType;
    this.assertAllowedMime(contentType);
    // Fail fast if the DECLARED size already exceeds the cap (cheap pre-check). The
    // real enforcement is on the byte stream below — the header is untrusted and may
    // be absent (chunked upload), so it can never be the only guard.
    if (meta.sizeBytes !== undefined) this.assertWithinSize(meta.sizeBytes);

    // 1) Write the bytes server-side, enforcing the size cap on the ACTUAL stream (not
    //    the Content-Length header, which is client-controlled and optional). A
    //    counting Transform destroys the pipe with FILE_TOO_LARGE the moment the cap
    //    is exceeded, so an unbounded/chunked upload can't OOM the shared API. Aborting
    //    mid-stream fails safe: the FileObject stays `pending` (never marked clean),
    //    so there's no dangling reference and the logo just falls back to text.
    const maxBytes = this.maxUploadBytes;
    let seen = 0;
    // Magic-byte sniff on the first bytes only (no whole-file buffering): the declared
    // type is client-controlled, so png/jpeg/gif/webp/pdf must actually start like one.
    let head: Buffer = Buffer.alloc(0);
    let sniffed = false;
    const sniff = (): string | null => {
      sniffed = true;
      return magicMismatch(contentType, head);
    };
    const capped = body.pipe(
      new Transform({
        transform(chunk: Buffer, _enc, cb) {
          seen += chunk.length;
          if (seen > maxBytes) {
            cb(new AppError("FILE_TOO_LARGE", `File exceeds max size of ${maxBytes} bytes`));
            return;
          }
          if (!sniffed) {
            head = Buffer.concat([head, chunk.subarray(0, MAGIC_HEAD_BYTES)]).subarray(0, MAGIC_HEAD_BYTES);
            if (head.length >= MAGIC_HEAD_BYTES) {
              const bad = sniff();
              if (bad) {
                cb(new AppError("UNSUPPORTED_FILE_TYPE", bad));
                return;
              }
            }
          }
          cb(null, chunk);
        },
        flush(cb) {
          // Short file that never reached the sniff length.
          const bad = sniffed ? null : sniff();
          cb(bad ? new AppError("UNSUPPORTED_FILE_TYPE", bad) : null);
        },
      }),
    );
    try {
      // Unknown-size upload: pass `undefined` for size (the driver's typed signature is
      // putObject(bucket, key, stream, size?, metaData?) — size must occupy the 4th
      // slot as `number | undefined`). MinIO reads the stream to end; the byte-counting
      // Transform is what actually bounds it.
      await this.minio.client.putObject(this.bucket, existing.objectKey, capped, undefined, {
        "Content-Type": contentType,
      });
    } catch (err) {
      if (err instanceof AppError && (err.code === "FILE_TOO_LARGE" || err.code === "UNSUPPORTED_FILE_TYPE")) throw err;
      this.logger.error({ err, objectKey: existing.objectKey }, "minio.putObject (stream) failed");
      throw new AppError("STORAGE_UNAVAILABLE", "Object storage unavailable");
    }

    // 2) Confirm: record real size (the bytes actually counted) + run the scan hook
    //    (absent scanner ⇒ clean).
    const scanStatus = this.scanner ? await this.scanner.scan(existing.objectKey) : "clean";
    const updated = await this.repo.updateVersioned(ctx, id, existing.version, {
      sizeBytes: seen,
      contentType,
      scanStatus,
    } as Partial<FileObject>);

    await this.emit({
      name: "file.confirmed",
      actorId: ctx.userId,
      entityType: "file",
      entityId: updated.id,
      payload: { scanStatus },
    });
    return updated;
  }

  /**
   * Stream a file's bytes through the API (authorize + scan-gate). Used by the
   * same-origin `/content` route so the
   * browser never needs to reach MinIO directly — a presigned URL is signed for
   * the object store's host (`minio:9000` inside Docker), which is unreachable
   * from the user's browser in a self-host deployment. Returns a readable stream
   * plus the metadata the route needs for Content-Type / Content-Disposition.
   */
  async streamDownload(
    ctx: AuthContext,
    id: string,
  ): Promise<{ file: FileObject; stream: NodeJS.ReadableStream }> {
    const file = await this.repo.findById(ctx, id);
    if (!file) throw errors.notFound();

    // 1) Authorize BEFORE reading the object.
    await this.authorize(ctx, { ownerType: file.ownerType, ownerId: file.ownerId }, "download");

    // 2) Never serve a non-clean file (pending/infected blocked).
    if (file.scanStatus !== "clean") {
      throw new AppError("FORBIDDEN", `File not available (scan status: ${file.scanStatus})`);
    }

    // 3) Stream the object (never buffer the whole thing into memory).
    try {
      const stream = await this.minio.client.getObject(this.bucket, file.objectKey);
      return { file, stream };
    } catch (err) {
      this.logger.error({ err, objectKey: file.objectKey }, "minio.getObject failed");
      throw new AppError("STORAGE_UNAVAILABLE", "Object storage unavailable");
    }
  }

  async list(
    ctx: AuthContext,
    rawQuery: Record<string, string | string[] | undefined>,
  ): Promise<{ items: FileObject[]; meta: ListMeta }> {
    const { items, parsed, total } = await this.repo.list(ctx, rawQuery, FILE_LIST_WHITELIST);
    const meta: ListMeta = {
      page: parsed.page,
      limit: parsed.limit,
      total,
      pageCount: Math.max(1, Math.ceil(total / parsed.limit)),
      sort: parsed.sortSpec,
      ...(parsed.q ? { q: parsed.q } : {}),
    };
    return { items, meta };
  }

  /**
   * Delete a file: authorize, remove the MinIO object,
   * then soft-delete the metadata doc. Object removal precedes the doc soft-delete so
   * a MinIO failure leaves the referencing metadata intact (no dangling reference).
   */
  async delete(ctx: AuthContext, id: string): Promise<void> {
    const file = await this.repo.findById(ctx, id);
    if (!file) throw errors.notFound();
    await this.authorize(ctx, { ownerType: file.ownerType, ownerId: file.ownerId }, "delete");

    await this.removeObject(file.objectKey);
    await this.repo.softDelete(ctx, id);

    await this.emit({
      name: "file.deleted",
      actorId: ctx.userId,
      entityType: "file",
      entityId: id,
    });
  }

  // ── Guards ──────────────────────────────────────────────────────────────────

  private async authorize(
    ctx: AuthContext,
    owner: { ownerType: string; ownerId: string },
    action: "upload" | "download" | "delete",
  ): Promise<void> {
    await this.authorizer(ctx, owner, action);
  }

  private assertAllowedMime(contentType: string): void {
    if (!ALLOWED_MIME_TYPES.includes(contentType)) {
      throw new AppError("UNSUPPORTED_FILE_TYPE", `Unsupported file type: ${contentType}`);
    }
  }

  private assertWithinSize(sizeBytes: number): void {
    if (sizeBytes > this.maxUploadBytes) {
      throw new AppError("FILE_TOO_LARGE", `File exceeds max size of ${this.maxUploadBytes} bytes`);
    }
  }

  // ── MinIO adapters (map transport failures to STORAGE_UNAVAILABLE) ────────────

  private async removeObject(objectKey: string): Promise<void> {
    try {
      await this.minio.client.removeObject(this.bucket, objectKey);
    } catch (err) {
      this.logger.error({ err, objectKey }, "minio.removeObject failed");
      throw new AppError("STORAGE_UNAVAILABLE", "Object storage unavailable");
    }
  }
}
