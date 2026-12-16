import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { AppError } from "@billy/shared";

/** api.2026-12-16.1.log / worker.2026-12-16.1.log */
const LOG_FILE_RE = /^(api|worker)\.(\d{4}-\d{2}-\d{2})\.(\d+)\.log$/u;

const LEVEL_RANK: Record<string, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
};

export type LogService = "api" | "worker";
export type LogLevel = keyof typeof LEVEL_RANK;

export interface LogFileInfo {
  name: string;
  service: LogService;
  date: string;
  segment: number;
  sizeBytes: number;
  mtimeMs: number;
}

export interface LogEntry {
  /** Stable id for UI keys: file + line number. */
  id: string;
  time: string | null;
  level: string;
  service: string;
  /** BullMQ queue name when present (email, pdf, …). */
  queue: string | null;
  msg: string;
  /** Full parsed object (or `{ raw }` for non-JSON lines). */
  raw: Record<string, unknown>;
}

export interface LogQuery {
  service?: "all" | LogService;
  /** Minimum level (inclusive). Default: all. */
  level?: "all" | LogLevel;
  /** Filter by BullMQ queue name; empty/"all" = any. */
  queue?: string;
  q?: string;
  /** Specific file name; must match {@link LOG_FILE_RE}. */
  file?: string;
  /** Inclusive lower bound (ISO or YYYY-MM-DD). */
  from?: string;
  /** Inclusive upper bound (ISO or YYYY-MM-DD). */
  to?: string;
  /** Return entries strictly older than this ISO time (pagination). */
  before?: string;
  limit?: number;
}

export interface LogQueryResult {
  entries: LogEntry[];
  /** Pass as `before` for the next page (oldest time in this page). */
  nextBefore: string | null;
  files: string[];
  /** Distinct queue values seen in the scanned window (for filter dropdowns). */
  queues: string[];
}

const assertSafeLogName = (name: string): RegExpMatchArray => {
  const m = LOG_FILE_RE.exec(name);
  if (!m || name.includes("..") || name.includes("/") || name.includes("\\")) {
    throw new AppError("VALIDATION_FAILED", `Invalid log file: ${name}`);
  }
  return m;
};

const resolveLogPath = (logDir: string, name: string): string => {
  assertSafeLogName(name);
  const root = path.resolve(logDir);
  const full = path.resolve(root, name);
  if (full !== path.join(root, name) && !full.startsWith(root + path.sep)) {
    throw new AppError("VALIDATION_FAILED", "Log path escape blocked");
  }
  return full;
};

/** Parse `YYYY-MM-DD` or ISO → ms. Date-only `to` becomes end-of-day UTC. */
const boundMs = (raw: string | undefined, endOfDay: boolean): number | null => {
  if (!raw) return null;
  const s = raw.trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/u.test(s)) {
    const iso = endOfDay ? `${s}T23:59:59.999Z` : `${s}T00:00:00.000Z`;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms : null;
  }
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
};

export const listLogFiles = async (logDir: string): Promise<LogFileInfo[]> => {
  let names: string[];
  try {
    names = await readdir(logDir);
  } catch {
    return [];
  }
  const out: LogFileInfo[] = [];
  for (const name of names) {
    const m = LOG_FILE_RE.exec(name);
    if (!m) continue;
    try {
      const st = await stat(path.join(logDir, name));
      if (!st.isFile()) continue;
      out.push({
        name,
        service: m[1] as LogService,
        date: m[2]!,
        segment: Number(m[3]),
        sizeBytes: st.size,
        mtimeMs: st.mtimeMs,
      });
    } catch {
      /* skip unreadable */
    }
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  return out;
};

const parseLine = (file: string, lineNo: number, line: string): LogEntry | null => {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const level = String(obj.level ?? "info");
    const service = String(obj.service ?? "");
    const msg = String(obj.msg ?? obj.message ?? "");
    const time = typeof obj.time === "string" ? obj.time : obj.time != null ? String(obj.time) : null;
    const queue =
      typeof obj.queue === "string" && obj.queue.trim() ? obj.queue.trim() : null;
    return { id: `${file}:${lineNo}`, time, level, service, queue, msg, raw: obj };
  } catch {
    return {
      id: `${file}:${lineNo}`,
      time: null,
      level: "info",
      service: file.startsWith("worker") ? "worker" : "api",
      queue: null,
      msg: trimmed.slice(0, 500),
      raw: { raw: trimmed },
    };
  }
};

const levelOk = (entryLevel: string, min: LogLevel | "all"): boolean => {
  if (min === "all") return true;
  const rank = LEVEL_RANK[entryLevel] ?? LEVEL_RANK[entryLevel.toLowerCase()] ?? 30;
  return rank >= (LEVEL_RANK[min] ?? 30);
};

const selectFiles = (
  all: LogFileInfo[],
  service: "all" | LogService,
  file: string | undefined,
  fromMs: number | null,
  toMs: number | null,
): LogFileInfo[] => {
  let files = all.filter((f) => (service === "all" ? true : f.service === service));
  if (file) {
    assertSafeLogName(file);
    return files.filter((f) => f.name === file);
  }
  if (fromMs != null || toMs != null) {
    const fromDay = fromMs != null ? new Date(fromMs).toISOString().slice(0, 10) : null;
    const toDay = toMs != null ? new Date(toMs).toISOString().slice(0, 10) : null;
    files = files.filter((f) => {
      if (fromDay && f.date < fromDay) return false;
      if (toDay && f.date > toDay) return false;
      return true;
    });
    // Cap scan size for very wide ranges.
    return files.slice(0, 30);
  }
  return files.slice(0, 4);
};

/**
 * Read matching log files and return newest-first entries.
 */
export const queryLogEntries = async (logDir: string, query: LogQuery): Promise<LogQueryResult> => {
  const limit = Math.min(Math.max(query.limit ?? 200, 1), 500);
  const service = query.service ?? "all";
  const minLevel = query.level ?? "all";
  const queueFilter = (query.queue ?? "").trim();
  const q = (query.q ?? "").trim().toLowerCase();
  const fromMs = boundMs(query.from, false);
  const toMs = boundMs(query.to, true);
  const beforeMs = query.before ? Date.parse(query.before) : Number.POSITIVE_INFINITY;
  const beforeOk = Number.isFinite(beforeMs) ? beforeMs : Number.POSITIVE_INFINITY;

  const allFiles = await listLogFiles(logDir);
  const files = selectFiles(allFiles, service, query.file, fromMs, toMs);

  const collected: LogEntry[] = [];
  const queueSet = new Set<string>();

  for (const f of files) {
    const full = resolveLogPath(logDir, f.name);
    let text: string;
    try {
      text = await readFile(full, "utf8");
    } catch {
      continue;
    }
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const entry = parseLine(f.name, i + 1, lines[i]!);
      if (!entry) continue;
      if (entry.queue) queueSet.add(entry.queue);
      if (!levelOk(entry.level, minLevel)) continue;
      if (service !== "all" && entry.service && entry.service !== service) continue;
      if (queueFilter && queueFilter !== "all" && (entry.queue ?? "") !== queueFilter) continue;
      if (q) {
        const hay = `${entry.msg} ${entry.queue ?? ""} ${JSON.stringify(entry.raw)}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      const t = entry.time ? Date.parse(entry.time) : NaN;
      if (Number.isFinite(t)) {
        if (t >= beforeOk) continue;
        if (fromMs != null && t < fromMs) continue;
        if (toMs != null && t > toMs) continue;
      } else if (fromMs != null || toMs != null) {
        continue;
      }
      collected.push(entry);
    }
  }

  collected.sort((a, b) => {
    const ta = a.time ? Date.parse(a.time) : 0;
    const tb = b.time ? Date.parse(b.time) : 0;
    return tb - ta;
  });

  const page = collected.slice(0, limit);
  const oldest = page.length > 0 ? page[page.length - 1]! : null;
  return {
    entries: page,
    nextBefore: oldest?.time ?? null,
    files: files.map((f) => f.name),
    queues: [...queueSet].sort(),
  };
};
