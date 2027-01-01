import { describe, it, expect } from "vitest";
import type { AuthContext } from "@billy/types";
import { MAX_RECIPIENTS, sendDocument, validateRecipients, type SendDocumentDeps } from "@/modules/email/send-document.js";

const addrs = (n: number, prefix = "u"): string[] => Array.from({ length: n }, (_, i) => `${prefix}${i}@example.com`);

describe("validateRecipients", () => {
  it("accepts valid addresses and lowercases them", () => {
    expect(validateRecipients(" A@Example.com ", ["b@example.com"], ["c@example.com"])).toEqual({
      to: "a@example.com",
      cc: ["b@example.com"],
      bcc: ["c@example.com"],
    });
  });

  it("rejects an invalid address with email.invalid on the offending field", () => {
    expect(() => validateRecipients("a@example.com", ["not-an-email"], [])).toThrowError(
      expect.objectContaining({ details: { cc: "email.invalid" } }),
    );
    expect(() => validateRecipients("a@example.com, b@example.com", [], [])).toThrowError(
      expect.objectContaining({ details: { to: "email.invalid" } }),
    );
    expect(() => validateRecipients("a@example.com", [], ["x\\r\\nBcc: evil@example.com"])).toThrowError(
      expect.objectContaining({ details: { bcc: "email.invalid" } }),
    );
  });

  it("drops duplicates within and across lists (to wins, then cc, then bcc)", () => {
    expect(validateRecipients("a@example.com", ["A@example.com", "b@example.com", "b@example.com"], ["b@example.com", "c@example.com"])).toEqual({
      to: "a@example.com",
      cc: ["b@example.com"],
      bcc: ["c@example.com"],
    });
  });

  it("allows exactly the cap and rejects one more with recipients.too_many", () => {
    expect(() => validateRecipients("t@example.com", addrs(5), addrs(MAX_RECIPIENTS - 6, "b"))).not.toThrow();
    expect(() => validateRecipients("t@example.com", addrs(5), addrs(MAX_RECIPIENTS - 5, "b"))).toThrowError(
      expect.objectContaining({ details: { to: "recipients.too_many" } }),
    );
  });

  it("counts after de-duplication", () => {
    expect(() => validateRecipients("t@example.com", addrs(MAX_RECIPIENTS - 1), addrs(MAX_RECIPIENTS - 1))).not.toThrow();
  });
});

describe("sendDocument recipient guard", () => {
  it("rejects before touching the DB or queue when recipients are invalid / too many", async () => {
    const deps = {} as unknown as SendDocumentDeps;
    const ctx = { accountId: "a" } as unknown as AuthContext;
    const compose = { defaultTo: null, templateData: {}, attachmentFilename: "x.pdf" };
    await expect(sendDocument(deps, ctx, "d1", { to: "bad" }, compose)).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(sendDocument(deps, ctx, "d1", { to: "a@example.com", cc: addrs(11) }, compose)).rejects.toMatchObject({
      details: { to: "recipients.too_many" },
    });
  });
});
