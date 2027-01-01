import { describe, it, expect } from "vitest";
import type { Collection } from "mongodb";
import type { AuthContext, BaseDoc } from "@billy/types";
import { parseListQuery } from "@/platform/list-query.js";
import { BaseRepository } from "@/platform/repository.js";
import { INVOICE_LIST_WHITELIST } from "@/modules/invoices/schema.js";
import { QUOTE_LIST_WHITELIST } from "@/modules/quotes/schema.js";
import { PROFORMA_LIST_WHITELIST } from "@/modules/proforma/schema.js";
import { CREDIT_NOTE_LIST_WHITELIST } from "@/modules/credit-notes/schema.js";

const ctxFor = (canViewFinancialTotals: boolean): AuthContext => ({
  userId: "u",
  role: "member",
  capabilities: {
    canManageSettings: false,
    canManageUsers: false,
    canPermanentlyDelete: false,
    canViewFinancialTotals,
    canExportData: false,
  },
  accountId: "a1",
});

describe("parseListQuery — money sort keys without canViewFinancialTotals", () => {
  it("keeps money sort keys when the caller may see financials (default)", () => {
    expect(parseListQuery({ sort: "-grandTotalMinor" }, INVOICE_LIST_WHITELIST).sort).toEqual({ grandTotalMinor: -1 });
  });

  it("drops only the money key, keeps other sort keys", () => {
    const p = parseListQuery({ sort: "-grandTotalMinor,issueDate" }, INVOICE_LIST_WHITELIST, { canSeeFinancials: false });
    expect(p.sort).toEqual({ issueDate: 1 });
    expect(p.sortSpec).toEqual([{ key: "issueDate", order: "asc" }]);
  });

  it.each([
    ["invoices", INVOICE_LIST_WHITELIST],
    ["quotes", QUOTE_LIST_WHITELIST],
    ["proformas", PROFORMA_LIST_WHITELIST],
    ["credit notes", CREDIT_NOTE_LIST_WHITELIST],
  ])("%s: sorting by grandTotalMinor falls back to the default sort", (_n, wl) => {
    const p = parseListQuery({ sort: "grandTotalMinor" }, wl, { canSeeFinancials: false });
    expect(p.sort).toEqual({});
  });
});

describe("BaseRepository.list — applies the money-sort guard by permission", () => {
  class Repo extends BaseRepository<BaseDoc> {}
  const run = async (ctx: AuthContext) => {
    let sortArg: unknown;
    const cursor = {
      sort(s: unknown) {
        sortArg = s;
        return cursor;
      },
      skip: () => cursor,
      limit: () => cursor,
      toArray: async () => [],
    };
    const col = { find: () => cursor, countDocuments: async () => 0 } as unknown as Collection<BaseDoc>;
    await new Repo(col).list(ctx, { sort: "-grandTotalMinor" }, INVOICE_LIST_WHITELIST);
    return sortArg;
  };

  it("member without the permission: ordering by total is ignored", async () => {
    expect(await run(ctxFor(false))).toEqual({});
  });
  it("member with the permission: ordering by total applies", async () => {
    expect(await run(ctxFor(true))).toEqual({ grandTotalMinor: -1 });
  });
});
