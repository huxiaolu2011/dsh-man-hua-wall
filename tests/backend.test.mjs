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
});

console.log("[4] restart persistence");
rt.close();
rt = await createRuntime({ packageRoot: root, dataDir, log: silent, warn: silent });
const reopened = await rt.runAction("list_recommendations");
const reopenedBooks = await rt.runAction("list_releases");
check("reopening keeps recommendations, marks and the calendar", () => {
  assert.equal(reopened.items.length, 1);
  assert.equal(reopened.items[0].status, "skip");
  assert.equal(reopenedBooks.items.length, 1);
  assert.equal(reopenedBooks.items[0].variants.find((v) => v.name === "Cover A").purchased, true);
});

rt.close();
fs.rmSync(dataDir, { recursive: true, force: true });
console.log(`\nALL PASS (${passed} checks)`);
