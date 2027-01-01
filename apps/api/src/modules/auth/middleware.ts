import type { Context, Next } from "koa";
import { AppError, errors } from "@billy/shared";
import type { AppState } from "@/app.js";
import { SESSION_COOKIE_NAME } from "@/modules/auth/session.js";
import type { AuthService } from "@/modules/auth/auth-service.js";

type AuthCtx = Context & { state: AppState };

export const sessionMiddleware = (authService: AuthService) => {
  return async (ctx: AuthCtx, next: Next): Promise<void> => {
    const token = ctx.cookies.get(SESSION_COOKIE_NAME);
    const resolved = await authService.resolve(token ?? undefined);
    if (resolved) {
      ctx.state.authContext = resolved.authContext;
      ctx.state.principal = resolved.principal;
      ctx.state.sessionId = resolved.session.id;
    }
    await next();
  };
};

/**
 * Server-side enforcement of `mustChangePassword` (admin-set or first-run
 * passwords): until the user picks their own password, every state-changing
 * API call outside /auth (change-password, logout, 2FA) → 403
 * PASSWORD_CHANGE_REQUIRED. Reads stay open so the app shell around the
 * password screen still loads (whoever knows an admin-set password — the user
 * or that admin — can already read this account). The web redirects to the
 * password screen too, but the API must not rely on the client for this.
 */
export const enforcePasswordChange = async (ctx: AuthCtx, next: Next): Promise<void> => {
  if (ctx.state.principal?.mustChangePassword) {
    const path = ctx.path;
    const allowed =
      !path.startsWith("/api/") ||
      path.startsWith("/api/v1/auth/") ||
      ctx.method === "GET" ||
      ctx.method === "HEAD" ||
      ctx.method === "OPTIONS";
    if (!allowed) {
      throw new AppError("PASSWORD_CHANGE_REQUIRED", "You must change your password before continuing");
    }
  }
  await next();
};

export const requireAuth = (ctx: AuthCtx, next: Next): Promise<void> => {
  if (!ctx.state.authContext) {
    throw errors.unauthenticated();
  }
  return next();
};
