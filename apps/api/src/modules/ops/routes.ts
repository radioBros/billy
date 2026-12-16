import Router from "@koa/router";
import { AppError, errors, type Logger } from "@billy/shared";
import type { AppState } from "@/app.js";
import { assertCapability } from "@/platform/service.js";
import { respondOk } from "@/platform/serializer.js";
import { requireAuth } from "@/modules/auth/middleware.js";
import type { QueueRegistry } from "@/platform/queue.js";
import { listLogFiles, queryLogEntries, type LogLevel, type LogService } from "@/modules/ops/logs.js";

/**
 * Ops surface for admins: failed BullMQ jobs + readable app logs.
 * Capability-gated; not a full observability stack.
 */
export const createOpsRouter = (deps: {
  queue?: QueueRegistry;
  logDir?: string;
  logger: Logger;
}): Router<AppState> => {
  const r = new Router<AppState>({ prefix: "/api/v1/ops" });
  r.use(requireAuth);

  const requireAdmin = (ctx: { state: AppState }) => {
    const auth = ctx.state.authContext;
    if (!auth) throw errors.unauthenticated();
    assertCapability(auth, "canManageSettings");
    return auth;
  };

  r.get("/failures", async (ctx) => {
    requireAdmin(ctx);
    if (!deps.queue) throw new AppError("QUEUE_UNAVAILABLE", "Queue unavailable");
    respondOk(ctx, await deps.queue.listFailures({ recentLimit: 5 }));
  });

  r.get("/logs/files", async (ctx) => {
    requireAdmin(ctx);
    if (!deps.logDir) throw new AppError("INTERNAL_ERROR", "Log directory not configured");
    respondOk(ctx, { files: await listLogFiles(deps.logDir) });
  });

  r.get("/logs", async (ctx) => {
    requireAdmin(ctx);
    if (!deps.logDir) throw new AppError("INTERNAL_ERROR", "Log directory not configured");
    const q = ctx.query;
    const serviceRaw = String(Array.isArray(q.service) ? q.service[0] : q.service ?? "all");
    const levelRaw = String(Array.isArray(q.level) ? q.level[0] : q.level ?? "all");
    const search = String(Array.isArray(q.q) ? q.q[0] : q.q ?? "");
    const file = q.file != null ? String(Array.isArray(q.file) ? q.file[0] : q.file) : undefined;
    const before = q.before != null ? String(Array.isArray(q.before) ? q.before[0] : q.before) : undefined;
    const limitRaw = Number(Array.isArray(q.limit) ? q.limit[0] : q.limit);
    const service =
      serviceRaw === "api" || serviceRaw === "worker" ? (serviceRaw as LogService) : "all";
    const level =
      levelRaw === "info" || levelRaw === "warn" || levelRaw === "error" || levelRaw === "debug"
        ? (levelRaw as LogLevel)
        : "all";
    respondOk(
      ctx,
      await queryLogEntries(deps.logDir, {
        service,
        level,
        q: search,
        file: file || undefined,
        before: before || undefined,
        limit: Number.isFinite(limitRaw) ? limitRaw : 200,
      }),
    );
  });

  return r;
};
