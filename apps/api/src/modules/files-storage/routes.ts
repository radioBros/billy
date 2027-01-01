import Router from "@koa/router";
import type { Db } from "mongodb";
import type { Logger } from "@billy/shared";
import type { AppState } from "@/app.js";
import type { MinioConn } from "@/infrastructure/minio.js";
import type { DomainEventEmitter } from "@/platform/service.js";
import { validate } from "@/platform/validate.js";
import { respondCreated, respondList, respondOk } from "@/platform/serializer.js";
import { requireAuth } from "@/modules/auth/middleware.js";
import { FileObjectRepository, FILES_COLLECTION } from "@/modules/files-storage/repository.js";
import { FileService } from "@/modules/files-storage/service.js";
import { ConfirmUploadSchema, RequestUploadSchema } from "@/modules/files-storage/schema.js";
import type { FileObject } from "@/modules/files-storage/types.js";

const INLINE_SAFE_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "application/pdf",
]);

export const createFilesStorageRouter = (deps: {
  db: Db;
  emitter: DomainEventEmitter;
  logger: Logger;
  minio: MinioConn;
}): Router<AppState> => {
  const repo = new FileObjectRepository(deps.db.collection<FileObject>(FILES_COLLECTION));
  const service = new FileService({
    repo,
    emitter: deps.emitter,
    logger: deps.logger,
    minio: deps.minio,
  });

  const r = new Router<AppState>({ prefix: "/api/v1/files" });

  r.use(requireAuth);

  // POST /api/v1/files/request-upload — authorize → validate → pending doc → presigned PUT.
  r.post("/request-upload", async (ctx) => {
    const input = validate(RequestUploadSchema, ctx.request.body);
    const result = await service.requestUpload(ctx.state.authContext!, input);
    respondCreated(ctx, result);
  });

  // POST /api/v1/files/:id/confirm — record size/type + run AV scan hook.
  r.post("/:id/confirm", async (ctx) => {
    const input = validate(ConfirmUploadSchema, ctx.request.body);
    const file = await service.confirmUpload(ctx.state.authContext!, ctx.params.id!, input);
    respondOk(ctx, file);
  });

  // NOTE: there is deliberately NO `/download-url` presign route. Presigned URLs are
  // signed for MinIO's internal Docker host (`minio:9000`), unreachable from a real
  // browser in a self-host deployment — so ALL browser file transfer goes same-origin
  // through the API: GET `/content` (download) and PUT `/content` (upload) below.

  // PUT /api/v1/files/:id/content — same-origin upload: STREAM the raw request body
  // through the API into MinIO, then confirm. Counterpart to the GET below — the
  // browser never PUTs to MinIO directly (a presigned URL is signed for the internal
  // Docker host, unreachable from a real browser). koa-bodyparser ignores binary
  // content types, so `ctx.req` is the untouched raw byte stream.
  r.put("/:id/content", async (ctx) => {
    const contentType = ctx.get("content-type") || undefined;
    const lenHeader = ctx.get("content-length");
    const sizeBytes = lenHeader && /^\d+$/u.test(lenHeader) ? Number(lenHeader) : undefined;
    const file = await service.streamUpload(ctx.state.authContext!, ctx.params.id!, ctx.req, {
      contentType,
      sizeBytes,
    });
    respondOk(ctx, file);
  });

  // GET /api/v1/files/:id/content — authorize → scan-gate → STREAM the bytes
  // through the API. Same-origin so the browser needs no MinIO reachability (a
  // presigned URL is signed for the object store's internal Docker host and is
  // unreachable from the user's browser). Auth cookie rides along on the GET.
  r.get("/:id/content", async (ctx) => {
    const { file, stream } = await service.streamDownload(ctx.state.authContext!, ctx.params.id!);
    const contentType = file.contentType || "application/octet-stream";
    ctx.set("Content-Type", contentType);
    // Only a safe allow-list renders INLINE (raster images for `<img>` previews/logos,
    // PDFs for the `<iframe>` preview). Everything else — notably SVG, which can carry
    // script — is `attachment`, so opening the URL directly never runs it on the app
    // origin. The CSP sandbox + nosniff + no-store headers apply to every response.
    const safeName = (file.filename || "download").replace(/["\\\r\n]/g, "_");
    const disposition = INLINE_SAFE_TYPES.has(contentType) ? "inline" : "attachment";
    ctx.set("Content-Disposition", `${disposition}; filename="${safeName}"`);
    // `sandbox` stops any active content, but it also stops Chrome's built-in
    // viewer from rendering a PDF — and a PDF cannot run script on the app origin
    // anyway — so PDFs get the same policy minus `sandbox`.
    const csp = "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'";
    ctx.set("Content-Security-Policy", contentType === "application/pdf" ? csp : `${csp}; sandbox`);
    ctx.set("X-Content-Type-Options", "nosniff");
    ctx.set("Cache-Control", "private, no-store");
    if (file.sizeBytes) ctx.set("Content-Length", String(file.sizeBytes));
    ctx.body = stream;
  });

  // GET /api/v1/files — list (server paginate/sort/search).
  r.get("/", async (ctx) => {
    const { items, meta } = await service.list(ctx.state.authContext!, ctx.query);
    respondList(ctx, items, meta);
  });

  // DELETE /api/v1/files/:id — authorize → removeObject → soft-delete metadata.
  r.delete("/:id", async (ctx) => {
    await service.delete(ctx.state.authContext!, ctx.params.id!);
    respondOk(ctx, { ok: true });
  });

  return r;
};
