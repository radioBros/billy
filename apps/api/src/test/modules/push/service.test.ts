import { describe, it, expect } from "vitest";
import type { Db } from "mongodb";
import type { AuthContext } from "@billy/types";
import { PushService } from "@/modules/push/service.js";

/** Tiny in-memory collection: upsert-by-endpoint + filtered deleteOne. */
const fakeDb = () => {
  const docs: Record<string, unknown>[] = [];
  const col = {
    async updateOne(filter: { endpoint: string }, update: { $set: Record<string, unknown>; $setOnInsert: Record<string, unknown> }) {
      const existing = docs.find((d) => d.endpoint === filter.endpoint);
      if (existing) Object.assign(existing, update.$set);
      else docs.push({ ...update.$set, ...update.$setOnInsert });
    },
    async deleteOne(filter: Record<string, unknown>) {
      const i = docs.findIndex((d) => Object.entries(filter).every(([k, v]) => d[k] === v));
      if (i >= 0) docs.splice(i, 1);
    },
  };
  return { docs, db: { collection: () => col } as unknown as Db };
};

const ctx = (userId: string, accountId: string) => ({ userId, accountId }) as AuthContext;
const sub = (endpoint: string) => ({ endpoint, keys: { p256dh: "p", auth: "a" } });

describe("PushService tenancy", () => {
  it("stamps the caller's accountId on subscribe", async () => {
    const { docs, db } = fakeDb();
    await new PushService(db).subscribe(ctx("u1", "acme"), sub("https://e/1"));
    expect(docs[0]).toMatchObject({ userId: "u1", accountId: "acme" });
  });

  it("unsubscribe only removes the caller's own account + user record", async () => {
    const { docs, db } = fakeDb();
    const svc = new PushService(db);
    await svc.subscribe(ctx("u1", "acme"), sub("https://e/1"));
    await svc.unsubscribe(ctx("u1", "other"), "https://e/1");
    await svc.unsubscribe(ctx("u2", "acme"), "https://e/1");
    expect(docs).toHaveLength(1);
    await svc.unsubscribe(ctx("u1", "acme"), "https://e/1");
    expect(docs).toHaveLength(0);
  });
});
