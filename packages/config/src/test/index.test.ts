import { describe, it, expect } from "vitest";
import { loadConfig } from "../index.js";

/**
 * Config loader tests. The headline case is the cold-start regression: an `.env`
 * file (or Compose `env_file:`) supplies STRINGS, so a listed-but-blank optional
 * key arrives as `""` — which must be treated as unset, not as an invalid value.
 * A prior build crashed the API at boot on `BOOTSTRAP_ADMIN_EMAIL=` for exactly
 * this reason.
 */

const BASE: NodeJS.ProcessEnv = {
  APP_ENV: "development",
};

describe("loadConfig — empty optional env values are treated as unset", () => {
  it("blank BOOTSTRAP_ADMIN_* does NOT fail validation (regression)", () => {
    const cfg = loadConfig({ ...BASE, BOOTSTRAP_ADMIN_EMAIL: "", BOOTSTRAP_ADMIN_PASSWORD: "" });
    expect(cfg.BOOTSTRAP_ADMIN_EMAIL).toBeUndefined();
    expect(cfg.BOOTSTRAP_ADMIN_PASSWORD).toBeUndefined();
  });

  it("blank SMTP_* are treated as unset (→ dev jsonTransport)", () => {
    const cfg = loadConfig({ ...BASE, SMTP_HOST: "", SMTP_USERNAME: "  ", SMTP_PASSWORD: "" });
    expect(cfg.SMTP_HOST).toBeUndefined();
    expect(cfg.SMTP_USERNAME).toBeUndefined();
    expect(cfg.SMTP_PASSWORD).toBeUndefined();
  });

  it("a real BOOTSTRAP_ADMIN_EMAIL still validates + passes through", () => {
    const cfg = loadConfig({ ...BASE, BOOTSTRAP_ADMIN_EMAIL: "admin@billy.local", BOOTSTRAP_ADMIN_PASSWORD: "pw" });
    expect(cfg.BOOTSTRAP_ADMIN_EMAIL).toBe("admin@billy.local");
    expect(cfg.BOOTSTRAP_ADMIN_PASSWORD).toBe("pw");
  });

  it("a non-empty but INVALID email still fails fast", () => {
    expect(() => loadConfig({ ...BASE, BOOTSTRAP_ADMIN_EMAIL: "not-an-email" })).toThrow(/cannot boot/u);
  });

  it("blank validated-DEFAULT fields fall back to the default (not a crash)", () => {
    const cfg = loadConfig({ ...BASE, APP_URL: "", API_URL: "  ", SMTP_FROM_EMAIL: "" });
    expect(cfg.APP_URL).toBe("http://localhost:8080");
    expect(cfg.API_URL).toBe("http://localhost:8080/api");
    expect(cfg.SMTP_FROM_EMAIL).toBe("no-reply@billy.local");
  });
});

describe("loadConfig — core behavior", () => {
  it("applies dev defaults out of the box", () => {
    const cfg = loadConfig(BASE);
    expect(cfg.isDev).toBe(true);
    expect(cfg.PORT).toBe(3000);
    expect(cfg.MONGO_URI).toContain("mongodb://");
  });

  it("coerces PORT + booleans from strings", () => {
    const cfg = loadConfig({ ...BASE, PORT: "8081", MINIO_USE_SSL: "true", METRICS_ENABLED: "false" });
    expect(cfg.PORT).toBe(8081);
    expect(cfg.MINIO_USE_SSL).toBe(true);
    expect(cfg.METRICS_ENABLED).toBe(false);
  });
});

describe("loadConfig — production refuses placeholder secrets", () => {
  const STRONG: NodeJS.ProcessEnv = {
    APP_ENV: "production",
    SESSION_SECRET: "a".repeat(20) + "Session9",
    JWT_SECRET: "b".repeat(20) + "Jwt9",
    DATA_ENCRYPTION_KEY: "c".repeat(40),
    MINIO_ACCESS_KEY: "GK0123456789abcdef01234567",
    MINIO_SECRET_KEY: "d".repeat(64),
    REDIS_URL: "redis://:s3cretRedisPassw0rd@redis:6379",
    MONGO_URI: "mongodb://billy:s3cretMongoPassw0rd@mongodb:27017/billy?authSource=billy",
  };

  it("boots with real credentials", () => {
    expect(loadConfig(STRONG).isProd).toBe(true);
  });

  it("names every placeholder or credential-less value", () => {
    expect(() =>
      loadConfig({
        ...STRONG,
        MINIO_ACCESS_KEY: "billy-admin",
        MINIO_SECRET_KEY: "change-me-in-env",
        REDIS_URL: "redis://:change-me-in-env@redis:6379",
        MONGO_URI: "mongodb://mongodb:27017/billy",
        SESSION_SECRET: "dev-session-secret-change-me",
      }),
    ).toThrow(/MINIO_ACCESS_KEY[\s\S]*MINIO_SECRET_KEY[\s\S]*REDIS_URL[\s\S]*MONGO_URI/u);
  });

  it("development keeps its defaults, and a blank key means the dev key", () => {
    expect(() => loadConfig({ APP_ENV: "development" })).not.toThrow();
    expect(loadConfig({ APP_ENV: "development", MINIO_ACCESS_KEY: "", MINIO_SECRET_KEY: "" }).MINIO_ACCESS_KEY).toBe("GK000000000000000000000001");
  });

  it("refuses the built-in dev storage key in production", () => {
    expect(() => loadConfig({ ...STRONG, MINIO_ACCESS_KEY: "GK000000000000000000000001" })).toThrow(/MINIO_ACCESS_KEY/u);
  });
});
