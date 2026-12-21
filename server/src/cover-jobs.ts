/**
 * LOCG cover debt channel (server side).
 *
 * The Python worker (server/scripts/locg_cover_fetch.py) discovers LOCG issue
 * URLs from the release-date page, maps Cover A/B/C... to S3 cover ids, then
 * downloads/compresses the covers. This module:
 *   - picks a bounded, idempotent debt batch from the existing calendar;
 *   - runs the worker and applies its manifest through add_release (covers
 *     only: all other variant fields are preserved by mergeVariants);
 *   - stamps cover_checked_at for rows that still lack a cover, so the next
 *     cadence (7 days, or 2 days near release) is respected.
 *
 * `normalizeSeedCoverStamps` is the one-time fix for data dirs seeded before
 * the debt channel existed: seeding stamped cover_checked_at on rows with no
 * real covers, which would hide the initial debt for a week.
 */
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const COVER_DEBT_WINDOW_DAYS = 60;
const COVER_RECHECK_DAYS = 7;
const COVER_RECHECK_NEAR_DAYS = 2;
const MAX_BATCH = 12;
const DEFAULT_LIMIT = 8;
const COVER_JOB_TIMEOUT_MS = 20 * 60 * 1000;
const COVER_LEDGER_FILE = "cover-debt-ledger.json";

export interface CoverPlanBook {
  title: string;
  release_date: string;
  publisher: string;
  source_name: string | null;
  source_url: string | null;
  starred: boolean;
  /** True when Cover A (or the first variant) still has no image. */
  main_missing: boolean;
  missing_variants: string[];
  target_variants: string[];
  cover_checked_at: string | null;
  locg_url: string | null;
}

export interface CoverPlan {
  today: string;
  limit: number;
  explicit_titles: boolean;
  replace_existing: boolean;
  main_only: boolean;
  due_count: number;
  variants_due: number;
  books: CoverPlanBook[];
  not_found: string[];
}

export interface CoverFetchArgs {
  titles?: string[] | string;
  limit?: number;
  replace_existing?: boolean;
  /** Only fetch the main (Cover A) variant. Auto mode is already main-first. */
  main_only?: boolean;
  dry_run?: boolean;
}

export function todayInShanghai(now = Date.now()): string {
  return new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function addDays(day: string, n: number): string {
  const d = new Date(day + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function diffDays(from: string, to: string): number {
  return Math.round(
    (Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86400000,
  );
}

function normTitle(value: unknown): string {
  return String(value ?? "").trim().toLowerCase();
}

/**
 * Throttle ledger for the cover debt channel. cover_checked_at in the DB is
 * still stamped for compatibility with refresh_calendar/UI, but this small
 * JSON ledger is authoritative for our plan: if some data migration or
 * startup normalization clears the column, a "checked, still missing"
 * decision is not forgotten (and a missing cover isn't retried every day).
 */
export function readCoverLedger(dataDir: string): Record<string, string> {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dataDir, COVER_LEDGER_FILE), "utf8"));
    const checked = raw?.checked;
    if (!checked || typeof checked !== "object") return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(checked)) {
      if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function writeCoverLedger(dataDir: string, checked: Record<string, string>): void {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, COVER_LEDGER_FILE),
      JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), checked }, null, 2) + "\n",
    );
  } catch {
    /* non-fatal */
  }
}

function parseTitles(value: CoverFetchArgs["titles"]): string[] {
  if (Array.isArray(value)) return value.map(String).map((s) => s.trim()).filter(Boolean);
  if (typeof value === "string") {
    return value
      .split(/[\n,;，；]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

/** Pure selection: plan is bounded (<=12), nearest/starred first, idempotent. */
export async function planCoverFetch(rt: any, args: CoverFetchArgs = {}): Promise<CoverPlan> {
  const today = todayInShanghai();
  const releases = await rt.runAction("list_releases", {});
  const rows: any[] = releases.items ?? [];
  const checked = new Map<string, string | null>();
  try {
    for (const row of rt.rawDb.prepare("SELECT title, cover_checked_at FROM releases").all()) {
      checked.set(normTitle(row.title), row.cover_checked_at ?? null);
    }
  } catch {
    /* older db: ignore */
  }
  const ledger = rt.paths?.dataDir ? readCoverLedger(rt.paths.dataDir) : {};
  const titles = parseTitles(args.titles);
  const explicit = titles.length > 0;
  const titleSet = new Set(titles.map(normTitle));
  const limitArg = Number(args.limit);
  const limit =
    Number.isFinite(limitArg) && limitArg > 0
      ? Math.min(MAX_BATCH, Math.max(1, Math.floor(limitArg)))
      : DEFAULT_LIMIT;
  const replaceExisting = args.replace_existing === true;
  const mainOnly = args.main_only === true;
  const candidates: CoverPlanBook[] = [];
  const notFound: string[] = [];

  for (const row of rows) {
    const rowKey = normTitle(row.title);
    if (explicit && !titleSet.has(rowKey)) continue;
    const variants: any[] = Array.isArray(row.variants) ? row.variants : [];
    const missing = variants
      .filter((v: any) => !v.cover_url && !v.cover_asset)
      .map((v: any) => String(v.name));
    const starred = variants.some((v: any) => v.want_preorder === true);
    const mainVariant =
      variants.find((v: any) => /^Cover\s+A\b/i.test(String(v.name))) ??
      variants[0];
    const mainName = mainVariant ? String(mainVariant.name) : null;
    const mainMissingNames =
      mainName && missing.includes(mainName) ? [mainName] : [];
    const mainMissing = mainMissingNames.length > 0;
    let checkedAt = checked.get(rowKey) ?? null;
    const ledgerDay = ledger[rowKey];
    if (ledgerDay && (!checkedAt || ledgerDay > checkedAt)) checkedAt = ledgerDay;

    if (!explicit) {
      if (!row.release_date || row.release_date < today) continue;
      const until = diffDays(today, row.release_date);
      if (until < 0 || until > COVER_DEBT_WINDOW_DAYS) continue;
      if (missing.length === 0) continue;
      // Main-only mode has nothing to do for books whose Cover A already exists.
      if (mainOnly && !mainMissing) continue;
      if (checkedAt) {
        const since = diffDays(checkedAt, today);
        const cadence = until <= 7 ? COVER_RECHECK_NEAR_DAYS : COVER_RECHECK_DAYS;
        if (since < cadence) continue;
      }
    }

    let target: string[];
    if (mainOnly) {
      // Main-only never spends time on B/C/D… even with replace_existing.
      target =
        mainName && (replaceExisting || mainMissing) ? [mainName] : [];
    } else if (replaceExisting) {
      target = variants.map((v: any) => String(v.name));
    } else if (!explicit && mainMissing) {
      // Calendar-cover-first: fill the visible main cover this round, then
      // let a later run (after the 7-day gate) fill the remaining variants.
      // Explicit title requests keep the old "all missing" behaviour.
      target = mainMissingNames;
    } else {
      target = missing;
    }
    if (target.length === 0) continue;
    candidates.push({
      title: row.title,
      release_date: row.release_date,
      publisher: row.publisher,
      source_name: row.source_name ?? null,
      source_url: row.source_url ?? null,
      starred,
      main_missing: mainMissing,
      missing_variants: missing,
      target_variants: target,
      cover_checked_at: checkedAt,
      locg_url: row.locg_url ?? null,
    });
  }

  if (explicit) {
    for (const t of titles) {
      if (!rows.some((r) => normTitle(r.title) === normTitle(t))) notFound.push(t);
    }
  }

  // Starred first, then nearest release. This matches the existing cover debt
  // priority and keeps the per-run batch bounded.
  candidates.sort(
    (a, b) =>
      Number(b.starred) - Number(a.starred) ||
      Number(b.main_missing) - Number(a.main_missing) ||
      a.release_date.localeCompare(b.release_date) ||
      a.title.localeCompare(b.title),
  );
  const dueCount = candidates.length;
  const books = candidates.slice(0, limit);
  return {
    today,
    limit,
    explicit_titles: explicit,
    replace_existing: replaceExisting,
    main_only: mainOnly,
    due_count: dueCount,
    variants_due: books.reduce((n, b) => n + b.target_variants.length, 0),
    books,
    not_found: notFound,
  };
}

export function stampCoverChecked(
  rt: any,
  titles: string[],
  day = todayInShanghai(),
): number {
  if (titles.length === 0) return 0;
  const stmt = rt.rawDb.prepare(
    "UPDATE releases SET cover_checked_at = ? WHERE lower(title) = lower(?)",
  );
  let changed = 0;
  for (const title of titles) {
    try {
      const result = stmt.run(day, title);
      changed += Number(result?.changes ?? 0);
    } catch {
      /* best-effort audit stamp */
    }
  }
  const dataDir = rt.paths?.dataDir;
  if (dataDir) {
    const ledger = readCoverLedger(dataDir);
    for (const title of titles) ledger[normTitle(title)] = day;
    writeCoverLedger(dataDir, ledger);
  }
  return changed;
}

export interface CoverFetchResult {
  ok: boolean;
  message: string;
  dry_run?: boolean;
  today: string;
  work_dir: string | null;
  planned: { books: number; variants: number; due_books: number };
  resolved_books: Array<{ title: string; locg_url: string | null; status: string }>;
  applied: Array<{ title: string; variant: string; bytes: number; cover_url: string | null }>;
  missing: Array<{ title: string; variant: string; note: string }>;
  apply_errors: Array<{ title: string; variant?: string; error: string }>;
  remaining_missing: Array<{ title: string; variants: string[] }>;
  stamped_titles: number;
  duration_ms: number;
  not_found: string[];
  note?: string;
}

/**
 * Run the LOCG worker for a bounded debt batch and write covers back through
 * add_release. Never touches want_preorder/read/want marks. A row that still
 * lacks covers after the batch is stamped today => 7 days (2 near release).
 */
export async function fetchLocgCovers(
  rt: any,
  packageRoot: string,
  args: CoverFetchArgs = {},
  log?: (...a: any[]) => void,
): Promise<CoverFetchResult> {
  const started = Date.now();
  const plan = await planCoverFetch(rt, args);
  const base: CoverFetchResult = {
    ok: true,
    message: "",
    today: plan.today,
    work_dir: null,
    planned: {
      books: plan.books.length,
      variants: plan.variants_due,
      due_books: plan.due_count,
    },
    resolved_books: [],
    applied: [],
    missing: [],
    apply_errors: [],
    remaining_missing: [],
    stamped_titles: 0,
    duration_ms: 0,
    not_found: plan.not_found,
  };
  if (args.dry_run) {
    return {
      ...base,
      dry_run: true,
      message:
        plan.books.length > 0
          ? `计划抓 ${plan.books.length} 本 / ${plan.variants_due} 张（到期 ${plan.due_count} 本）`
          : "没有需要抓的封面：都已有图，或还没到重试/欠账日期。",
      duration_ms: Date.now() - started,
    };
  }
  if (plan.books.length === 0) {
    return {
      ...base,
      message: plan.not_found.length
        ? `没有可抓的书；未找到标题：${plan.not_found.join("、")}`
        : "没有需要抓的封面：都已有图，或还没到重试/欠账日期。",
      duration_ms: Date.now() - started,
    };
  }

  const scriptPath = path.join(packageRoot, "server", "scripts", "locg_cover_fetch.py");
  if (!fs.existsSync(scriptPath)) throw new Error(`缺少 LOCG 抓图脚本: ${scriptPath}`);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const workDir = path.join(rt.paths.dataDir, "cover-jobs", stamp);
  const outDir = path.join(workDir, "out");
  fs.mkdirSync(outDir, { recursive: true });
  const planPath = path.join(workDir, "plan.json");
  fs.writeFileSync(
    planPath,
    JSON.stringify(
      {
        books: plan.books.map((b) => ({
          title: b.title,
          release_date: b.release_date,
          variants: b.target_variants,
          locg_url: b.locg_url,
        })),
      },
      null,
      2,
    ),
    "utf8",
  );

  const python =
    process.env.MANHUA_PYTHON || (process.platform === "win32" ? "python" : "python3");
  let stdout = "";
  let stderr = "";
  try {
    const result = await execFileAsync(
      python,
      [scriptPath, planPath, outDir, "--delay", "1.5"],
      {
        timeout: COVER_JOB_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: "utf-8" },
      },
    );
    stdout = String(result.stdout ?? "");
    stderr = String(result.stderr ?? "");
  } catch (error: any) {
    stdout = String(error?.stdout ?? "");
    stderr = String(error?.stderr ?? "");
    try {
      fs.writeFileSync(
        path.join(workDir, "job.log"),
        `STDOUT:\n${stdout}\n\nSTDERR:\n${stderr}\n\nERROR:\n${error?.message ?? error}\n`,
      );
    } catch {
      /* ignore */
    }
    const detail = (stderr || error?.message || String(error)).slice(-1500);
    throw new Error(`LOCG 抓图脚本失败（工作目录 ${workDir}）：${detail}`);
  }
  fs.writeFileSync(path.join(workDir, "job.log"), `STDOUT:\n${stdout}\n\nSTDERR:\n${stderr}\n`);

  let manifest: any;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(outDir, "manifest.json"), "utf8"));
  } catch (error: any) {
    throw new Error(`LOCG 脚本没有产生可读的 manifest.json：${error?.message ?? error}`);
  }

  const current = new Map<string, any>();
  for (const row of (await rt.runAction("list_releases", {})).items ?? []) {
    current.set(normTitle(row.title), row);
  }
  const resolvedBooks: CoverFetchResult["resolved_books"] = [];
  const applied: CoverFetchResult["applied"] = [];
  const missing: CoverFetchResult["missing"] = [];
  const applyErrors: CoverFetchResult["apply_errors"] = [];

  for (const bookRes of manifest.books ?? []) {
    resolvedBooks.push({
      title: bookRes.title,
      locg_url: bookRes.locg_url ?? null,
      status: bookRes.status ?? "missing",
    });
    const row = current.get(normTitle(bookRes.title));
    if (!row) {
      applyErrors.push({ title: bookRes.title, error: "写回时日历里找不到该条目（可能已过期被清理）" });
      continue;
    }
    for (const vr of bookRes.variants ?? []) {
      if (vr.status === "ok" && vr.file) {
        try {
          const file = path.join(outDir, path.basename(String(vr.file)));
          const bytes = fs.readFileSync(file);
          if (bytes.length < 1024 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
            throw new Error("封面文件不是有效 JPEG");
          }
          await rt.runAction("add_release", {
            title: row.title,
            publisher: row.publisher,
            release_date: row.release_date,
            source_name: "League of Comic Geeks",
            source_url: bookRes.locg_url || row.source_url || "https://leagueofcomicgeeks.com/",
            variants: [
              {
                name: vr.name,
                cover_base64: bytes.toString("base64"),
                cover_content_type: "image/jpeg",
              },
            ],
          });
          applied.push({
            title: row.title,
            variant: vr.name,
            bytes: bytes.length,
            cover_url: vr.cover_url ?? null,
          });
        } catch (error: any) {
          applyErrors.push({
            title: row.title,
            variant: vr.name,
            error: String(error?.message ?? error).slice(0, 500),
          });
        }
      } else if (vr.status === "ok") {
        applyErrors.push({ title: row.title, variant: vr.name, error: "manifest 标 ok 但没有 file" });
      } else {
        missing.push({
          title: row.title,
          variant: vr.name,
          note: vr.note || "missing",
        });
      }
    }
  }

  // Re-read after writeback: stamp rows that still lack covers. Rows where
  // add_release succeeded were already stamped by the action itself.
  const after = new Map<string, any>();
  for (const row of (await rt.runAction("list_releases", {})).items ?? []) {
    after.set(normTitle(row.title), row);
  }
  const remaining: Array<{ title: string; variants: string[] }> = [];
  const toStamp: string[] = [];
  for (const book of plan.books) {
    const row = after.get(normTitle(book.title));
    if (!row) continue;
    const left = (row.variants ?? [])
      .filter((v: any) => !v.cover_url && !v.cover_asset)
      .map((v: any) => String(v.name));
    if (left.length > 0) {
      remaining.push({ title: row.title, variants: left });
      toStamp.push(row.title);
    }
  }
  const stamped = stampCoverChecked(rt, toStamp, plan.today);

  const result: CoverFetchResult = {
    ...base,
    ok: applyErrors.length === 0,
    message:
      applyErrors.length > 0
        ? `抓图 ${applied.length} 张，但有 ${applyErrors.length} 张写回失败，详见 apply_errors`
        : applied.length > 0
          ? `已从 LOCG 补 ${applied.length} 张封面（${new Set(applied.map((a) => a.title)).size} 本）；仍缺 ${remaining.reduce((n, r) => n + r.variants.length, 0)} 张已记欠账`
          : `没有补到封面；${remaining.length} 本仍缺图，已按 7 天/临期 2 天节奏记欠账`,
    work_dir: workDir,
    resolved_books: resolvedBooks,
    applied,
    missing,
    apply_errors: applyErrors,
    remaining_missing: remaining,
    stamped_titles: stamped,
    duration_ms: Date.now() - started,
  };
  try {
    fs.writeFileSync(path.join(workDir, "result.json"), JSON.stringify(result, null, 2));
  } catch {
    /* ignore */
  }
  log?.(
    `LOCG 封面任务：${plan.books.length} 本 / ${plan.variants_due} 张，成功 ${applied.length}，仍缺 ${missing.length + applyErrors.length}；${workDir}`,
  );
  return result;
}

export { addDays };
