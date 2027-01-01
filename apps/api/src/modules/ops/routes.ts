import Router from "@koa/router";
import { AppError, errors, type Logger } from "@billy/shared";
import type { AppState } from "@/app.js";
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

  // Host-wide data: the log files and the BullMQ failed-job list cover EVERY
  // account, so only the global sysadmin may read them. (Previously any account
  // admin with canManageSettings could read other tenants' logs.)
  const requireAdmin = (ctx: { state: AppState }) => {
    const auth = ctx.state.authContext;
    if (!auth) throw errors.unauthenticated();
    if (!auth.isSysadmin) throw errors.forbidden("System administrator only");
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
    const one = (key: string): string | undefined => {
      const v = q[key];
      if (v == null) return undefined;
      const s = String(Array.isArray(v) ? v[0] : v);
      return s === "" ? undefined : s;
    };
    const serviceRaw = one("service") ?? "all";
    const levelRaw = one("level") ?? "all";
    const service =
      serviceRaw === "api" || serviceRaw === "worker" ? (serviceRaw as LogService) : "all";
    const level =
      levelRaw === "info" || levelRaw === "warn" || levelRaw === "error" || levelRaw === "debug"
        ? (levelRaw as LogLevel)
        : "all";
    const limitRaw = Number(one("limit"));
    respondOk(
      ctx,
      await queryLogEntries(deps.logDir, {
        service,
        level,
        queue: one("queue"),
        q: one("q") ?? "",
        file: one("file"),
        from: one("from"),
        to: one("to"),
        before: one("before"),
        limit: Number.isFinite(limitRaw) ? limitRaw : 200,
      }),
    );
  });

  return r;
};
