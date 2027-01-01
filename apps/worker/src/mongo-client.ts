import { MongoClient } from "mongodb";

/**
 * Lazy, self-healing MongoClient getter for the worker handlers.
 *
 * Why this exists: with the mongodb 6.x driver, a client whose FIRST connect
 * fails (e.g. Mongo not ready yet after a host reboot) closes its topology but
 * keeps it, so every later operation throws `MongoTopologyClosedError` forever
 * and the client never reconnects. Caching such a client poisons the process
 * until restart. Here the client is connected explicitly, and a failed connect
 * is discarded so the NEXT call starts over with a fresh client. Once connected,
 * the driver's own monitoring handles later outages and reconnects.
 */
export const lazyMongo = (
  uri: () => string,
  serverSelectionTimeoutMS = 2000,
): { get: () => Promise<MongoClient>; close: () => Promise<void> } => {
  let ready: Promise<MongoClient> | null = null;
  let current: MongoClient | null = null;
  return {
    get(): Promise<MongoClient> {
      if (!ready) {
        const client = new MongoClient(uri(), { serverSelectionTimeoutMS });
        current = client;
        ready = client.connect().then(
          () => client,
          async (err: unknown) => {
            ready = null;
            current = null;
            await client.close().catch(() => undefined);
            throw err;
          },
        );
      }
      return ready;
    },
    async close(): Promise<void> {
      const c = current;
      ready = null;
      current = null;
      if (c) await c.close().catch(() => undefined);
    },
  };
};
