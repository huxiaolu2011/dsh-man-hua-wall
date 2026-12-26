// Cross-platform test runner: runs the regression scripts in order and
// returns a non-zero exit code if any of them fails.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tests = [
  "backend.test.mjs",
  "midtown.test.mjs",
  "calendar-window.test.mjs",
  "favorite-series.test.mjs",
  "daily-pick.test.mjs",
  "search-match.test.mjs",
];

let failed = 0;
for (const test of tests) {
  console.log(`\n=== ${test} ===`);
  const result = spawnSync(process.execPath, [path.join(root, "tests", test)], {
    cwd: root,
    stdio: "inherit",
    env: process.env,
  });
  if (result.status !== 0) failed += 1;
}
console.log(`\n${failed === 0 ? "ALL TEST FILES PASS" : `${failed} TEST FILE(S) FAILED`}`);
process.exit(failed === 0 ? 0 : 1);
