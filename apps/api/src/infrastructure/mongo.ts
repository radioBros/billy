import { MongoClient, type Db } from "mongodb";

/**
 * MongoDB connection. The API connects EXPLICITLY at boot via `connect()` (with
 * retries) before serving traffic — do not rely on the driver's lazy auto-connect.
 *
 * Why: with mongodb 6.x a client whose FIRST connect fails (e.g. the API boots
 * before Mongo after a host reboot — Docker's restart policy ignores
 * `depends_on`) closes its topology but keeps it, so every later operation throws
 * `MongoTopologyClosedError` and the client never recovers. `/health/live` stays
 * green, so Docker never restarts the container: login and every DB route 500
 * until someone restarts by hand. That happened in prod (2026-12-30 → 2027-01-01).
 *
 * Here a failed attempt discards the client and retries with a fresh one; if
 * Mongo never comes up, `connect()` rejects and the caller exits non-zero so the
 * restart policy tries again. Once connected, the driver's own monitoring
 * handles later outages and reconnects.
 */
export interface MongoConn {
  readonly client: MongoClient;
  readonly db: Db;
  connect(opts?: { attempts?: number; delayMs?: number; onRetry?: (attempt: number, err: unknown) => void }): Promise<void>;
  ping(): Promise<void>;
  close(): Promise<void>;
}

export const createMongo = (
  uri: string,
  factory: (uri: string) => MongoClient = (u) => new MongoClient(u, { serverSelectionTimeoutMS: 2000 }),
): MongoConn => {
  let client = factory(uri);
  let db = client.db();
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  return {
    get client() {
      return client;
    },
    get db() {
      return db;
    },
    async connect({ attempts = 30, delayMs = 2000, onRetry } = {}) {
      for (let attempt = 1; ; attempt++) {
        try {
          await client.connect();
          await client.db().command({ ping: 1 });
          return;
        } catch (err) {
          // Discard the (now poisoned) client and start the next attempt fresh.
          await client.close().catch(() => undefined);
          if (attempt >= attempts) throw err;
          onRetry?.(attempt, err);
          await sleep(delayMs);
          client = factory(uri);
          db = client.db();
        }
      }
    },
    async ping() {
      await client.db().command({ ping: 1 });
    },
    async close() {
      await client.close();
    },
  };
};
