/**
 * Midtown Deals of the Day sync (server side).
 *
 * server/scripts/midtown_sync.py reads the public deal page + homepage promo
 * through the local system proxy and produces manifest.json + compressed
 * cover files. This module:
 *   - writes the verified deals via add_midtown_deal (idempotent on
 *     product_url + title; real product links, real prices, real expiry);
 *   - removes the old seed placeholder deals (product_url = homepage), which
 *     had no real links/prices, only after a successful live parse;
 *   - updates the site-wide promo banner via set_midtown_promo only when it
 *     differs from the current banner;
 *   - returns alert candidates for a future push worker (no push yet).
 *
 * Never marks a deal as expired without a successful parse. A cover failure
 * still writes the price row (cover optional), never blocks the sync.
 */
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SYNC_TIMEOUT_MS = 8 * 60 * 1000;
const PLACEHOLDER_URL = "https://www.midtowncomics.com/";

export interface MidtownSyncArgs {
  /** false = fetch/parse only, don't write DB (still uses live page). */
  dry_run?: boolean;
}

export interface MidtownSyncResult {
  ok: boolean;
  message: string;
  dry_run?: boolean;
  work_dir: string | null;
  found_date: string | null;
  expires_at: string | null;
  expiry_source?: string | null;
  stale?: boolean;
  parsed: number;
  applied: Array<{
    product_id: string;
    title: string;
    discount_percent: number;
    original_price: number;
    sale_price: number;
    product_url: string;
    has_cover: boolean;
    created: boolean;
    updated: boolean;
  }>;
  pruned_seed: number;
  promo: { updated: boolean; title: string; discount_percent: number | null; url: string } | null;
  active_deals: number;
  alerts: Array<{
    title: string;
    discount_percent: number;
    sale_price: number;
    product_url: string;
    preference_hit: boolean;
    reason: string;
  }>;
  errors: string[];
  apply_errors: Array<{ title: string; error: string }>;
  duration_ms: number;
  note?: string;
}

interface ParsedDeal {
  product_id: string;
  title: string;
  publisher: string;
  original_price: number;
  sale_price: number;
  discount_percent: number;
  product_url: string;
  cover_url?: string | null;
  cover_file?: string | null;
  cover_bytes?: number | null;
  cover_width?: number | null;
  cover_height?: number | null;
  cover_note?: string;
}

export async function syncMidtown(
  rt: any,
  packageRoot: string,
  args: MidtownSyncArgs = {},
  log?: (...a: any[]) => void,
): Promise<MidtownSyncResult> {
  const started = Date.now();
  const scriptPath = path.join(packageRoot, "server", "scripts", "midtown_sync.py");
  if (!fs.existsSync(scriptPath)) throw new Error(`缺少 Midtown 同步脚本: ${scriptPath}`);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const workDir = path.join(rt.paths.dataDir, "midtown-sync", stamp);
  fs.mkdirSync(workDir, { recursive: true });
  const python =
    process.env.MANHUA_PYTHON || (process.platform === "win32" ? "python" : "python3");

  let stdout = "";
  let stderr = "";
  try {
    const result = await execFileAsync(python, [scriptPath, workDir, "--delay", "1.5"], {
      timeout: SYNC_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: "utf-8" },
    });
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
    throw new Error(`Midtown 同步脚本失败（工作目录 ${workDir}）：${detail}`);
  }
  fs.writeFileSync(path.join(workDir, "job.log"), `STDOUT:\n${stdout}\n\nSTDERR:\n${stderr}\n`);

  let manifest: any;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(workDir, "manifest.json"), "utf8"));
  } catch (error: any) {
    throw new Error(`Midtown 脚本没有产生可读的 manifest.json：${error?.message ?? error}`);
  }
  const parsedDeals: ParsedDeal[] = Array.isArray(manifest.deals) ? manifest.deals : [];
  const scriptErrors: string[] = Array.isArray(manifest.errors) ? manifest.errors : [];
  if (parsedDeals.length === 0) {
    const message = `Midtown 页面没有解析到合格的 Deals of the Day：${scriptErrors.join("; ") || "页面为空/被拦/结构变化"}。没有写库，也没有删旧条目。`;
    const result: MidtownSyncResult = {
      ok: false,
      message,
      work_dir: workDir,
      found_date: manifest.found_date ?? null,
      expires_at: manifest.expires_at ?? null,
      expiry_source: manifest.expiry_source ?? null,
      stale: false,
      parsed: 0,
      applied: [],
      pruned_seed: 0,
      promo: null,
      active_deals: (await rt.runAction("list_midtown_deals", {})).stats.active,
      alerts: [],
      errors: scriptErrors,
      apply_errors: [],
      duration_ms: Date.now() - started,
    };
    try {
      fs.writeFileSync(path.join(workDir, "result.json"), JSON.stringify(result, null, 2));
    } catch {
      /* ignore */
    }
    return result;
  }

  const expiresAtMs = Date.parse(String(manifest.expires_at ?? ""));
  const staleBatch =
    manifest.stale === true || (Number.isFinite(expiresAtMs) && expiresAtMs <= started);
  if (staleBatch) {
    const message =
      `Midtown 页面仍是已过期批次（到期 ${manifest.expires_at ?? "未知"}），本轮未写库，也不会把旧折扣续成新一天；` +
      `等下一个重试时段（美东 00:35 / 01:05）。`;
    const result: MidtownSyncResult = {
      ok: false,
      stale: true,
      message,
      work_dir: workDir,
      found_date: manifest.found_date ?? null,
      expires_at: manifest.expires_at ?? null,
      expiry_source: manifest.expiry_source ?? null,
      parsed: parsedDeals.length,
      applied: [],
      pruned_seed: 0,
      promo: null,
      active_deals: (await rt.runAction("list_midtown_deals", {})).stats.active,
      alerts: [],
      errors: scriptErrors,
      apply_errors: [],
      duration_ms: Date.now() - started,
    };
    try {
      fs.writeFileSync(path.join(workDir, "result.json"), JSON.stringify(result, null, 2));
    } catch {
      /* ignore */
    }
    return result;
  }

  if (args.dry_run) {
    return {
      ok: true,
      dry_run: true,
      message: `试运行：解析到 ${parsedDeals.length} 条 >10% 的折扣，未写库。`,
      work_dir: workDir,
      found_date: manifest.found_date ?? null,
      expires_at: manifest.expires_at ?? null,
      expiry_source: manifest.expiry_source ?? null,
      stale: false,
      parsed: parsedDeals.length,
      applied: [],
      pruned_seed: 0,
      promo: null,
      active_deals: (await rt.runAction("list_midtown_deals", {})).stats.active,
      alerts: [],
      errors: scriptErrors,
      apply_errors: [],
      duration_ms: Date.now() - started,
    };
  }

  const applied: MidtownSyncResult["applied"] = [];
  const applyErrors: Array<{ title: string; error: string }> = [];
  for (const d of parsedDeals) {
    let coverBase64: string | undefined;
    if (d.cover_file) {
      try {
        const file = path.join(workDir, path.basename(String(d.cover_file)));
        const bytes = fs.readFileSync(file);
        if (bytes.length < 1024 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
          throw new Error("封面不是有效 JPEG");
        }
        coverBase64 = bytes.toString("base64");
      } catch (error: any) {
        d.cover_note = `cover not written: ${String(error?.message ?? error).slice(0, 200)}`;
      }
    }
    try {
      const res = await rt.runAction("add_midtown_deal", {
        title: d.title,
        publisher: d.publisher || "Other",
        original_price: d.original_price,
        sale_price: d.sale_price,
        product_url: d.product_url,
        found_date: manifest.found_date,
        expires_at: manifest.expires_at,
        ...(coverBase64
          ? { cover_base64: coverBase64, cover_content_type: "image/jpeg" }
          : {}),
      });
      applied.push({
        product_id: d.product_id,
        title: d.title,
        discount_percent: res.discount_percent,
        original_price: d.original_price,
        sale_price: d.sale_price,
        product_url: d.product_url,
        has_cover: Boolean(coverBase64),
        created: res.created === true,
        updated: res.updated === true,
      });
    } catch (error: any) {
      applyErrors.push({ title: d.title, error: String(error?.message ?? error).slice(0, 500) });
    }
  }

  // Remove only the legacy seed placeholder deals after a successful live
  // parse. Real deals from earlier days expire naturally via expires_at.
  let prunedSeed = 0;
  const afterApply = await rt.runAction("list_midtown_deals", {});
  const pruneErrors: Array<{ title: string; error: string }> = [];
  if (applied.length > 0) {
    for (const old of afterApply.deals ?? []) {
      if (old.product_url !== PLACEHOLDER_URL) continue;
      try {
        const res = await rt.runAction("add_midtown_deal", {
          title: old.title,
          publisher: old.publisher_label || "Other",
          original_price: old.original_price,
          sale_price: old.sale_price,
          product_url: old.product_url,
          found_date: old.found_date || manifest.found_date,
          status: "expired",
        });
        if (res.deleted) prunedSeed += 1;
      } catch (error: any) {
        pruneErrors.push({ title: old.title, error: String(error?.message ?? error).slice(0, 300) });
      }
    }
  }

  // Promo: only insert a new banner row when the current one differs.
  let promoResult: MidtownSyncResult["promo"] = null;
  const parsedPromo = manifest.promo;
  if (parsedPromo && parsedPromo.title && parsedPromo.url) {
    const nowAfter = await rt.runAction("list_midtown_deals", {});
    const cur = nowAfter.promo;
    const same =
      cur &&
      cur.title === parsedPromo.title &&
      cur.url === parsedPromo.url &&
      (cur.discount_percent ?? null) === (parsedPromo.discount_percent ?? null);
    if (!same) {
      try {
        await rt.runAction("set_midtown_promo", {
          title: parsedPromo.title,
          subtitle: parsedPromo.subtitle || undefined,
          discount_percent: parsedPromo.discount_percent ?? undefined,
          url: parsedPromo.url,
          found_date: parsedPromo.found_date || manifest.found_date,
        });
        promoResult = {
          updated: true,
          title: parsedPromo.title,
          discount_percent: parsedPromo.discount_percent ?? null,
          url: parsedPromo.url,
        };
      } catch (error: any) {
        scriptErrors.push(`promo write failed: ${String(error?.message ?? error).slice(0, 300)}`);
      }
    } else {
      promoResult = {
        updated: false,
        title: parsedPromo.title,
        discount_percent: parsedPromo.discount_percent ?? null,
        url: parsedPromo.url,
      };
    }
  }

  const finalList = await rt.runAction("list_midtown_deals", {});
  // The promo banner is a "replace current banner" singleton. The action
  // inserts a new row (so the latest id wins); drop superseded banner rows
  // once we have confirmed the current one, otherwise one row would remain
  // per changed sale forever.
  if (promoResult) {
    try {
      rt.rawDb
        .prepare("DELETE FROM midtown_promos WHERE id <> (SELECT MAX(id) FROM midtown_promos)")
        .run();
    } catch {
      /* non-fatal housekeeping */
    }
  }
  const alerts = (finalList.deals ?? [])
    .filter((d: any) => d.discount_percent >= 40 || (d.preference_hit && d.discount_percent >= 25))
    .slice(0, 5)
    .map((d: any) => ({
      title: d.title,
      discount_percent: d.discount_percent,
      sale_price: d.sale_price,
      product_url: d.product_url,
      preference_hit: Boolean(d.preference_hit),
      reason:
        d.discount_percent >= 40
          ? `DC/Marvel 折扣 ${d.discount_percent}% ≥ 40%`
          : `命中偏好且折扣 ${d.discount_percent}% ≥ 25%`,
    }));

  const result: MidtownSyncResult = {
    ok: applyErrors.length === 0 && pruneErrors.length === 0,
    message:
      applyErrors.length === 0
        ? `Midtown 同步完成：${applied.length} 条真实折扣（${manifest.found_date} 有效至 ${manifest.expires_at}）；清理旧种子占位 ${prunedSeed} 条；当前在售 ${finalList.stats.active} 条。${alerts.length ? `有 ${alerts.length} 条达到提醒线（尚未推送）。` : "无达到提醒线的折扣。"} `
        : `写入 ${applied.length} 条，有 ${applyErrors.length} 条失败，详见 apply_errors`,
    work_dir: workDir,
    found_date: manifest.found_date ?? null,
    expires_at: manifest.expires_at ?? null,
    expiry_source: manifest.expiry_source ?? null,
    stale: false,
    parsed: parsedDeals.length,
    applied,
    pruned_seed: prunedSeed,
    promo: promoResult,
    active_deals: finalList.stats.active,
    alerts,
    errors: scriptErrors,
    apply_errors: [...applyErrors, ...pruneErrors],
    duration_ms: Date.now() - started,
  };
  try {
    fs.writeFileSync(path.join(workDir, "result.json"), JSON.stringify(result, null, 2));
  } catch {
    /* ignore */
  }
  log?.(
    `Midtown 同步：${applied.length} 条，清理种子 ${prunedSeed}，在售 ${finalList.stats.active}；${workDir}`,
  );
  return result;
}

export { PLACEHOLDER_URL };
