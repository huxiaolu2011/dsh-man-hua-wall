// 「已收藏」按系列整合的归组回归（纯函数 client/src/favorite-series.ts）。
// Run with Node >= 24 (native TypeScript type stripping):
//   node tests/favorite-series.test.mjs
import assert from "node:assert/strict";
import {
  favoriteSeriesOf,
  groupByFavoriteSeries,
} from "../client/src/favorite-series.ts";

let passed = 0;
const check = (name, fn) => {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`FAIL  ${name}`);
    throw error;
  }
};

check("Nebula #1 (2nd Printing) and Nebula #3 share one series", () => {
  const reprint = favoriteSeriesOf({
    title: "Nebula #1 (2nd Printing)",
    series_preference: "nebula",
  });
  const third = favoriteSeriesOf({
    title: "Nebula #3",
    series_preference: "Nebula",
  });
  assert.deepEqual(reprint, { key: "nebula", name: "Nebula" });
  assert.deepEqual(third, reprint);
});

check("Vanguard #11 and #12 group by title even without a series preference", () => {
  const a = favoriteSeriesOf({ title: "Vanguard #11", series_preference: null });
  const b = favoriteSeriesOf({ title: "Vanguard #12", series_preference: null });
  assert.equal(a.name, "Vanguard");
  assert.equal(a.key, b.key);
});

check("other series stay separate and keep their display names", () => {
  for (const title of [
    "Deathstroke: The Terminator #11",
    "Friendly Neighborhood Mary Jane #3",
    "Starling #5",
  ]) {
    const series = favoriteSeriesOf({ title, series_preference: null });
    assert.ok(series.name.length > 0, title);
    assert.ok(!series.name.includes("#"), title);
    assert.ok(!series.name.includes("("), title);
  }
  assert.notEqual(
    favoriteSeriesOf({ title: "Vanguard #11" }).key,
    favoriteSeriesOf({ title: "Starling #5" }).key,
  );
});

check("a title without #issue falls back to series_preference, then title", () => {
  assert.deepEqual(
    favoriteSeriesOf({
      title: "Vanguard Vol. 1: All Anti, No Hero",
      series_preference: "Vanguard",
    }),
    { key: "vanguard", name: "Vanguard" },
  );
  assert.equal(
    favoriteSeriesOf({ title: "Nebula Secret Files", series_preference: null }).name,
    "Nebula Secret Files",
  );
});

check("grouping preserves the current sort inside a group and first-seen group order", () => {
  const sorted = [
    { title: "Nebula #3", series_preference: "Nebula" },
    { title: "Vanguard #11", series_preference: null },
    { title: "Nebula #1 (2nd Printing)", series_preference: "Nebula" },
    { title: "Vanguard #12", series_preference: null },
    { title: "Starling #5", series_preference: null },
  ];
  const groups = groupByFavoriteSeries(sorted);
  assert.deepEqual(
    groups.map((group) => group.name),
    ["Nebula", "Vanguard", "Starling"],
  );
  assert.deepEqual(
    groups[0].items.map((item) => item.title),
    ["Nebula #3", "Nebula #1 (2nd Printing)"],
  );
  assert.deepEqual(
    groups[1].items.map((item) => item.title),
    ["Vanguard #11", "Vanguard #12"],
  );
});

console.log(`\nALL PASS (${passed} checks)`);
