import Router from "@koa/router";
import { errors, type Logger } from "@billy/shared";
import type { AppState } from "@/app.js";
import { assertCapability } from "@/platform/service.js";
import { respondOk } from "@/platform/serializer.js";
import { requireAuth } from "@/modules/auth/middleware.js";
import type { QueueRegistry } from "@/platform/queue.js";

/**
 * Lightweight ops surface for admins — failed BullMQ jobs only.
 * Deliberately not a monitoring UI; just enough to drive a top-of-content alert.
 */
export const createOpsRouter = (deps: {
  queue: QueueRegistry;
  logger: Logger;
}): Router<AppState> => {
  const r = new Router<AppState>({ prefix: "/api/v1/ops" });
  r.use(requireAuth);

  r.get("/failures", async (ctx) => {
    const auth = ctx.state.authContext;
    if (!auth) throw errors.unauthenticated();
    assertCapability(auth, "canManageSettings");
    respondOk(ctx, await deps.queue.listFailures({ recentLimit: 5 }));
  });

  return r;
};
