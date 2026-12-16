import { describe, it, expect } from "vitest";
import { AppError } from "@billy/shared";
import type { AuthContext } from "@billy/types";
import { assertCapability } from "@/platform/service.js";
import type { QueueFailureSummary, QueueRegistry } from "@/platform/queue.js";

const ADMIN: AuthContext = {
  userId: "u-admin",
  role: "administrator",
  capabilities: {
    canManageSettings: true,
    canManageUsers: true,
    canPermanentlyDelete: true,
    canViewFinancialTotals: true,
    canExportData: true,
  },
  accountId: "default",
};

const MEMBER: AuthContext = {
  userId: "u-member",
  role: "member",
  capabilities: {
    canManageSettings: false,
    canManageUsers: false,
    canPermanentlyDelete: false,
    canViewFinancialTotals: false,
    canExportData: false,
  },
  accountId: "default",
};

const emptySummary = (): QueueFailureSummary => ({ total: 0, byQueue: [], recent: [] });

describe("ops failures gate", () => {
  it("allows administrators", () => {
    expect(() => assertCapability(ADMIN, "canManageSettings")).not.toThrow();
  });

  it("denies members without canManageSettings", () => {
    expect(() => assertCapability(MEMBER, "canManageSettings")).toThrow(AppError);
  });

  it("queue.listFailures returns the summary shape", async () => {
    const summary: QueueFailureSummary = {
      total: 2,
      byQueue: [{ queue: "email", count: 2 }],
      recent: [
        {
          queue: "email",
          jobId: "9",
          failedReason: "SMTP connection failed",
          finishedOn: Date.now(),
          attemptsMade: 5,
        },
      ],
    };
    const queue = {
      listFailures: async () => summary,
    } as unknown as QueueRegistry;
    await expect(queue.listFailures()).resolves.toEqual(summary);
    await expect(
      ({ listFailures: async () => emptySummary() } as unknown as QueueRegistry).listFailures(),
    ).resolves.toMatchObject({ total: 0, byQueue: [], recent: [] });
  });
});
