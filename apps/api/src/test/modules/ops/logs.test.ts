import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { listLogFiles, queryLogEntries } from "@/modules/ops/logs.js";

describe("ops log reader", () => {
  let dir = "";

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "billy-logs-"));
    await writeFile(
      path.join(dir, "api.2026-12-16.1.log"),
      [
        JSON.stringify({ level: "info", time: "2026-12-16T10:00:00.000Z", service: "api", msg: "hello" }),
        JSON.stringify({ level: "error", time: "2026-12-16T10:01:00.000Z", service: "api", msg: "boom email" }),
        "",
      ].join("\n"),
    );
    await writeFile(
      path.join(dir, "worker.2026-12-16.1.log"),
      [
        JSON.stringify({
          level: "warn",
          time: "2026-12-16T10:02:00.000Z",
          service: "worker",
          queue: "pdf",
          msg: "slow pdf",
        }),
        JSON.stringify({
          level: "info",
          time: "2026-12-16T10:03:00.000Z",
          service: "worker",
          queue: "email",
          msg: "mail sent",
        }),
        "",
      ].join("\n"),
    );
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("lists api/worker log files only", async () => {
    await writeFile(path.join(dir, "notes.txt"), "nope");
    const files = await listLogFiles(dir);
    expect(files.map((f) => f.name).sort()).toEqual([
      "api.2026-12-16.1.log",
      "worker.2026-12-16.1.log",
    ]);
  });

  it("returns newest-first entries and filters by level/q", async () => {
    const all = await queryLogEntries(dir, { limit: 50 });
    expect(all.entries).toHaveLength(4);
    expect(all.entries[0]!.msg).toBe("mail sent");
    expect(all.entries[0]!.queue).toBe("email");
    expect(all.queues).toEqual(["email", "pdf"]);

    const errors = await queryLogEntries(dir, { level: "error", limit: 50 });
    expect(errors.entries).toHaveLength(1);
    expect(errors.entries[0]!.msg).toContain("email");

    const search = await queryLogEntries(dir, { q: "pdf", limit: 50 });
    expect(search.entries).toHaveLength(1);
    expect(search.entries[0]!.service).toBe("worker");
  });

  it("filters by queue and date range", async () => {
    const byQueue = await queryLogEntries(dir, { queue: "email", limit: 50 });
    expect(byQueue.entries).toHaveLength(1);
    expect(byQueue.entries[0]!.msg).toBe("mail sent");

    const ranged = await queryLogEntries(dir, {
      from: "2026-12-16T10:01:30.000Z",
      to: "2026-12-16T10:02:30.000Z",
      limit: 50,
    });
    expect(ranged.entries).toHaveLength(1);
    expect(ranged.entries[0]!.queue).toBe("pdf");
  });

  it("rejects path traversal file names", async () => {
    await expect(queryLogEntries(dir, { file: "../etc/passwd" })).rejects.toThrow(/Invalid log file/);
  });
});
