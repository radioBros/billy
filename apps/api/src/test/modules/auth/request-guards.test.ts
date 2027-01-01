import { describe, it, expect, vi } from "vitest";
import type Koa from "koa";
import { AppError } from "@billy/shared";
import { csrfOriginCheck } from "@/app.js";
import { enforcePasswordChange } from "@/modules/auth/middleware.js";

const ctxOf = (method: string, path: string, headers: Record<string, string> = {}, state: Record<string, unknown> = {}) =>
  ({
    method,
    path,
    state,
    get: (h: string) => headers[h.toLowerCase()] ?? "",
  }) as unknown as Koa.Context;

const run = async (mw: (ctx: Koa.Context, next: Koa.Next) => Promise<void>, ctx: Koa.Context) => {
  const next = vi.fn(async () => {});
  const err = await mw(ctx, next).then(
    () => null,
    (e: unknown) => e,
  );
  return { next, err: err as AppError | null };
};

describe("csrfOriginCheck (prod)", () => {
  const mw = csrfOriginCheck("https://billy.example.com", true);
  it("allows our own origin", async () => {
    expect((await run(mw, ctxOf("POST", "/api/v1/x", { origin: "https://billy.example.com" }))).err).toBeNull();
  });
  it("blocks a sibling subdomain (same-site) and a foreign origin", async () => {
    expect((await run(mw, ctxOf("POST", "/api/v1/x", { origin: "https://mail.example.com" }))).err?.code).toBe("FORBIDDEN");
    expect((await run(mw, ctxOf("DELETE", "/api/v1/x", { origin: "https://evil.test" }))).err?.code).toBe("FORBIDDEN");
  });
  it("blocks cross/same-site fetch metadata when Origin is missing; allows plain server-to-server calls", async () => {
    expect((await run(mw, ctxOf("POST", "/api/v1/x", { "sec-fetch-site": "same-site" }))).err?.code).toBe("FORBIDDEN");
    expect((await run(mw, ctxOf("POST", "/api/v1/x"))).err).toBeNull();
  });
  it("never blocks safe methods or non-API paths", async () => {
    expect((await run(mw, ctxOf("GET", "/api/v1/x", { origin: "https://evil.test" }))).err).toBeNull();
    expect((await run(mw, ctxOf("POST", "/public/einvoice/passo/a", { origin: "https://evil.test" }))).err).toBeNull();
  });
  it("in development accepts any localhost origin (Vite dev server)", async () => {
    const dev = csrfOriginCheck("http://localhost:3480", false);
    expect((await run(dev, ctxOf("POST", "/api/v1/x", { origin: "http://localhost:3489" }))).err).toBeNull();
  });
});

describe("enforcePasswordChange", () => {
  const must = { principal: { mustChangePassword: true } };
  it("blocks writes outside /auth until the password is changed", async () => {
    expect((await run(enforcePasswordChange, ctxOf("POST", "/api/v1/invoices", {}, must))).err?.code).toBe("PASSWORD_CHANGE_REQUIRED");
  });
  it("allows reads and the auth routes", async () => {
    expect((await run(enforcePasswordChange, ctxOf("GET", "/api/v1/invoices", {}, must))).err).toBeNull();
    expect((await run(enforcePasswordChange, ctxOf("POST", "/api/v1/auth/change-password", {}, must))).err).toBeNull();
  });
  it("does nothing for normal users", async () => {
    expect((await run(enforcePasswordChange, ctxOf("POST", "/api/v1/invoices", {}, { principal: { mustChangePassword: false } }))).err).toBeNull();
  });
});
