#!/usr/bin/env node
// 漫画推荐墙 · 今日提醒（只读、短输出）：已购到货/阅读、近 7 天 FOC 截止、
// 命中偏好的 Midtown 折扣。没有到期事项就只输出一行。
// 用法：node scripts/reminders.mjs [--today YYYY-MM-DD] [--json]
import { createRuntime } from "../dist/runtime.mjs";
import { daysBetween, focDeadline, isPreorderClosed } from "../client/src/release-window.ts";

const argv = process.argv.slice(2);
const argToday = argv.indexOf("--today");
function shanghaiToday() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const pick = (t) => parts.find((p) => p.type === t)?.value;
  return `${pick("year")}-${pick("month")}-${pick("day")}`;
}
const today = argToday >= 0 ? argv[argToday + 1] : shanghaiToday();
if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) throw new Error("bad or missing date");

const rt = await createRuntime({
  packageRoot: process.cwd(),
  dataDir: process.env.MANHUA_WALL_DATA_DIR || "C:/Users/ASUS/.dsh/man-hua-wall",
  log: () => {},
  warn: () => {},
});
const releases = await rt.runAction("list_releases", {});
const deals = await rt.runAction("list_midtown_deals", {});
rt.close();

const STAGE = {
  ordered: "待到货",
  arrived: "已到货",
  reading: "在读",
  read: "已读完",
};
const lines = [];

// 已购到货：近 7 天发售且未读完 / ordered 已发售仍未记到货。
for (const item of releases.items) {
  if (!item.variants.some((v) => v.purchased)) continue;
  const rec = item.purchase_record;
  const stage = rec?.stage ?? "ordered";
  const days = daysBetween(today, item.release_date);
  if (stage !== "read" && days >= 0 && days <= 7) {
    lines.push(`已购《${item.title}》${days === 0 ? "今天" : `${days} 天后`}发售（${item.release_date}）— 目前：${STAGE[stage] ?? stage}`);
  } else if (stage === "ordered" && days < 0 && days >= -21) {
    lines.push(`已购《${item.title}》已发售 ${-days} 天，状态仍是「待到货」— 到货后记得更新`);
  }
}

// 未来 7 天内 FOC 截止（还没截止的偏好新刊）。
for (const item of releases.items) {
  if (isPreorderClosed(item, today)) continue;
  const deadline = focDeadline(item.foc_date);
  if (!deadline) continue;
  const days = daysBetween(today, deadline);
  if (days < 0 || days > 7) continue;
  const marks = item.variants.filter((v) => v.want_preorder).map((v) => v.name);
  lines.push(`FOC 截止 ${deadline}（${days === 0 ? "今天" : `${days} 天后`}）：《${item.title}》${marks.length ? ` — 想预定：${marks.join("、")}` : ""}`);
}

// 命中偏好的中城折扣。今天没有命中就不硬报一个 50% 的 Image 折扣。
for (const deal of deals.deals ?? []) {
  if (!deal.preference_hit) continue;
  if (deal.discount_percent < 20) continue;
  lines.push(`中城 -${deal.discount_percent}%：${deal.title}（$${deal.sale_price.toFixed(2)}，命中 ${deal.preference_hits.join("、")}）${deal.product_url}`);
}

if (argv.includes("--json")) {
  console.log(JSON.stringify({ today, lines }, null, 2));
} else if (lines.length === 0) {
  console.log("今天无到期提醒。");
} else {
  console.log("**漫画推荐墙 · 今日提醒**");
  for (const line of lines) console.log(`- ${line}`);
}
