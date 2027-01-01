import { describe, it, expect, vi } from "vitest";
import { createLogger } from "@billy/shared";
import type { AuthContext } from "@billy/types";
import { mountPdfGeneration } from "@/modules/pdf-generation/routes.js";
import type { MinioConn } from "@/infrastructure/minio.js";
import type { QueueRegistry } from "@/platform/queue.js";
import { driveRouter, fakeCtx, fakeMongo } from "@/test/fake-mongo.js";

const logger = createLogger({ level: "silent", pretty: false, service: "test" });

const auth = (accountId: string): AuthContext => ({
  userId: "u1",
  role: "administrator",
  capabilities: {
    canManageSettings: true,
    canManageUsers: true,
    canPermanentlyDelete: true,
    canViewFinancialTotals: true,
    canExportData: true,
  },
  accountId,
});

const setup = () => {
  const enqueue = vi.fn(async () => "job-1");
  const mongo = fakeMongo({
    invoices: [{ id: "inv-other", accountId: "acc-2", deletedAt: null }, { id: "inv-mine", accountId: "acc-1", deletedAt: null }],
  });
  // The fake collections lack list support (`find`); the files listing here is always empty.
  const emptyCursor = { sort: () => emptyCursor, skip: () => emptyCursor, limit: () => emptyCursor, toArray: async () => [] };
  const db = {
    collection: (name: string) =>
      name === "files"
        ? { ...mongo.db.collection(name), find: () => emptyCursor, countDocuments: async () => 0 }
        : mongo.db.collection(name),
  } as unknown as typeof mongo.db;
  const router = mountPdfGeneration({
    db,
    emitter: { emit: () => undefined },
    logger,
    minio: {} as MinioConn,
    queue: { enqueue } as unknown as QueueRegistry,
  });
  return { enqueue, drive: driveRouter(router) };
};

const pdfCtx = (accountId: string, id: string) =>
  fakeCtx(auth(accountId), { method: "GET", path: `/api/v1/invoices/${id}/pdf`, params: { id } });

describe("GET /api/v1/invoices/:id/pdf — tenancy", () => {
  it("returns not-found and enqueues nothing for another account's document", async () => {
    const { drive, enqueue } = setup();
    await expect(drive(pdfCtx("acc-1", "inv-other"))).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("enqueues a render (202) for the caller's own document", async () => {
    const { drive, enqueue } = setup();
    const ctx = pdfCtx("acc-1", "inv-mine");
    await drive(ctx);
    expect(ctx.status).toBe(202);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });
});
