import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const ctorArgs: Record<string, unknown>[] = [];
vi.mock("minio", () => ({
  Client: class {
    constructor(opts: Record<string, unknown>) {
      ctorArgs.push(opts);
    }
  },
}));

const saved = { ...process.env };
beforeEach(() => {
  ctorArgs.length = 0;
  vi.resetModules();
});
afterEach(() => {
  process.env = { ...saved };
});

describe("objectStorage — the worker's Garage client", () => {
  it("signs for the configured region, path-style, and is built once", async () => {
    process.env.MINIO_ENDPOINT = "garage";
    process.env.MINIO_PORT = "3900";
    process.env.MINIO_REGION = "garage";
    process.env.MINIO_ACCESS_KEY = "GKabcdefabcdefabcdefabcdef";
    process.env.MINIO_SECRET_KEY = "f".repeat(64);
    const { objectStorage } = await import("@/object-storage.js");
    expect(objectStorage()).toBe(objectStorage());
    expect(ctorArgs).toHaveLength(1);
    expect(ctorArgs[0]).toMatchObject({ endPoint: "garage", port: 3900, region: "garage", pathStyle: true, accessKey: "GKabcdefabcdefabcdefabcdef" });
  });

  it("has no credential fallback in production", async () => {
    process.env.APP_ENV = "production";
    delete process.env.MINIO_ACCESS_KEY;
    delete process.env.MINIO_SECRET_KEY;
    const { objectStorage } = await import("@/object-storage.js");
    objectStorage();
    expect(ctorArgs[0]).toMatchObject({ accessKey: "", secretKey: "" });
  });
});
