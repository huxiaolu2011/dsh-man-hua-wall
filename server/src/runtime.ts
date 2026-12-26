// DSH runtime for the 漫画推荐墙 business logic.
//
// The original 原版 space used ctx.db (Drizzle) + ctx.blobs + ctx.agent.
// This adapter keeps actions.ts / schema.ts untouched and swaps the driver:
//   - database: built-in node:sqlite via Drizzle's sqlite-proxy driver
//     (no native better-sqlite3 binary, works inside DSH's Electron Node)
//   - blobs:    files under <dataDir>/covers, served by the Host plugin
//   - agent:    writes task prompts under <dataDir>/prompts/pending
//
// The caller (index.js) owns the data directory so the same bundle works
// in tests (temp dir) and in the installed profile ($DSH_HOME/man-hua).

import { DatabaseSync } from "node:sqlite";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import * as schema from "./schema";
import { Actions } from "./actions";
import type { Ctx } from "./sdk-shim";

export interface RuntimeOptions {
  /** Bundle root containing server/drizzle. */
  packageRoot: string;
  /** Writable directory for app.db, covers and pending prompt files. */
  dataDir: string;
  log?: (...args: any[]) => void;
  warn?: (...args: any[]) => void;
}

export interface RuntimePaths {
  dataDir: string;
  coversDir: string;
  pendingDir: string;
  dbFile: string;
}

type ProxyMethod = "run" | "all" | "values" | "get";
type ProxyResult = { rows: any };

function safeBlobKey(key: string): string {
  return key.replace(/[^a-zA-Z0-9._/-]/g, "_").replace(/\.\.+/g, "_");
}

function bindParam(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array) return value;
  return value;
}

function contentTypeFor(file: string): string {
  switch (path.extname(file).toLowerCase()) {
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".png":
      return "image/png";
    case ".gif":
      return "image/gif";
    case ".svg":
      return "image/svg+xml";
    case ".avif":
      return "image/avif";
    default:
      return "application/octet-stream";
  }
}

/** 待办指纹：忽略每次写入时都会变的「生成时间」行。 */
export function pendingTaskSignature(text: string): string {
  return text
    .replace(/^生成时间：.*$/gm, "生成时间：<generated>")
    .replace(/\r\n/g, "\n")
    .trim();
}

/** 找一份内容相同的 pending 待办，避免重复刷新堆出同样 prompt。 */
export function findDuplicatePendingTask(pendingDir: string, body: string): string | null {
  const wanted = pendingTaskSignature(body);
  try {
    for (const name of fs.readdirSync(pendingDir).filter((n) => n.endsWith(".md"))) {
      try {
        const full = path.join(pendingDir, name);
        if (pendingTaskSignature(fs.readFileSync(full, "utf8")) === wanted) return name;
      } catch {
        /* 单个坏文件不影响其它候选 */
      }
    }
  } catch {
    /* 目录不存在时没有重复 */
  }
  return null;
}

export interface ManHuaRuntime {
  paths: RuntimePaths;
  actions: Record<string, { description: string }>;
  runAction(name: string, args?: unknown): Promise<any>;
  listActions(): { name: string; description: string }[];
  readBlob(key: string): { file: string; contentType: string } | null;
  close(): void;
  /** for tests / diagnostics */
  rawDb: any;
}

export async function createRuntime(options: RuntimeOptions): Promise<ManHuaRuntime> {
  const log = options.log ?? ((...args: any[]) => console.log("[man-hua]", ...args));
  const warn = options.warn ?? ((...args: any[]) => console.warn("[man-hua]", ...args));
  const packageRoot = path.resolve(options.packageRoot);
  const dataDir = path.resolve(options.dataDir);
  const coversDir = path.join(dataDir, "covers");
  const pendingDir = path.join(dataDir, "prompts", "pending");
  const dbFile = path.join(dataDir, "app.db");
  fs.mkdirSync(coversDir, { recursive: true });
  fs.mkdirSync(pendingDir, { recursive: true });

  const sqlite = new DatabaseSync(dbFile);
  // WAL survives in the same data dir and makes UI reads resilient to a
  // pending write. busy_timeout avoids transient SQLITE_BUSY on bursts.
  sqlite.exec("PRAGMA journal_mode = WAL;");
  sqlite.exec("PRAGMA busy_timeout = 5000;");
  sqlite.exec("PRAGMA foreign_keys = ON;");

  // Apply bundled migrations ONCE, tracked in __manhua_migrations.
  //
  // Re-running every .sql file on each start is destructive: 0011 rebuilds
  // the releases table by copying only the columns it knew about, then
  // drops the old table. Without tracking, every reboot silently wiped
  // series_preference, appreciation_*, verified_at and cover_checked_at
  // (the columns added by later migrations) while leaving covers/marks.
  // That was the real cause of "stamps disappear after reload".
  const migDir = path.join(packageRoot, "server", "drizzle");
  sqlite.exec(
    "CREATE TABLE IF NOT EXISTS __manhua_migrations (name TEXT PRIMARY KEY NOT NULL, applied_at TEXT NOT NULL)",
  );
  const migrationFiles = fs.readdirSync(migDir).filter((f) => f.endsWith(".sql")).sort();
  const migrationRows = sqlite.prepare("SELECT name FROM __manhua_migrations").all() as any[];
  const appliedMigrations = new Set(migrationRows.map((r) => String(r.name)));
  if (appliedMigrations.size === 0) {
    // Adopt an existing pre-tracking database: its schema is already at
    // latest (these columns only exist after all historical migrations),
    // so record the baseline instead of replaying 0011 destructively.
    let legacyColumns: string[] = [];
    try {
      legacyColumns = (sqlite.prepare("PRAGMA table_info(releases)").all() as any[]).map((c) =>
        String(c.name),
      );
    } catch {
      legacyColumns = [];
    }
    if (
      legacyColumns.includes("cover_checked_at") &&
      legacyColumns.includes("appreciation_dimensions") &&
      legacyColumns.includes("series_preference")
    ) {
      const insert = sqlite.prepare(
        "INSERT OR IGNORE INTO __manhua_migrations (name, applied_at) VALUES (?, ?)",
      );
      const now = new Date().toISOString();
      for (const file of migrationFiles) {
        insert.run(file, now);
        appliedMigrations.add(file);
      }
      log("[迁移] 检测到已初始化的数据库，登记迁移基线（不重放 0011）");
    }
  }
  for (const file of migrationFiles) {
    if (appliedMigrations.has(file)) continue;
    const sqlText = fs.readFileSync(path.join(migDir, file), "utf8");
    const statements = sqlText
      .split(/-->\s*statement-breakpoint/)
      .map((s) => s.trim())
      .filter(Boolean);
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      for (const s of statements) sqlite.exec(s);
      sqlite
        .prepare("INSERT INTO __manhua_migrations (name, applied_at) VALUES (?, ?)")
        .run(file, new Date().toISOString());
      sqlite.exec("COMMIT");
    } catch (e: any) {
      try {
        sqlite.exec("ROLLBACK");
      } catch {
        /* ignore rollback failure */
      }
      throw e;
    }
  }

  // node:sqlite prepared statements + Drizzle sqlite-proxy. Drizzle always
  // consumes positional rows as arrays (mapResultRow maps by column index),
  // so turn on setReturnArrays for all read methods.
  const stmtCache = new Map<string, any>();
  const statementFor = (sql: string, method: ProxyMethod) => {
    if (method === "run") {
      let stmt = stmtCache.get(sql + "\u0000run");
      if (!stmt) {
        stmt = sqlite.prepare(sql);
        stmtCache.set(sql + "\u0000run", stmt);
      }
      return stmt;
    }
    let stmt = stmtCache.get(sql + "\u0000read");
    if (!stmt) {
      stmt = sqlite.prepare(sql);
      stmt.setReturnArrays(true);
      stmtCache.set(sql + "\u0000read", stmt);
    }
    return stmt;
  };

  const executeQuery = (sql: string, params: unknown[], method: ProxyMethod): ProxyResult => {
    const stmt = statementFor(sql, method);
    const bound = (params ?? []).map(bindParam);
    if (method === "run") {
      stmt.run(...bound);
      return { rows: [] };
    }
    if (method === "get") {
      return { rows: stmt.get(...bound) };
    }
    return { rows: stmt.all(...bound) };
  };

  const db: any = drizzle(
    async (sql: string, params: unknown[], method: ProxyMethod) => executeQuery(sql, params, method),
    async (queries: { sql: string; params: unknown[]; method: ProxyMethod }[]) =>
      queries.map((q) => executeQuery(q.sql, q.params, q.method)),
    { schema },
  );

  const blobPath = (key: string) => {
    const safe = safeBlobKey(key);
    const full = path.resolve(coversDir, safe);
    // Defense in depth: refuse keys that escape the covers directory.
    if (full !== coversDir && !full.startsWith(coversDir + path.sep)) {
      throw new Error("invalid blob key");
    }
    return { safe, full };
  };

  const taskLog: { at: string; key: string; expectsAction: string; file: string }[] = [];
  const ctx: Ctx = {
    db: () => db,
    blobs: {
      async put(key, bytes) {
        const { full } = blobPath(key);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, bytes);
      },
      async getUrl(key) {
        return `/manhua/covers/${blobPath(key).safe}`;
      },
      async delete(key) {
        fs.rmSync(blobPath(key).full, { force: true });
      },
    },
    invalidateQueries() {
      /* React Query refetches on the client; no server cache to bust. */
    },
    agent: {
      async spawnTask(message, opts) {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const rawKey = opts?.dedupeKey || "task";
        const safeKey = rawKey.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80) || "task";
        const name = `${safeKey}-${stamp}.md`;
        const file = path.join(pendingDir, name);
        const body = [
          "# 漫画推荐墙 · 待办任务",
          "",
          `生成时间：${new Date().toISOString()}`,
          `期望回写 action：${opts?.expectsAction || "（见正文）"}`,
          "",
          "把查证结果整理为 JSON，调用 DSH 工具 `manhua_wall_action`（name + args）或 POST /manhua/api/import 回写：",
          "  {\"action\":\"…\",\"args\":{…}}",
          "",
          "---",
          "",
          message,
          "",
        ].join("\n");
        const duplicate = findDuplicatePendingTask(pendingDir, body);
        if (duplicate) {
          log("已有相同待办，未重复写入", `prompts/pending/${duplicate}`);
          return { ok: true, taskFile: `prompts/pending/${duplicate}` };
        }
        fs.writeFileSync(file, body, "utf8");
        taskLog.push({ at: new Date().toISOString(), key: safeKey, expectsAction: opts?.expectsAction || "", file: `prompts/pending/${name}` });
        log("任务提示词已写入", `prompts/pending/${name}`);
        return { ok: true, taskFile: `prompts/pending/${name}` };
      },
    },
  };

  async function runAction(name: string, args: unknown = {}) {
    const action = (Actions as any)[name];
    if (!action) throw Object.assign(new Error(`未知 action: ${name}`), { status: 404 });
    const parsed = action.request.parse(args ?? {});
    const result = await action.handler(ctx, parsed);
    return action.response.parse(result);
  }

  const started = performance.now();
  log(`运行时就绪，用时 ${Math.round(performance.now() - started)}ms，数据库 ${dbFile}`);

  return {
    paths: { dataDir, coversDir, pendingDir, dbFile },
    actions: Object.fromEntries(Object.entries(Actions).map(([name, a]: any) => [name, { description: a.description }])),
    runAction,
    listActions() {
      return Object.entries(Actions).map(([name, a]: any) => ({ name, description: a.description }));
    },
    readBlob(key: string) {
      try {
        const { full } = blobPath(key);
        const stat = fs.statSync(full);
        if (!stat.isFile()) return null;
        return { file: full, contentType: contentTypeFor(full) };
      } catch {
        return null;
      }
    },
    close() {
      try {
        stmtCache.clear();
        sqlite.close();
      } catch {
        /* already closed */
      }
    },
    rawDb: sqlite,
  };
}

export { safeBlobKey, contentTypeFor };
export {
  planCoverFetch,
  fetchLocgCovers,
  stampCoverChecked,
  todayInShanghai,
  COVER_DEBT_WINDOW_DAYS,
} from "./cover-jobs";
export { syncMidtown } from "./midtown-jobs";
export { enrichLocgMetadata } from "./locg-metadata";
export { pickDailyReleased, dailyPickWeight, isReleasedCandidate, buildCharacterFeedback } from "./daily-pick";
export {
  startManhuaScheduler,
  loadSchedulerState,
  nextOccurrence,
  nextOccurrenceInZone,
  dateInTimeZone,
  scheduledTimePassedToday,
  shanghaiDate,
  sanitizeSchedulerMessage,
} from "./scheduler";
