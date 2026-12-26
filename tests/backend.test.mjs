// Empty-first backend integration test. No fixture seed is required.
// Run with Node >= 24:  node tests/backend.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRuntime } from "../dist/runtime.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "manhua-wall-test-"));
let passed = 0;

function check(name, fn) {
  fn();
  passed += 1;
  console.log(`  ok  ${name}`);
}

const silent = () => {};
let rt = await createRuntime({ packageRoot: root, dataDir, log: silent, warn: silent });
const A = (name, args = {}) => rt.runAction(name, args);

console.log("[1] empty-first runtime");
check("30 actions registered; personal seed actions are gone", () => {
  assert.equal(Object.keys(rt.actions).length, 30);
  assert.ok(!Object.keys(rt.actions).some((name) => name.startsWith("seed_")));
});

const wall0 = await A("list_recommendations");
const prefs0 = await A("get_preferences");
const rel0 = await A("list_releases");
check("fresh install is empty and has valid empty stats", () => {
  assert.equal(wall0.items.length, 0);
  assert.equal(wall0.stats.total, 0);
  assert.equal(rel0.items.length, 0);
  assert.deepEqual(prefs0.dc, []);
  assert.deepEqual(prefs0.marvel, []);
  assert.deepEqual(prefs0.artists, []);
  assert.deepEqual(prefs0.series, []);
});

console.log("[2] preferences + recommendations");
await A("set_preferences", {
  dc: ["示例角色甲"],
  marvel: ["示例角色乙"],
  artists: ["示例画师"],
  series: ["示例系列"],
});
const prefs1 = await A("get_preferences");
check("preferences round-trip", () => {
  assert.deepEqual(prefs1.dc, ["示例角色甲"]);
  assert.deepEqual(prefs1.marvel, ["示例角色乙"]);
  assert.deepEqual(prefs1.artists, ["示例画师"]);
  assert.deepEqual(prefs1.series, ["示例系列"]);
  assert.ok(prefs1.known.dc.includes("示例角色甲"));
});

const added = await A("add_recommendation", {
  date: "2026-12-20",
  publisher: "DC",
  title_zh: "示例推荐",
  title_en: "Sample Pick",
  creators: "Writer A / Artist A",
  start_from: "从第一册读起。",
  synopsis: "用于验证数据流的示例简介。",
  reason: "用于验证数据流的示例推荐理由。",
  characters: ["示例角色甲"],
  art_style: "示例风格",
  artist: "示例画师",
});
const wall1 = await A("list_recommendations");
check("add_recommendation is visible with its marks set to none", () => {
  assert.equal(added.created, true);
  assert.equal(wall1.stats.total, 1);
  const item = wall1.items.find((x) => x.id === added.id);
  assert.equal(item.title_en, "Sample Pick");
  assert.equal(item.status, "none");
  assert.deepEqual(item.characters, ["示例角色甲"]);
});

await A("set_status", { id: added.id, status: "want" });
await A("set_status", { id: added.id, status: "skip" });
const wall2 = await A("list_recommendations");
check("want / skip marks persist and count separately", () => {
  const item = wall2.items.find((x) => x.id === added.id);
  assert.equal(item.status, "skip");
  assert.equal(wall2.stats.skipped, 1);
  assert.equal(wall2.stats.want, 0);
});

console.log("[3] releases + marks + purchase ledger");
await A("add_release", {
  title: "Sample Series #1",
  publisher: "Example Press",
  character: "示例角色甲",
  release_date: "2099-01-01",
  foc_date: "2098-12-21",
  kind: "单刊",
  price: 4.99,
  variants: [{ name: "Cover A" }, { name: "Cover B", price: 5.99 }],
  source_name: "Local test fixture",
  source_url: "https://example.com/sample-series-1",
});
let rels = await A("list_releases");
const book = rels.items.find((x) => x.title === "Sample Series #1");
check("add_release creates the calendar entry with variants", () => {
  assert.ok(book);
  assert.equal(book.variants.length, 2);
  assert.equal(book.variants[0].want_preorder, false);
  assert.equal(book.variants[0].purchased, false);
});

await A("set_variant_preorder", {
  title: book.title,
  release_date: book.release_date,
  variant_name: "Cover B",
  want_preorder: true,
});
await A("set_variant_purchased", {
  title: book.title,
  release_date: book.release_date,
  variant_name: "Cover A",
  purchased: true,
});
const afterPurchaseMark = (await A("list_releases")).items.find(
  (x) => x.title === "Sample Series #1",
);
check("purchased mark creates a ledger row with collectible defaults", () => {
  const record = afterPurchaseMark.purchase_record;
  assert.ok(record);
  assert.equal(record.quantity, 1);
  assert.equal(record.currency, "USD");
  assert.equal(record.grading_company, null);
  assert.equal(record.grade, null);
  assert.equal(record.signed_by, null);
});
await A("set_purchase_record", {
  title: book.title,
  release_date: book.release_date,
  stage: "reading",
  price: 4.99,
  channel: "local test",
  rating: 4,
  note: "sample record",
});
rels = await A("list_releases");
const after = rels.items.find((x) => x.title === "Sample Series #1");
check("preorder / purchased marks are independent", () => {
  assert.equal(after.variants.find((v) => v.name === "Cover B").want_preorder, true);
  assert.equal(after.variants.find((v) => v.name === "Cover B").purchased, false);
  assert.equal(after.variants.find((v) => v.name === "Cover A").purchased, true);
  assert.equal(after.variants.find((v) => v.name === "Cover A").want_preorder, false);
});
check("purchase record fields survive the round trip", () => {
  assert.equal(after.purchase_record.stage, "reading");
  assert.equal(after.purchase_record.rating, 4);
  assert.equal(after.purchase_record.channel, "local test");
  assert.equal(after.purchase_record.quantity, 1);
  assert.equal(after.purchase_record.currency, "USD");
});
let incompleteGradingRejected = false;
try {
  await A("set_purchase_record", {
    title: book.title,
    release_date: book.release_date,
    grading_company: "CGC",
  });
} catch (error) {
  incompleteGradingRejected = String(error).includes("评级");
}
check("incomplete grading is rejected before writing", () => {
  assert.equal(incompleteGradingRejected, true);
});
await A("set_purchase_record", {
  title: book.title,
  release_date: book.release_date,
  grading_company: "CGC",
  grade: 9.8,
  cert_number: "CERT-001",
  signed_by: "Sample Signer",
  signature_auth: "SS",
  condition_grade: "NM",
  storage_location: "Box A-1",
  quantity: 2,
  currency: "CNY",
});
rels = await A("list_releases");
const detailed = rels.items.find((x) => x.title === "Sample Series #1");
check("collectible details, quantity and currency survive round trip", () => {
  const record = detailed.purchase_record;
  assert.equal(record.grading_company, "CGC");
  assert.equal(record.grade, 9.8);
  assert.equal(record.cert_number, "CERT-001");
  assert.equal(record.signed_by, "Sample Signer");
  assert.equal(record.signature_auth, "SS");
  assert.equal(record.condition_grade, "NM");
  assert.equal(record.storage_location, "Box A-1");
  assert.equal(record.quantity, 2);
  assert.equal(record.currency, "CNY");
});
await A("set_purchase_record", {
  title: book.title,
  release_date: book.release_date,
  note: "note-only update",
});
rels = await A("list_releases");
const patched = rels.items.find((x) => x.title === "Sample Series #1");
check("omitted collectible fields keep their saved values", () => {
  const record = patched.purchase_record;
  assert.equal(record.note, "note-only update");
  assert.equal(record.grading_company, "CGC");
  assert.equal(record.grade, 9.8);
  assert.equal(record.signed_by, "Sample Signer");
  assert.equal(record.storage_location, "Box A-1");
  assert.equal(record.quantity, 2);
  assert.equal(record.currency, "CNY");
});
await A("set_purchase_record", {
  title: book.title,
  release_date: book.release_date,
  grading_company: null,
  grade: null,
  cert_number: null,
  signed_by: null,
  signature_auth: null,
});
rels = await A("list_releases");
const cleared = rels.items.find((x) => x.title === "Sample Series #1");
check("explicit nulls clear grading and signature groups", () => {
  const record = cleared.purchase_record;
  assert.equal(record.grading_company, null);
  assert.equal(record.grade, null);
  assert.equal(record.cert_number, null);
  assert.equal(record.signed_by, null);
  assert.equal(record.signature_auth, null);
  // 只清这两组，其他收藏细节与登记金额保留。
  assert.equal(record.condition_grade, "NM");
  assert.equal(record.storage_location, "Box A-1");
  assert.equal(record.quantity, 2);
  assert.equal(record.currency, "CNY");
});
await A("set_purchase_record", {
  title: book.title,
  release_date: book.release_date,
  grading_company: "CGC",
  grade: 9.8,
  cert_number: "CERT-001",
  signed_by: "Sample Signer",
  signature_auth: "SS",
});

console.log("[3a] manual collection add");
await A("add_release", {
  title: "Manual Old Collection #1",
  publisher: "Indie Press",
  release_date: "2020-01-01",
  kind: "单刊",
  source_name: "手动添加",
  source_url: "https://manual-entry.invalid/old-collection-1",
  manual: true,
  note: "my old collection item",
  variants: [{ name: "主封面", artist: "Test Artist" }],
});
await A("set_variant_purchased", {
  title: "Manual Old Collection #1",
  release_date: "2020-01-01",
  variant_name: "主封面",
  purchased: true,
});
rels = await A("list_releases");
const manualOld = rels.items.find((x) => x.title === "Manual Old Collection #1");
check("manual=true keeps a past-dated collection item and allows purchase", () => {
  assert.ok(manualOld);
  assert.equal(manualOld.variants.find((v) => v.name === "主封面").purchased, true);
  assert.ok(manualOld.purchase_record);
});
let manualDuplicateRejected = false;
try {
  await A("add_release", {
    title: "Manual Old Collection #1",
    publisher: "Changed Publisher",
    release_date: "2020-01-01",
    kind: "合订本",
    source_name: "手动添加",
    source_url: "https://manual-entry.invalid/duplicate",
    manual: true,
    note: "overwrite attempt",
  });
} catch (error) {
  manualDuplicateRejected = String(error).includes("已经在日历或已收藏");
}
check("manual duplicate is rejected instead of overwriting the ledger", () => {
  assert.equal(manualDuplicateRejected, true);
});
await A("add_release", {
  title: "Past Entry Without Manual Flag #1",
  publisher: "Indie Press",
  release_date: "2020-01-02",
  source_name: "test",
  source_url: "https://example.com/past-without-manual",
  character: "Superman",
});
rels = await A("list_releases");
check("past release entries without manual=true are still discarded", () => {
  assert.equal(rels.items.some((x) => x.title === "Past Entry Without Manual Flag #1"), false);
});

console.log("[3b] score criteria versions (market-only v3)");
const today = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
}).format(new Date());
const dimensions = {
  topic_buzz: { score: 10, basis: "test topic" },
  cover_artist: { score: 10, basis: "test artist" },
  cover_art: { score: 10, basis: "test art" },
  key_issue: { score: 10, basis: "test key" },
  series_heat: { score: 10, basis: "test heat" },
};
await A("add_release", {
  title: book.title,
  publisher: "Example Press",
  release_date: book.release_date,
  source_name: "Local test fixture",
  source_url: "https://example.com/sample-series-1",
  buzz_score: 42,
  buzz_basis: "test buzz basis",
  buzz_checked_at: today,
  appreciation_dimensions: dimensions,
  appreciation_basis: "test appreciation basis",
  appreciation_checked_at: today,
  variants: [
    { name: "Cover A", appreciation_score: 80, appreciation_basis: "test A" },
    { name: "Cover B", appreciation_score: 60, appreciation_basis: "test B" },
  ],
});
rels = await A("list_releases");
const scored = rels.items.find((x) => x.title === "Sample Series #1");
check("new buzz and appreciation scores are stamped with v3 criteria", () => {
  assert.equal(scored.buzz_score, 42);
  assert.equal(scored.buzz_criteria_version, 3);
  assert.equal(scored.appreciation_score, 50);
  assert.equal(scored.appreciation_criteria_version, 3);
  assert.equal(
    scored.variants.find((v) => v.name === "Cover A").appreciation_score,
    80,
  );
  assert.equal(
    scored.variants.find((v) => v.name === "Cover A")
      .appreciation_criteria_version,
    3,
  );
  assert.equal(scored.appreciation_pending, false);
});
const rawVariants = JSON.parse(
  rt.rawDb
    .prepare(
      "SELECT variants FROM releases WHERE lower(title) = lower(?) AND release_date = ?",
    )
    .get(book.title, book.release_date).variants,
);
for (const variant of rawVariants) {
  if (variant.appreciation) variant.appreciation.criteriaVersion = 2;
}
rt.rawDb
  .prepare(
    "UPDATE releases SET variants = ?, buzz_criteria_version = NULL, appreciation_criteria_version = NULL WHERE lower(title) = lower(?) AND release_date = ?",
  )
  .run(JSON.stringify(rawVariants), book.title, book.release_date);
rels = await A("list_releases");
const legacy = rels.items.find((x) => x.title === "Sample Series #1");
check("legacy v2 scores are hidden and enter the re-evaluation queue", () => {
  assert.equal(legacy.buzz_score, null);
  assert.equal(legacy.buzz_basis, null);
  assert.equal(legacy.buzz_checked_at, null);
  assert.equal(legacy.buzz_criteria_version, null);
  assert.equal(legacy.appreciation_score, null);
  assert.equal(legacy.appreciation_dimensions, null);
  assert.equal(legacy.appreciation_criteria_version, null);
  assert.equal(legacy.appreciation_pending, true);
  assert.equal(
    legacy.variants.find((v) => v.name === "Cover A").appreciation_score,
    null,
  );
});
await A("add_release", {
  title: book.title,
  publisher: "Example Press",
  release_date: book.release_date,
  source_name: "Local test fixture",
  source_url: "https://example.com/sample-series-1",
  note: "bookkeeping update",
});
rels = await A("list_releases");
const stillLegacy = rels.items.find((x) => x.title === "Sample Series #1");
check("a bookkeeping update does not launder legacy scores", () => {
  assert.equal(stillLegacy.buzz_criteria_version, null);
  assert.equal(stillLegacy.appreciation_criteria_version, null);
  assert.equal(stillLegacy.buzz_score, null);
  assert.equal(stillLegacy.appreciation_score, null);
  assert.equal(stillLegacy.appreciation_pending, true);
});
await A("set_appreciation_batch", {
  items: [
    {
      title: book.title,
      appreciation_dimensions: dimensions,
      appreciation_basis: "fresh v3 assessment",
      appreciation_checked_at: today,
      variants: [
        { name: "Cover A", appreciation_score: 80, appreciation_basis: "fresh A" },
        { name: "Cover B", appreciation_score: 60, appreciation_basis: "fresh B" },
      ],
    },
  ],
});
await A("add_release", {
  title: book.title,
  publisher: "Example Press",
  release_date: book.release_date,
  source_name: "Local test fixture",
  source_url: "https://example.com/sample-series-1",
  buzz_score: 44,
  buzz_basis: "fresh v3 buzz",
  buzz_checked_at: today,
});
rels = await A("list_releases");
const reevaluated = rels.items.find((x) => x.title === "Sample Series #1");
check("v3 rewrites make the scores visible again and clear pending", () => {
  assert.equal(reevaluated.buzz_score, 44);
  assert.equal(reevaluated.buzz_criteria_version, 3);
  assert.equal(reevaluated.appreciation_score, 50);
  assert.equal(reevaluated.appreciation_criteria_version, 3);
  assert.equal(reevaluated.appreciation_pending, false);
  assert.equal(
    reevaluated.variants.find((v) => v.name === "Cover A")
      .appreciation_criteria_version,
    3,
  );
});

console.log("[4] restart persistence");
rt.close();
rt = await createRuntime({ packageRoot: root, dataDir, log: silent, warn: silent });
const reopened = await rt.runAction("list_recommendations");
const reopenedBooks = await rt.runAction("list_releases");
check("reopening keeps recommendations, marks and the calendar", () => {
  assert.equal(reopened.items.length, 1);
  assert.equal(reopened.items[0].status, "skip");
  assert.equal(reopenedBooks.items.length, 2);
  const reopenedSample = reopenedBooks.items.find((x) => x.title === "Sample Series #1");
  const reopenedManual = reopenedBooks.items.find((x) => x.title === "Manual Old Collection #1");
  assert.ok(reopenedSample);
  assert.equal(reopenedSample.variants.find((v) => v.name === "Cover A").purchased, true);
  assert.equal(reopenedSample.purchase_record.grade, 9.8);
  assert.equal(reopenedSample.purchase_record.quantity, 2);
  assert.equal(reopenedSample.purchase_record.currency, "CNY");
  assert.equal(reopenedSample.buzz_criteria_version, 3);
  assert.equal(reopenedSample.appreciation_criteria_version, 3);
  assert.ok(reopenedManual);
  assert.equal(reopenedManual.variants.find((v) => v.name === "主封面").purchased, true);
});

rt.close();
fs.rmSync(dataDir, { recursive: true, force: true });
console.log(`\nALL PASS (${passed} checks)`);
