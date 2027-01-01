import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Logger } from "@billy/shared";
import type { PdfJob } from "@billy/types";
import type { ProcessorContext } from "@/processors.js";

/**
 * Tenancy + renderer-sandbox tests for the pdf handler. Mongo, MinIO and
 * playwright are all mocked: we assert (a) every document fetch and the file
 * upsert carry the job's accountId, (b) the browser context disables JS and
 * aborts every request except data:/about:.
 */

const findOne = vi.fn(async (filter: Record<string, unknown>) => {
  if (filter.id === "inv_1" && filter.accountId === "acc_1") {
    return { id: "inv_1", invoiceNumber: "INV-1", currency: "EUR", lineItems: [], deletedAt: null };
  }
  return null;
});
const findOneAndUpdate = vi.fn(async (_f: unknown, u: { $setOnInsert?: Record<string, unknown> }) => ({ id: "file_1", ...(u.$setOnInsert ?? {}) }));

vi.mock("mongodb", () => {
  class ObjectId {
    toHexString(): string {
      return "a".repeat(24);
    }
  }
  class MongoClient {
    connect() {
      return Promise.resolve(this);
    }
    close() {
      return Promise.resolve();
    }
    db() {
      return { collection: () => ({ findOne, findOneAndUpdate }) };
    }
  }
  return { MongoClient, ObjectId };
});

vi.mock("minio", () => ({
  Client: class {
    putObject = vi.fn(async () => ({ etag: "e" }));
    getObject = vi.fn();
  },
}));

const routeHandlers: Array<(route: unknown) => unknown> = [];
const newContext = vi.fn(async (_opts: unknown) => ({
  route: vi.fn(async (_pattern: string, handler: (route: unknown) => unknown) => {
    routeHandlers.push(handler);
  }),
  newPage: vi.fn(async () => ({
    setContent: vi.fn(async () => undefined),
    pdf: vi.fn(async () => Buffer.from("%PDF-1.4 fake")),
  })),
  close: vi.fn(async () => undefined),
}));
vi.mock("playwright", () => ({
  chromium: { launch: vi.fn(async () => ({ newContext })) },
}));

const stubCtx = (): ProcessorContext => {
  const noop = vi.fn();
  return { logger: { info: noop, error: noop, warn: noop, debug: noop } as unknown as Logger };
};

beforeEach(() => {
  findOne.mockClear();
  findOneAndUpdate.mockClear();
  newContext.mockClear();
  routeHandlers.length = 0;
});

describe("pdfHandler — tenancy", () => {
  it("does not render another account's document", async () => {
    const { pdfHandler } = await import("@/handlers/pdf.js");
    const job: PdfJob = { documentType: "invoice", documentId: "inv_1", accountId: "acc_other" };
    await expect(pdfHandler(job, stubCtx())).rejects.toThrow(/Invoice not found/);
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it.each(["quote", "proforma", "credit-note", "contract"] as const)("scopes the %s fetch by accountId", async (documentType) => {
    const { pdfHandler } = await import("@/handlers/pdf.js");
    await expect(pdfHandler({ documentType, documentId: "x1", accountId: "acc_1" }, stubCtx())).rejects.toThrow(/not found/);
    const docLookup = findOne.mock.calls.map((c) => c[0]).find((f) => f.id === "x1");
    expect(docLookup).toMatchObject({ id: "x1", accountId: "acc_1", deletedAt: null });
  });

  it("scopes the file upsert filter and stored doc by accountId", async () => {
    const { pdfHandler } = await import("@/handlers/pdf.js");
    await pdfHandler({ documentType: "invoice", documentId: "inv_1", accountId: "acc_1" }, stubCtx());
    const [filter, update] = findOneAndUpdate.mock.calls[0]! as unknown as [Record<string, unknown>, { $setOnInsert: Record<string, unknown> }];
    expect(filter).toMatchObject({ accountId: "acc_1", ownerType: "invoice", ownerId: "inv_1" });
    expect(update.$setOnInsert.accountId).toBe("acc_1");
  });
});

describe("pdfHandler — renderer sandbox", () => {
  it("disables JS and aborts every request except data:/about:", async () => {
    const { pdfHandler } = await import("@/handlers/pdf.js");
    await pdfHandler({ documentType: "invoice", documentId: "inv_1", accountId: "acc_1" }, stubCtx());
    expect(newContext).toHaveBeenCalledWith(expect.objectContaining({ javaScriptEnabled: false }));
    expect(routeHandlers).toHaveLength(1);
    const run = (url: string) => {
      const route = { request: () => ({ url: () => url }), abort: vi.fn(), continue: vi.fn() };
      routeHandlers[0]!(route);
      return route;
    };
    for (const url of ["http://redis:6379/", "http://minio:9000/x", "http://169.254.169.254/latest", "file:///etc/passwd", "https://evil.example/a.png"]) {
      const r = run(url);
      expect(r.abort).toHaveBeenCalled();
      expect(r.continue).not.toHaveBeenCalled();
    }
    for (const url of ["data:image/png;base64,AAAA", "about:blank"]) {
      const r = run(url);
      expect(r.continue).toHaveBeenCalled();
      expect(r.abort).not.toHaveBeenCalled();
    }
  });
});
