/**
 * LOCG metadata enrichment for upcoming issues.
 *
 * The appreciation fast channel is intentionally database-only; its biggest
 * observed gap was missing variant artists / creators. locg_metadata_fetch.py
 * reads the public LOCG issue pages (same system-proxy path as covers) and
 * returns Cover Artist credits, per-variant artists and Writer/Artist roles.
 *
 * This module fills ONLY empty fields directly in the releases row:
 *   - variant.artist when empty
 *   - creators when empty (formatted "Writer（编剧）/ Artist（内页）")
 * It deliberately does NOT go through add_release because that action treats
 * any variant-artist write as "covers checked" (coverCheckedAt/verifiedAt
 * = today). Enrichment is metadata-only and must not move cover-debt gates
 * or touch cover bytes, prices, marks, buzz or appreciation.
 */
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const TIMEOUT_MS = 20 * 60 * 1000;
const MAX_BATCH = 12;
const DEFAULT_LIMIT = 8;

export interface LocgMetadataArgs {
  titles?: string[] | string;
  limit?: number;
  dry_run?: boolean;
}

function normTitle(value: unknown): string {
  return String(value ?? "").trim().toLowerCase();
}

function parseTitles(value: LocgMetadataArgs["titles"]): string[] {
  if (Array.isArray(value)) return value.map((x) => String(x).trim()).filter(Boolean);
  if (typeof value === "string") {
    return value.split(/[\n,;，；]+/).map((x) => x.trim()).filter(Boolean);
  }
  return [];
}

function variantLabel(name: string): string | null {
  const m = /^\s*Cover\s+([A-Z0-9]+)\b/i.exec(name);
  return m ? m[1].toUpperCase() : null;
}

export interface LocgMetadataResult {
  ok: boolean;
  dry_run?: boolean;
  message: string;
  work_dir: string | null;
  planned: number;
  applied_books: Array<{
    title: string;
    locg_url: string | null;
    artists_added: number;
    artists: Record<string, string>;
    creators_set: string | null;
  }>;
  artists_added: number;
  creators_set: number;
  missing_metadata: Array<{ title: string; note: string }>;
  not_found: string[];
  errors: string[];
  duration_ms: number;
}

export async function enrichLocgMetadata(
  rt: any,
  packageRoot: string,
  args: LocgMetadataArgs = {},
  log?: (...a: any[]) => void,
): Promise<LocgMetadataResult> {
  const started = Date.now();
  const rel = await rt.runAction("list_releases", {});
  const allRows: any[] = rel.items ?? [];
  const explicit = parseTitles(args.titles);
  const titleSet = new Set(explicit.map(normTitle));
  const notFound: string[] = [];
  if (explicit.length) {
    for (const t of explicit) {
      if (!allRows.some((r) => normTitle(r.title) === normTitle(t))) notFound.push(t);
    }
  }
  const limitArg = Number(args.limit);
  const limit =
    Number.isFinite(limitArg) && limitArg > 0
      ? Math.min(MAX_BATCH, Math.max(1, Math.floor(limitArg)))
      : DEFAULT_LIMIT;
  let targets = explicit.length
    ? allRows.filter((r) => titleSet.has(normTitle(r.title)))
    : allRows.filter((r) => {
        const missingArtist = (r.variants ?? []).some((v: any) => !String(v.artist ?? "").trim());
        return missingArtist || !String(r.creators ?? "").trim();
      });
  // nearest release first; explicit order is respected separately below.
  if (!explicit.length) targets.sort((a, b) => String(a.release_date).localeCompare(String(b.release_date)));
  targets = targets.slice(0, limit);
  const base: LocgMetadataResult = {
    ok: true,
    message: "",
    work_dir: null,
    planned: targets.length,
    applied_books: [],
    artists_added: 0,
    creators_set: 0,
    missing_metadata: [],
    not_found: notFound,
    errors: [],
    duration_ms: 0,
  };
  if (targets.length === 0) {
    return {
      ...base,
      message: notFound.length
        ? `没有可补元数据的书；未找到：${notFound.join("、")}`
        : "没有需要补画师/创作者的条目。",
      duration_ms: Date.now() - started,
    };
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const workDir = path.join(rt.paths.dataDir, "locg-metadata", stamp);
  fs.mkdirSync(workDir, { recursive: true });
  const planPath = path.join(workDir, "plan.json");
  const planBooks = targets.map((r) => ({
    title: r.title,
    release_date: r.release_date,
    locg_url: /leagueofcomicgeeks\.com\/comic\/\d+/.test(String(r.source_url ?? ""))
      ? r.source_url
      : /^\d+$/.test(String(r.locg_id ?? "").trim())
        ? `https://leagueofcomicgeeks.com/comic/${String(r.locg_id).trim()}`
        : null,
  }));
  fs.writeFileSync(planPath, JSON.stringify({ books: planBooks }, null, 2), "utf8");
  if (args.dry_run) {
    return {
      ...base,
      dry_run: true,
      work_dir: workDir,
      message: `计划为 ${planBooks.length} 本补 LOCG 元数据（未抓取、未写库）`,
      duration_ms: Date.now() - started,
    };
  }
  const scriptPath = path.join(packageRoot, "server", "scripts", "locg_metadata_fetch.py");
  if (!fs.existsSync(scriptPath)) throw new Error(`缺少 LOCG 元数据脚本: ${scriptPath}`);
  const python =
    process.env.MANHUA_PYTHON || (process.platform === "win32" ? "python" : "python3");
  let stdout = "";
  let stderr = "";
  try {
    const r = await execFileAsync(python, [scriptPath, planPath, workDir, "--delay", "1.5"], {
      timeout: TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: "utf-8" },
    });
    stdout = String(r.stdout ?? "");
    stderr = String(r.stderr ?? "");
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
    throw new Error(
      `LOCG 元数据脚本失败（工作目录 ${workDir}）：${(stderr || error?.message || String(error)).slice(-1200)}`,
    );
  }
  fs.writeFileSync(path.join(workDir, "job.log"), `STDOUT:\n${stdout}\n\nSTDERR:\n${stderr}\n`);
  let manifest: any;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(workDir, "manifest.json"), "utf8"));
  } catch (error: any) {
    throw new Error(`LOCG 元数据脚本没有可读 manifest.json：${error?.message ?? error}`);
  }

  const rawRows: any[] = rt.rawDb
    .prepare("SELECT id, title, variants, creators FROM releases")
    .all();
  const rawByTitle = new Map<string, any>(rawRows.map((r) => [normTitle(r.title), r]));
  const appliedBooks: LocgMetadataResult["applied_books"] = [];
  const missingMetadata: LocgMetadataResult["missing_metadata"] = [];
  const errors: string[] = [];
  let totalArtists = 0;
  let totalCreators = 0;

  for (const b of manifest.books ?? []) {
    const raw = rawByTitle.get(normTitle(b.title));
    if (!raw) {
      errors.push(`${b.title}: 写回时日历里找不到该条目`);
      continue;
    }
    if (b.status !== "ok") {
      missingMetadata.push({ title: b.title, note: b.note || "无可用元数据" });
      continue;
    }
    let variants: any[] = [];
    try {
      variants = JSON.parse(raw.variants || "[]");
    } catch {
      variants = [];
    }
    const artistsAdded: Record<string, string> = {};
    for (const v of variants) {
      if (String(v.artist ?? "").trim()) continue;
      const label = variantLabel(String(v.name));
      if (!label) continue;
      const artist = b.variant_artists?.[label];
      if (artist && String(artist).trim()) {
        v.artist = String(artist).trim();
        artistsAdded[label] = v.artist;
      }
    }
    let newCreators: string | null = null;
    if (!String(raw.creators ?? "").trim()) {
      const parts: string[] = [];
      if (b.writers?.length) parts.push(`${b.writers.join(" / ")}（编剧）`);
      if (b.artists?.length) parts.push(`${b.artists.join(" / ")}（内页）`);
      if (parts.length) newCreators = parts.join(" / ");
    }
    const nArtists = Object.keys(artistsAdded).length;
    if (nArtists > 0 || newCreators) {
      try {
        rt.rawDb
          .prepare("UPDATE releases SET variants = ?, creators = ?, updated_at = ? WHERE id = ?")
          .run(
            JSON.stringify(variants),
            newCreators ?? raw.creators ?? null,
            Date.now(),
            raw.id,
          );
      } catch (error: any) {
        errors.push(`${b.title}: 写库失败 ${String(error?.message ?? error).slice(0, 200)}`);
        continue;
      }
    }
    totalArtists += nArtists;
    if (newCreators) totalCreators += 1;
    appliedBooks.push({
      title: b.title,
      locg_url: b.locg_url ?? null,
      artists_added: nArtists,
      artists: artistsAdded,
      creators_set: newCreators,
    });
  }

  const result: LocgMetadataResult = {
    ...base,
    ok: errors.length === 0,
    message: `LOCG 元数据：${appliedBooks.length} 本，补 ${totalArtists} 个变体画师、${totalCreators} 条 creators；未找到/无数据 ${missingMetadata.length} 本。未改封面/标记/升值/核查时间。`,
    work_dir: workDir,
    applied_books: appliedBooks,
    artists_added: totalArtists,
    creators_set: totalCreators,
    missing_metadata: missingMetadata,
    errors,
    duration_ms: Date.now() - started,
  };
  try {
    fs.writeFileSync(path.join(workDir, "result.json"), JSON.stringify(result, null, 2));
  } catch {
    /* ignore */
  }
  log?.(`LOCG 元数据：${appliedBooks.length} 本，画师 ${totalArtists}，creators ${totalCreators}`);
  return result;
}
