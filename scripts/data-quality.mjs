#!/usr/bin/env node
// 漫画推荐墙 · 数据体检（只读，零模型）。
// 用法：node scripts/data-quality.mjs [--json]
// 检查：推荐预览/封面、新刊主封面/变体封面缺口、高价期刊封面与来源是否只剩首页。
import { createRuntime } from "../dist/runtime.mjs";

const asJson = process.argv.includes("--json");
const rt = await createRuntime({
  packageRoot: process.cwd(),
  dataDir: process.env.MANHUA_WALL_DATA_DIR || "C:/Users/ASUS/.dsh/man-hua-wall",
  log: () => {},
  warn: () => {},
});
const [rec, rel, keys, hot] = await Promise.all([
  rt.runAction("list_recommendations", {}),
  rt.runAction("list_releases", {}),
  rt.runAction("list_series_key_issues", {}),
  rt.runAction("list_hot_comics", {}),
]);
rt.close();

const hasCover = (v) => Boolean(v?.cover_url || v?.cover_asset);
const isGenericSource = (url) => {
  try {
    const u = new URL(url);
    return u.pathname === "/" || u.pathname === "";
  } catch {
    return true;
  }
};
const mainVariant = (item) =>
  item.variants?.find(
    (v) => v.name.trim().toLowerCase() === "cover a" || v.kind === "主封面",
  );

const recMissingPreview = rec.items.filter((x) => x.preview_images.length < 2);
const recMissingCover = rec.items.filter((x) => !x.cover_url && !x.cover_asset);
const missingMainTitles = rel.items
  .filter((item) => {
    const main = mainVariant(item);
    return main ? !hasCover(main) : false;
  })
  .map((item) => item.title);
const missingVariantCount = rel.items.reduce(
  (sum, item) => sum + item.variants.filter((v) => !hasCover(v)).length,
  0,
);
const keyMissingCover = keys.items.filter((x) => !x.cover_url && !x.cover_asset);
const keyGenericSource = keys.items.filter((x) => isGenericSource(x.source_url));
const hotGenericSource = hot.items.filter((x) => isGenericSource(x.source_url));

const result = {
  ok: recMissingPreview.length === 0 && recMissingCover.length === 0 && keyMissingCover.length === 0,
  recommendations: rec.items.length,
  recommendation_missing_cover: recMissingCover.length,
  recommendation_missing_preview: recMissingPreview.length,
  recommendation_missing_preview_titles: recMissingPreview.map((x) => x.title_zh),
  releases: rel.items.length,
  missing_main_cover: missingMainTitles.length,
  missing_main_cover_titles: missingMainTitles,
  missing_variant_cover: missingVariantCount,
  series_key_issues: keys.items.length,
  series_key_missing_cover: keyMissingCover.length,
  series_key_missing_cover_titles: keyMissingCover.map((x) => x.title),
  series_key_generic_source: keyGenericSource.length,
  series_key_generic_source_titles: keyGenericSource.map((x) => x.title),
  hot_comics: hot.items.length,
  hot_generic_source: hotGenericSource.length,
};

if (asJson) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log(`数据体检 · ${new Date().toISOString().slice(0, 10)}`);
  console.log(`推荐 ${result.recommendations} 本：缺封面 ${result.recommendation_missing_cover}，预览不足 2 张 ${result.recommendation_missing_preview}`);
  console.log(`新刊 ${result.releases} 本：缺主封面 ${result.missing_main_cover} 本，缺变体图 ${result.missing_variant_cover} 张`);
  console.log(`高价期刊 ${result.series_key_issues} 条：缺封面 ${result.series_key_missing_cover}，来源仅首页 ${result.series_key_generic_source}`);
  console.log(`热炒 ${result.hot_comics} 条：来源仅首页 ${result.hot_generic_source}`);
  if (!result.ok) console.log("⚠ 有封面/预览缺口，优先重抓缺主封面的新刊。");
}
if (process.argv.includes("--fail-on-issues") && !result.ok) process.exitCode = 1;
