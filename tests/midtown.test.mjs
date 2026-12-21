// Offline parser regression for the Midtown sync worker.
// Uses two small HTML fixtures captured from the live pages on 2026-12-21.
// Run with Node 24:  node tests/midtown.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = path.join(root, "tests", "fixtures");
const outDir = path.join(root, "tests", ".tmp-midtown");
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
const homeFixture = path.join(fixtures, "midtown-home.html");
const dealHtml = fs.readFileSync(path.join(fixtures, "midtown-deal.html"), "utf8");
const futureDealFixture = path.join(outDir, "deal-future.html");
fs.writeFileSync(
  futureDealFixture,
  dealHtml.replace('TargetDate = "12/20/2026 11:59 PM"', 'TargetDate = "12/31/2099 11:59 PM"'),
);
const staleDealFixture = path.join(outDir, "deal-stale.html");
fs.writeFileSync(
  staleDealFixture,
  dealHtml.replace('TargetDate = "12/20/2026 11:59 PM"', 'TargetDate = "01/01/2001 11:59 PM"'),
);

const python = process.env.MANHUA_PYTHON || (process.platform === "win32" ? "python" : "python3");
const script = path.join(root, "server", "scripts", "midtown_sync.py");
const runFixture = (dir, dealFixture) => {
  fs.mkdirSync(dir, { recursive: true });
  const result = spawnSync(
    python,
    [script, dir, "--deal-html", dealFixture, "--home-html", homeFixture, "--no-covers"],
    { encoding: "utf8", env: { ...process.env, PYTHONIOENCODING: "utf-8" }, timeout: 60000 },
  );
  if (result.status !== 0) {
    console.error(result.stdout, result.stderr);
    throw new Error(`midtown_sync.py exited ${result.status}`);
  }
  return JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
};
const manifest = runFixture(outDir, futureDealFixture);

let passed = 0;
const check = (name, fn) => {
  fn();
  passed += 1;
  console.log(`  ok  ${name}`);
};

check("four Deals of the Day cards parsed with normalized titles", () => {
  assert.equal(manifest.deals.length, 4);
  assert.ok(manifest.errors.length === 0, manifest.errors.join("; "));
  const ids = manifest.deals.map((d) => d.product_id).sort();
  assert.deepEqual(ids, ["2128327", "2128328", "2209644", "2218028"]);
  for (const d of manifest.deals) {
    assert.ok(!d.title.includes("# "), d.title);
    assert.match(d.title, /Edge Of Spider-Verse/);
    assert.equal(d.publisher, "Marvel");
  }
});

check("prices are from the page and discounts computed (50%, >10% filter)", () => {
  const byId = Object.fromEntries(manifest.deals.map((d) => [d.product_id, d]));
  assert.equal(byId["2218028"].original_price, 25.51);
  assert.equal(byId["2218028"].sale_price, 12.76);
  assert.equal(byId["2218028"].discount_percent, 50);
  assert.equal(byId["2128327"].original_price, 10.51);
  assert.equal(byId["2128327"].sale_price, 5.26);
  for (const d of manifest.deals) {
    assert.ok(d.discount_percent > 10);
    assert.ok(d.sale_price < d.original_price);
  }
});

check("real product links (not the homepage placeholder) and real cover URLs", () => {
  for (const d of manifest.deals) {
    assert.equal(d.product_url, `https://www.midtowncomics.com/product/${d.product_id}`);
    assert.notEqual(d.product_url, "https://www.midtowncomics.com/");
    assert.equal(d.cover_url, `https://www.midtowncomics.com/images/PRODUCT/XL/${d.product_id}_xl.jpg`);
    assert.equal(d.fallback_cover_url, `https://www.midtowncomics.com/images/PRODUCT/ful/${d.product_id}_ful.jpg`);
  }
});

check("deal expiry comes from the page TargetDate (not the local clock), expressed with +08 offset", () => {
  assert.equal(manifest.expiry_source, "page_target_date");
  assert.equal(manifest.expires_at, "2100-01-01T12:59:59+08:00");
  assert.equal(manifest.deal_date, "2099-12-31");
  assert.equal(manifest.stale, false);
  assert.match(manifest.found_date, /^\d{4}-\d{2}-\d{2}$/);
});

check("homepage promo banner parsed from the real alt/href", () => {
  assert.ok(manifest.promo);
  assert.equal(manifest.promo.title, "Holiday Blowout Sale");
  assert.equal(manifest.promo.discount_percent, 75);
  assert.equal(manifest.promo.subtitle, "Up to 75% Off Everything Online");
  assert.equal(manifest.promo.url, "https://www.midtowncomics.com/search?q=cdw_dec16sale");
});

const staleManifest = runFixture(path.join(outDir, "stale"), staleDealFixture);
check("an expired TargetDate marks the batch stale and skips deals/promo (no write-back)", () => {
  assert.equal(staleManifest.stale, true);
  assert.equal(staleManifest.expires_at, "2001-01-02T12:59:59+08:00");
  assert.equal(staleManifest.deals.length, 0);
  assert.equal(staleManifest.promo, null);
  assert.ok(staleManifest.errors.some((e) => e.includes("expired batch")));
});

fs.rmSync(outDir, { recursive: true, force: true });
console.log(`\nALL PASS (${passed} checks)`);
