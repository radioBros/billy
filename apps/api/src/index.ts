import { loadConfig } from "@billy/config";
import { createLogger } from "@billy/shared";
import { createApp } from "@/app.js";
import { createMongo } from "@/infrastructure/mongo.js";
import { createRedis } from "@/infrastructure/redis.js";
import { createMinio } from "@/infrastructure/minio.js";
import { createLoggingEmitter } from "@/platform/service.js";
import { QueueRegistry } from "@/platform/queue.js";
import { MongoUserStore, type User } from "@/modules/auth/users.js";
import { AccountRepository, ACCOUNTS_COLLECTION } from "@/modules/accounts/repository.js";
import type { Account } from "@/modules/accounts/types.js";
import { MongoSessionStore, type Session } from "@/modules/auth/sessions.js";
import { MongoTotpChallengeStore, type TotpChallenge } from "@/modules/auth/totp.js";
import { AuthService, type AuthMailer, type AuthMailLocale } from "@/modules/auth/auth-service.js";
import { MongoPasswordResetStore, type PasswordResetToken } from "@/modules/auth/password-reset.js";
import { EmailService } from "@/modules/email/index.js";
import { RedisRateLimiter } from "@/platform/rate-limit.js";
import { Redis } from "ioredis";
import { seedFirstAdmin } from "@/modules/auth/first-run.js";
import { migrateTenancy } from "@/platform/migrate-tenancy.js";
import { createRealtime, createSubscribableEmitter } from "@/modules/realtime/index.js";
import { FILES_BUCKET } from "@/modules/files-storage/service.js";
import { startNotificationEngine } from "@/modules/notifications/engine.js";

/**
 * API entry point. Loads + validates config
 * (fail-fast), constructs dependency connections + the auth service, runs the
 * idempotent first-run admin seed, builds the app, and listens. Graceful drain
 * + connection close on SIGTERM/SIGINT.
 */
const config = loadConfig();
const logger = createLogger({
  level: config.LOG_LEVEL,
  pretty: config.isDev,
  service: "api",
  fileEnabled: config.LOG_FILE_ENABLED,
  fileDir: config.LOG_DIR,
  fileMaxSize: config.LOG_MAX_SIZE,
  fileRetentionDays: config.LOG_RETENTION_DAYS,
});

const mongo = createMongo(config.MONGO_URI);
// Connect BEFORE anything captures `mongo.db` (stores/collections below). If Mongo
// never becomes reachable, exit non-zero so Docker's restart policy retries —
// never keep serving with a dead client (see infrastructure/mongo.ts).
try {
  await mongo.connect({
    onRetry: (attempt, err) => logger.warn({ attempt, err }, "mongo: not reachable yet — retrying"),
  });
  logger.info("mongo: connected");
} catch (err) {
  logger.fatal({ err }, "mongo: unreachable after retries — exiting so the container restarts");
  process.exit(1);
}
const redis = createRedis(config.REDIS_URL);
const minio = createMinio({
  endPoint: config.MINIO_ENDPOINT,
  port: config.MINIO_PORT,
  useSSL: config.MINIO_USE_SSL,
  accessKey: config.MINIO_ACCESS_KEY,
  secretKey: config.MINIO_SECRET_KEY,
  region: config.MINIO_REGION,
  // Health pings the bucket the app actually uses.
  bucket: FILES_BUCKET,
});

// Wrap the logging emitter so the realtime layer can subscribe to the same
// domain-event stream every service already emits into (one shared instance).
const emitter = createSubscribableEmitter(createLoggingEmitter(logger));
// Job queue producer (BullMQ). Boot-tolerant/lazy; consumed by modules that
// enqueue (email/pdf/recurring) as those land. The worker app processes them.
const queues = new QueueRegistry(config.REDIS_URL);
const users = new MongoUserStore(mongo.db.collection<User>("users"));
const sessions = new MongoSessionStore(mongo.db.collection<Session>("sessions"));
const challenges = new MongoTotpChallengeStore(mongo.db.collection<TotpChallenge>("totp_challenges"));
const accountsRepo = new AccountRepository(mongo.db.collection<Account>(ACCOUNTS_COLLECTION));
const resets = new MongoPasswordResetStore(mongo.db.collection<PasswordResetToken>("password_resets"));
try {
  await resets.ensureIndexes();
} catch (err) {
  logger.warn({ err }, "password_resets: index setup skipped");
}

// Rate limiter: its own Redis connection that keeps reconnecting (the shared
// `redis` conn above is a lazy readiness probe that never retries) and fails
// fast while Redis is down (limiter fails open — see platform/rate-limit.ts).
const limiterRedis = new Redis(config.REDIS_URL, {
  maxRetriesPerRequest: 1,
  enableOfflineQueue: false,
  connectTimeout: 2000,
  retryStrategy: (times) => Math.min(times * 500, 5000),
});
limiterRedis.on("error", () => {});
const limiter = new RedisRateLimiter(limiterRedis, logger);

// Auth mail (reset link + "password changed" notice) → the email queue; the
// worker sends with the user's account SMTP settings (env SMTP as fallback).
const emailService = new EmailService({ queue: queues, logger });
const RESET_EXPIRY_LABEL: Record<AuthMailLocale, string> = {
  en: "30 minutes",
  es: "30 minutos",
  it: "30 minuti",
  fr: "30 minutes",
  ru: "30 минут",
  pt: "30 minutos",
  de: "30 Minuten",
};
const authMailer: AuthMailer = {
  async sendPasswordReset({ to, link, locale, accountId }) {
    await emailService.send({
      to,
      template: "password-reset",
      data: { resetUrl: link, expiresIn: RESET_EXPIRY_LABEL[locale] },
      accountId,
      locale,
    });
  },
  async sendPasswordChanged({ to, resetLink, locale, accountId }) {
    await emailService.send({ to, template: "password-changed", data: { resetUrl: resetLink }, accountId, locale });
  },
};

const authService = new AuthService({
  users,
  sessions,
  challenges,
  emitter,
  logger,
  encryptionKey: config.DATA_ENCRYPTION_KEY,
  // Sysadmin assume-account flow verifies the target account exists + is active.
  accounts: accountsRepo,
  limiter,
  resets,
  mailer: authMailer,
  appUrl: config.APP_URL,
});

// Notification delivery engine: subscribe to the domain-event stream
// and turn a curated set of money/lifecycle events into in-app notifications for
// the actor + active admins. This is the production caller `createFromEvent` was
// missing — it's what makes the bell (and, once subscribed, web push) actually
// fill from real events.
startNotificationEngine({ db: mongo.db, emitter, users, logger, pushQueue: queues });

// Self-provision the files bucket (idempotent). Replaces the old `minio-init`
// sidecar — a fresh install needs no init container or manual `mc mb`. Guarded so
// a down/slow MinIO doesn't crash boot; readiness reports it and the next boot retries.
try {
  await minio.ensureBucket(FILES_BUCKET);
  logger.info({ bucket: FILES_BUCKET }, "minio: files bucket ensured (private)");
} catch (err) {
  logger.warn({ err }, "minio: bucket ensure skipped (object store unavailable at boot)");
}

// Multi-account backfill (idempotent). Runs BEFORE first-run seed: on an existing
// single-tenant install it stamps accountId on legacy data + guarantees a sysadmin
// exists (that install skips the seed below); on a fresh DB it is a near-no-op and
// the seed creates the sysadmin.
try {
  await migrateTenancy(mongo.db, logger);
} catch (err) {
  logger.warn({ err }, "tenancy migration skipped (datastore unavailable at boot)");
}

// First-run admin seed (idempotent). Guarded so a down Mongo doesn't crash boot;
// readiness will report the datastore and the seed retries next boot.
try {
  await seedFirstAdmin({
    users,
    emitter,
    logger,
    email: config.BOOTSTRAP_ADMIN_EMAIL,
    password: config.BOOTSTRAP_ADMIN_PASSWORD,
  });
} catch (err) {
  logger.warn({ err }, "first-run seed skipped (datastore unavailable at boot)");
}

const app = createApp({
  config,
  logger,
  authService,
  users,
  db: mongo.db,
  emitter,
  minio,
  queue: queues,
  probes: {
    mongodb: () => mongo.ping(),
    redis: () => redis.ping(),
    minio: () => minio.ping(),
  },
});

const server = app.listen(config.PORT, () => {
  logger.info({ port: config.PORT, env: config.APP_ENV }, "api listening");
});

// Realtime WS server: shares this http server/port; authenticates handshakes
// with the same session cookie as HTTP (authService.resolve); pushes domain
// events to the owning user's room only.
const realtime = createRealtime({
  httpServer: server,
  emitter,
  sessionResolver: authService,
  logger,
  config,
});

let shuttingDown = false;
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ sig }, "shutting down");
    // Watchdog: a hung close (keep-alive sockets, BullMQ, Redis) must never leave a
    // half-shut process serving requests with closed datastore clients.
    setTimeout(() => {
      logger.error("shutdown timed out — forcing exit");
      process.exit(1);
    }, 10_000).unref();
    server.closeIdleConnections();
    void realtime.close().finally(() => {
      server.close(() => {
        void Promise.allSettled([mongo.close(), redis.close(), queues.close(), limiterRedis.quit()]).then(() => process.exit(0));
      });
    });
  });
}
