// 每日推荐选书规则：仅已发售、按日加权随机、角色偏好加权。
// Run with Node 24:  node tests/daily-pick.test.mjs
import assert from "node:assert/strict";
import { buildCharacterFeedback, dailyPickWeight, isReleasedCandidate, pickDailyReleased } from "../dist/runtime.mjs";

let passed = 0;
const check = (name, fn) => {
  fn();
  passed += 1;
  console.log(`  ok  ${name}`);
};

const pool = [
  { id: "hero-a", title: "Sample Hero #20", releaseDate: "2026-12-16", characters: ["英雄甲"] },
  { id: "hero-b", title: "Sample Hero: Origin #1", releaseDate: "2026-12-16", characters: ["英雄乙"] },
  { id: "hero-c", title: "Sample Hero: Beyond Ark #1", releaseDate: "2026-12-16", characters: ["英雄丁"] },
  { id: "unreleased", title: "Sample Special #1", releaseDate: "2027-01-27", characters: ["英雄甲"] },
  { id: "unknown-date", title: "Undated Classic", releaseDate: null, characters: ["英雄甲"] },
];
const today = "2026-12-21";
const favorites = ["英雄甲", "英雄乙", "英雄丙"];

check("only released items with a known date enter the pool", () => {
  assert.equal(isReleasedCandidate(pool[0], today), true);
  assert.equal(isReleasedCandidate(pool[3], today), false);
  assert.equal(isReleasedCandidate(pool[4], today), false);
  const r = pickDailyReleased(pool, { today, favoriteCharacters: favorites, count: 2 });
  assert.equal(r.candidateCount, 3);
  assert.ok(r.picked.every((x) => x.releaseDate <= today));
  assert.ok(!r.picked.some((x) => x.id === "unreleased" || x.id === "unknown-date"));
});

check("character preference adds weight (base 1; +2 per matched favorite character)", () => {
  const set = new Set(favorites);
  assert.equal(dailyPickWeight(pool[0], set).weight, 3);
  assert.deepEqual(dailyPickWeight(pool[0], set).matchedCharacters, ["英雄甲"]);
  assert.equal(dailyPickWeight(pool[2], set).weight, 1);
  assert.equal(dailyPickWeight({ ...pool[0], characters: ["英雄甲", "英雄乙"] }, set).weight, 5);
  assert.equal(dailyPickWeight(pool[0], set, 0).weight, 1);
  assert.equal(dailyPickWeight(pool[0], new Set()).weight, 1);
});

check("weighted pick is seeded, deterministic and without duplicates", () => {
  const a = pickDailyReleased(pool, { today, favoriteCharacters: favorites, count: 2, seed: "2026-12-21" });
  const b = pickDailyReleased(pool, { today, favoriteCharacters: favorites, count: 2, seed: "2026-12-21" });
  assert.deepEqual(a.picked.map((x) => x.id), b.picked.map((x) => x.id));
  assert.equal(new Set(a.picked.map((x) => x.id)).size, a.picked.length);
  const all = pickDailyReleased(pool, { today, favoriteCharacters: favorites, count: 99 });
  assert.equal(all.picked.length, 3);
});

check("across seeds, favorite-character books are selected more often", () => {
  const two = [
    { id: "fav", title: "Sample Hero #20", releaseDate: "2026-12-16", characters: ["英雄甲"] },
    { id: "other", title: "Iron Man #13", releaseDate: "2026-12-16", characters: ["钢铁侠"] },
  ];
  let fav = 0;
  let even = 0;
  for (let i = 0; i < 1000; i += 1) {
    const r = pickDailyReleased(two, {
      today,
      favoriteCharacters: ["英雄甲"],
      count: 1,
      seed: `seed-${i}`,
    });
    if (r.picked[0].id === "fav") fav += 1;
    const e = pickDailyReleased(two, {
      today,
      favoriteCharacters: ["英雄甲"],
      characterBoost: 0,
      count: 1,
      seed: `seed-${i}`,
    });
    if (e.picked[0].id === "fav") even += 1;
  }
  assert.ok(fav > even + 100, `weighted=${fav}, uniform=${even}`);
  assert.ok(even > 400 && even < 600, `uniform≈50%: ${even}`);
});

check("DC + Marvel one each, skip already-recommended, prefer complete stories", () => {
  const books = [
    { id: "dc-old", title: "Sample Classic", releaseDate: "2005-11-01", publisher: "DC", characters: ["英雄甲"], completeStory: true },
    { id: "dc-new", title: "Sample Hero #20", releaseDate: "2026-12-16", publisher: "DC", characters: ["英雄甲"], completeStory: false },
    { id: "marvel-old", title: "Sample Hero: Old Man", releaseDate: "2010-09-01", publisher: "Marvel", characters: ["英雄乙"], completeStory: true },
    { id: "marvel-new", title: "Sample Hero #3", releaseDate: "2026-12-16", publisher: "Marvel", characters: ["英雄丙"], completeStory: false },
    { id: "marvel-other", title: "Spider-Woman #2", releaseDate: "2026-12-16", publisher: "Marvel", characters: ["蜘蛛女侠"], completeStory: false },
  ];
  const exclude = (x) => ["dc-old", "marvel-old"].includes(x.id);
  const dc = pickDailyReleased(books, { today, favoriteCharacters: favorites, count: 1, publisher: "DC", exclude, preferCompleteStory: true });
  const marvel = pickDailyReleased(books, { today, favoriteCharacters: favorites, count: 1, publisher: "Marvel", exclude, preferCompleteStory: true });
  assert.deepEqual(dc.picked.map((x) => x.id), ["dc-new"]);
  assert.deepEqual(marvel.picked.map((x) => x.id), ["marvel-new"]);
  assert.equal(marvel.candidateCount, 2);

  const freshDc = pickDailyReleased(books, { today, favoriteCharacters: favorites, count: 1, publisher: "DC", preferCompleteStory: true });
  const freshMarvel = pickDailyReleased(books, { today, favoriteCharacters: favorites, count: 1, publisher: "Marvel", preferCompleteStory: true });
  assert.equal(freshDc.picked[0].id, "dc-old");
  assert.equal(freshMarvel.picked[0].id, "marvel-old");
});

check("feedback learning: read/want boost, skip penalizes, weights stay positive", () => {
  const f = buildCharacterFeedback([
    { characters: ["英雄甲"], status: "read" },
    { characters: ["英雄乙"], status: "want" },
    { characters: ["英雄丁"], status: "skip" },
    { characters: ["钢铁侠"], status: "none" },
  ]);
  assert.equal(f["英雄甲"], 2);
  assert.equal(f["英雄乙"], 1);
  assert.equal(f["英雄丁"], -1.5);
  assert.equal(f["钢铁侠"], undefined);
  assert.equal(dailyPickWeight(pool[0], new Set(), 2, f).weight, 3);
  assert.equal(dailyPickWeight(pool[1], new Set(), 2, f).weight, 2);
  assert.equal(dailyPickWeight(pool[2], new Set(), 2, f).weight, 0.25);
  assert.equal(dailyPickWeight(pool[2], new Set(["英雄丁"]), 2, f).weight, 1.5);
  assert.equal(pickDailyReleased(pool, { today, count: 1, characterFeedback: f, seed: "feedback-seed" }).candidateCount, 3);
});

console.log(`\nALL PASS (${passed} checks)`);
