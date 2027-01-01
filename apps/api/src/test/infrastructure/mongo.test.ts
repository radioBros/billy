import { describe, it, expect, vi } from "vitest";
import type { MongoClient } from "mongodb";
import { createMongo } from "@/infrastructure/mongo.js";

/** Fake client: `connect` fails for the first `failFirst` clients created. */
const fakeFactory = (failFirst: number) => {
  const created: { closed: boolean; id: number }[] = [];
  const factory = (): MongoClient => {
    const state = { closed: false, id: created.length };
    created.push(state);
    const fails = state.id < failFirst;
    return {
      connect: vi.fn(async () => {
        if (fails) throw new Error("ECONNREFUSED");
      }),
      close: vi.fn(async () => {
        state.closed = true;
      }),
      db: () => ({ command: vi.fn(async () => ({ ok: 1 })), tag: state.id }),
    } as unknown as MongoClient;
  };
  return { factory, created };
};

describe("createMongo.connect", () => {
  it("discards a client whose connect failed and retries with a fresh one", async () => {
    const { factory, created } = fakeFactory(2);
    const mongo = createMongo("mongodb://x/billy", factory);
    const retries: number[] = [];
    await mongo.connect({ attempts: 5, delayMs: 0, onRetry: (a) => retries.push(a) });
    expect(retries).toEqual([1, 2]);
    expect(created).toHaveLength(3);
    // The two poisoned clients were closed; the live one is exposed via db/client.
    expect(created.map((c) => c.closed)).toEqual([true, true, false]);
    expect((mongo.db as unknown as { tag: number }).tag).toBe(2);
  });

  it("rejects after the last attempt so the process can exit and be restarted", async () => {
    const { factory } = fakeFactory(99);
    const mongo = createMongo("mongodb://x/billy", factory);
    await expect(mongo.connect({ attempts: 3, delayMs: 0 })).rejects.toThrow("ECONNREFUSED");
  });
});
