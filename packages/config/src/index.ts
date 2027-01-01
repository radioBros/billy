import { z } from "zod";

/**
 * Canonical configuration registry for the whole stack.
 *
 * Single source of truth for every environment key, validated + coerced at boot
 * (fail-fast). Consumed by api/worker via the single bind-mounted `.env`.
 * Keys map 1:1 to `.env.example`.
 *
 * Secrets are required only in production; dev has safe defaults so the stack
 * boots out of the box.
 */

const bool = z
  .enum(["true", "false", "1", "0"])
  .transform((v) => v === "true" || v === "1");

const isProd = process.env.APP_ENV === "production";
const DEV_S3_KEY_ID = "GK000000000000000000000001";
const DEV_S3_SECRET = `${"0".repeat(63)}1`;
const blankToUndefined = (v: unknown): unknown => (typeof v === "string" && v.trim() === "" ? undefined : v);
const requiredInProd = <T extends z.ZodTypeAny>(schema: T, devDefault: string) =>
  z.preprocess(blankToUndefined, isProd ? schema : schema.default(devDefault as never));

/**
 * An `.env` file (or `env_file:` in Compose) always supplies STRINGS, so an
 * unset-but-listed key like `BOOTSTRAP_ADMIN_EMAIL=` arrives as `""` — which
 * would fail `.email()`/`.min(1)` instead of being treated as absent. Wrap an
 * optional field so an empty/whitespace-only string is normalized to
 * `undefined` (i.e. "not set") BEFORE its validation runs. This makes commented
 * "leave blank to skip" keys behave as documented.
 */
const optionalEnv = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    schema.optional(),
  );

/**
 * Like `optionalEnv` but with a fallback: a blank/whitespace env value uses
 * `def` instead of failing the inner validation. For validated defaults
 * (`APP_URL`/`SMTP_FROM_EMAIL`…) where an operator might leave the key blank in
 * `.env` and expect the documented default, not a boot crash.
 */
const withDefault = <T extends z.ZodTypeAny>(schema: T, def: string) =>
  z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    schema.default(def as never),
  );

const EnvSchema = z.object({
  // App
  APP_ENV: z.enum(["development", "production", "test"]).default("development"),
  APP_URL: withDefault(z.string().url(), "http://localhost:8080"),
  API_URL: withDefault(z.string().url(), "http://localhost:8080/api"),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .default("info"),

  // Persistent rotating file logs (ADDITIVE to stdout — Docker's json-file
  // driver rotates/loses logs, so these give durable, retraceable history).
  // Files go to LOG_DIR inside the container (bind-mounted to ./data/logs on the
  // host — see docker-compose.yml), one dated file per service:
  //   ${LOG_DIR}/api.YYYY-MM-DD.<n>.log, ${LOG_DIR}/worker.YYYY-MM-DD.<n>.log
  // The file sink logs EVERYTHING at LOG_LEVEL, exactly like stdout.
  LOG_FILE_ENABLED: bool.prefault("true"),
  LOG_DIR: z.string().default("./logs"),
  LOG_MAX_SIZE: z.string().default("20m"),
  LOG_RETENTION_DAYS: z.coerce.number().int().positive().default(7),

  // Auth secrets (real strength enforced in prod; dev defaults are obvious placeholders)
  SESSION_SECRET: requiredInProd(z.string().min(16), "dev-session-secret-change-me"),
  JWT_SECRET: requiredInProd(z.string().min(16), "dev-jwt-secret-change-me"),
  // At-rest field-encryption key (encrypts admin-set secrets like the SMTP
  // password. 32-byte key; loss = those fields unrecoverable.)
  DATA_ENCRYPTION_KEY: requiredInProd(z.string().min(32), "dev-data-encryption-key-change-me-please-0"),

  // Mongo
  MONGO_URI: z.string().default("mongodb://localhost:27017/billy"),

  // Redis
  REDIS_URL: z.string().default("redis://localhost:6379"),

  // MinIO / object storage
  // S3-compatible object storage (Garage since 1.0.5; the MINIO_* names are kept
  // because the `minio` SDK is still the S3 client). Garage only accepts requests
  // signed for its own `s3_region` (deploy/garage/garage.toml).
  MINIO_ENDPOINT: z.string().default("localhost"),
  MINIO_PORT: z.coerce.number().int().positive().default(9000),
  MINIO_USE_SSL: bool.prefault("false"),
  MINIO_REGION: z.string().min(1).default("garage"),
  MINIO_BUCKET: z.string().default("billy"),
  // Dev default = the dev stack's built-in Garage key (scripts/storage/garage-init.sh).
  MINIO_ACCESS_KEY: requiredInProd(z.string().min(1), DEV_S3_KEY_ID),
  MINIO_SECRET_KEY: requiredInProd(z.string().min(1), DEV_S3_SECRET),

  // Observability
  METRICS_ENABLED: bool.prefault("true"),

  // SMTP / email (fallbacks; the Customization Panel can override these in the DB.
  // Unset SMTP_HOST → dev jsonTransport, no real send.)
  SMTP_HOST: optionalEnv(z.string()),
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_SECURE: bool.prefault("false"),
  SMTP_USERNAME: optionalEnv(z.string()),
  SMTP_PASSWORD: optionalEnv(z.string()),
  SMTP_FROM_EMAIL: withDefault(z.string().email(), "no-reply@billy.local"),
  SMTP_FROM_NAME: z.string().default("Billy"),

  // Web Push (VAPID). Public key → config.js (safe to expose); private key →
  // worker secret. BOTH blank → web push cleanly DISABLED (like unset SMTP).
  // Generate once with: node -e "console.log(require('web-push').generateVAPIDKeys())".
  VAPID_PUBLIC_KEY: optionalEnv(z.string()),
  VAPID_PRIVATE_KEY: optionalEnv(z.string()),
  // Geoapify geocoding API key (address autocomplete). Server-side only — the web
  // app calls the /api/v1/geo proxy, never Geoapify directly. Empty → feature off.
  GEOAPIFY_API_KEY: optionalEnv(z.string()),
  // ── Italian e-invoicing (PASSO relay). All per-account configuration lives in the
  // Settings → E-invoicing tab; these are only instance-level wiring.
  // Default PASSO API base URL (prefills the per-account setting), e.g. http://passo-api:3000.
  PASSO_API_URL: optionalEnv(z.string().url()),
  // Instance admin key of PASSO. ENV ONLY by design: it can create tenants for ANY account,
  // so it is never stored in the DB nor shown in the UI. Unset → only "manual" mode is offered.
  PASSO_ADMIN_KEY: optionalEnv(z.string().min(24)),
  // Public base URL PASSO's webhooks can reach (https). Unset → poll-only.
  PASSO_WEBHOOK_BASE_URL: optionalEnv(z.string().url()),
  // Seconds between status syncs of in-flight submissions.
  PASSO_POLL_INTERVAL_SEC: z.coerce.number().int().min(30).default(120),
  VAPID_SUBJECT: withDefault(z.string(), "mailto:admin@billy.local"),

  // First-run admin bootstrap (one-time, document rotating after boot).
  // Empty/blank in `.env` → treated as unset (create the admin via the first-run UI).
  BOOTSTRAP_ADMIN_EMAIL: optionalEnv(z.string().email()),
  BOOTSTRAP_ADMIN_PASSWORD: optionalEnv(z.string().min(1)),
});

export type Config = Readonly<z.infer<typeof EnvSchema>> & {
  readonly isProd: boolean;
  readonly isDev: boolean;
};

/** Values shipped in .env.example / compose defaults: never acceptable in production. */
const PLACEHOLDER = /change-me|^dev-|^billy-admin$|^GK0{23}1$|^0{63}1$/iu;

/**
 * Production refuses to boot on a placeholder secret or a credential-less
 * datastore URL, so a forgotten `.env` value can't silently run with a default.
 */
export const placeholderSecrets = (value: z.infer<typeof EnvSchema>): string[] => {
  const out: string[] = [];
  const secrets = {
    SESSION_SECRET: value.SESSION_SECRET,
    JWT_SECRET: value.JWT_SECRET,
    DATA_ENCRYPTION_KEY: value.DATA_ENCRYPTION_KEY,
    MINIO_ACCESS_KEY: value.MINIO_ACCESS_KEY,
    MINIO_SECRET_KEY: value.MINIO_SECRET_KEY,
  };
  for (const [key, v] of Object.entries(secrets)) {
    if (!v || PLACEHOLDER.test(v)) out.push(key);
  }
  const redisPassword = safeUrl(value.REDIS_URL)?.password ?? "";
  if (!redisPassword || PLACEHOLDER.test(decodeURIComponent(redisPassword))) out.push("REDIS_URL");
  const mongo = safeUrl(value.MONGO_URI);
  if (!mongo?.username || !mongo.password || PLACEHOLDER.test(decodeURIComponent(mongo.password))) out.push("MONGO_URI");
  return out;
};

const safeUrl = (raw: string): URL | null => {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
};

/**
 * Parse and validate `env` (defaults to `process.env`). On failure throws a
 * single error listing every offending key — the app must not boot misconfigured.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid configuration — the app cannot boot:\n${issues}`);
  }
  const value = parsed.data;
  if (value.APP_ENV === "production") {
    const weak = placeholderSecrets(value);
    if (weak.length > 0) {
      throw new Error(
        `Invalid configuration — the app cannot boot:\n${weak.map((k) => `  - ${k}: placeholder or missing credential in production`).join("\n")}`,
      );
    }
  }
  return Object.freeze({
    ...value,
    isProd: value.APP_ENV === "production",
    isDev: value.APP_ENV === "development",
  });
}
