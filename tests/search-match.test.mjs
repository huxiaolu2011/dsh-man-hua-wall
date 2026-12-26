import assert from "node:assert/strict";
import {
  matchTier,
  rankSearch,
  searchTierForFields,
} from "../client/src/search-match.ts";

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`  FAIL ${name}: ${error.message}`);
    process.exitCode = 1;
  }
}

check("abs prefixes Absolute Batman", () => {
  assert.equal(matchTier("abs", "Absolute Batman"), 1);
});
check("hulk is a continuous English match on Planet Hulk", () => {
  assert.equal(matchTier("hulk", "Planet Hulk"), 2);
});
check("Hulk no longer cross-word matches Red Hood's long title", () => {
  assert.equal(
    matchTier("hulk", "Red Hood and the Outlaws Vol. 1: Dark Trinity"),
    0,
  );
});
check("Chinese contains: 超人 matches 至尊小超人", () => {
  assert.equal(matchTier("超人", "至尊小超人"), 3);
});
check("sprmn is a single-word subsequence of Superman", () => {
  assert.equal(matchTier("sprmn", "Superman"), 6);
});
check("wlv and btmn match Wolverine and Batman", () => {
  assert.equal(matchTier("wlv", "Wolverine"), 6);
  assert.equal(matchTier("btmn", "Batman"), 6);
});
check("pinyin full and initials: chaoren / cr match 超人", () => {
  assert.equal(matchTier("chaoren", "超人"), 4);
  assert.equal(matchTier("cr", "超人"), 4);
});
check("English alias: superman matches 超人", () => {
  assert.equal(matchTier("superman", "超人"), 5);
});
check("Abs reaches 绝对超人 through the bilingual alias table", () => {
  assert.equal(matchTier("abs", "绝对超人"), 5);
  assert.equal(matchTier("abs", "绝对蝙蝠侠"), 5);
});
check("hulk reaches 浩克 through the alias table only", () => {
  assert.equal(matchTier("hulk", "浩克"), 5);
});
check("searchTierForFields takes the strongest field tier", () => {
  assert.equal(searchTierForFields("abs", ["No Match", "Absolute Superman"]), 1);
});
check("rankSearch hides single-word subsequence when a strong hit exists", () => {
  assert.deepEqual(rankSearch("spr", ["Superman", "Spriggan", "Spider-Man"], (x) => [x]), ["Spriggan"]);
});
check("rankSearch keeps weak matches when there is no strong hit", () => {
  assert.deepEqual(rankSearch("sprmn", ["Wonder Woman", "Superman"], (x) => [x]), ["Superman"]);
});

if (process.exitCode) {
  console.error(`\nFAILED (${passed} passed)`);
} else {
  console.log(`\nALL PASS (${passed} checks)`);
}
