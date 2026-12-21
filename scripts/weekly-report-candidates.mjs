#!/usr/bin/env node
// 周报候选：只看「本周日实际截止」且还没截止的偏好新刊，输出紧凑 JSON。
// 用法（Node 24，可加 --today 2026-12-24 做日期试跑）：
//   node scripts/weekly-report-candidates.mjs
// 不联网、不写库；只把候选压缩到周报需要的字段，避免模型读整份 list_releases。
import { createRuntime } from "../dist/runtime.mjs";
import { daysBetween, focDeadline, isPreorderClosed } from "../client/src/release-window.ts";

const argToday = process.argv.indexOf("--today");
function shanghaiToday() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const pick = (type) => parts.find((p) => p.type === type)?.value;
  return `${pick("year")}-${pick("month")}-${pick("day")}`;
}
const today = argToday >= 0 ? process.argv[argToday + 1] : shanghaiToday();
if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) throw new Error("bad or missing date");

const addDays = (date, n) => new Date(Date.parse(date + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10);
const dow = new Date(today + "T00:00:00Z").getUTCDay();
// 周日=0；当天是周日就取当天，否则取接下来的那个周日。
const sunday = addDays(today, (7 - dow) % 7);

const dataDir = process.env.MANHUA_WALL_DATA_DIR || "C:/Users/ASUS/.dsh/man-hua-wall";
const rt = await createRuntime({ packageRoot: process.cwd(), dataDir, log: () => {}, warn: () => {} });
const r = await rt.runAction("list_releases", {});
rt.close();

const rows = (r.items ?? [])
  .filter((item) => focDeadline(item.foc_date) === sunday && !isPreorderClosed(item, today))
  .sort((a, b) => {
    const pref = (x) => 1 + (x.character || x.artist_preference || x.series_preference ? 1 : 0);
    const score = (x) => (x.buzz_score ?? 0) + (x.appreciation_score ?? 0) + pref(x) * 5;
    return score(b) - score(a) || a.title.localeCompare(b.title);
  })
  .map((item) => {
    const variants = (item.variants ?? [])
      .filter((v) => v.cover_url || v.cover_asset || v.want_preorder || v.appreciation_score !== null)
      .map((v) => ({
        name: v.name,
        price: v.price,
        kind: v.kind,
        want_preorder: Boolean(v.want_preorder),
        appreciation_score: v.appreciation_score ?? null,
        appreciation_label: v.appreciation_label ?? null,
        appreciation_basis: v.appreciation_basis ?? null,
      }));
    return {
      title: item.title,
      publisher: item.publisher,
      kind: item.kind,
      release_date: item.release_date,
      foc_date: item.foc_date,
      shop_deadline: sunday,
      days_left: daysBetween(today, sunday),
      character: item.character ?? null,
      artist_preference: item.artist_preference ?? null,
      series_preference: item.series_preference ?? null,
      price: item.price,
      buzz_score: item.buzz_score,
      buzz_label: item.buzz_label,
      buzz_basis: item.buzz_basis ? String(item.buzz_basis).slice(0, 260) : null,
      appreciation_score: item.appreciation_score,
      appreciation_label: item.appreciation_label,
      appreciation_basis: item.appreciation_basis
        ? String(item.appreciation_basis).slice(0, 260)
        : null,
      marked_variants: variants.filter((v) => v.want_preorder).map((v) => v.name),
      top_variants: variants
        .slice()
        .sort((a, b) => Number(b.want_preorder) - Number(a.want_preorder) || (b.appreciation_score ?? -1) - (a.appreciation_score ?? -1))
        .slice(0, 4),
    };
  });

console.log(JSON.stringify({ today, sunday, candidate_count: rows.length, candidates: rows }, null, 2));
