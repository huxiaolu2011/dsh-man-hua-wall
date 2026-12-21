// 新刊日历日期规则回归：已截止预定的刊不进日历（即使标了想预定），
// 已截止的想订阅书由前端「已收藏」保留。纯规则在 client/src/release-window.ts。
// Run with Node >= 24 (native TypeScript type stripping):
//   node tests/calendar-window.test.mjs
import assert from "node:assert/strict";
import {
  CALENDAR_WINDOW_DAYS,
  daysBetween,
  focDeadline,
  inCalendarWindow,
  isPreorderClosed,
} from "../client/src/release-window.ts";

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

const TODAY = "2026-12-21"; // Monday, Asia/Shanghai

check("shop deadline maps the publisher FOC Monday to the Sunday before; Sunday stays", () => {
  assert.equal(focDeadline("2026-12-21"), "2026-12-20");
  assert.equal(focDeadline("2026-12-28"), "2026-12-27");
  assert.equal(focDeadline("2026-12-27"), "2026-12-27");
  assert.equal(focDeadline(null), null);
  assert.equal(daysBetween(TODAY, "2026-12-27"), 6);
  assert.equal(CALENDAR_WINDOW_DAYS, 14);
});

check("a FOC deadline that passed yesterday is closed today", () => {
  const foc121 = { release_date: "2027-01-20", foc_date: "2026-12-21" };
  assert.equal(isPreorderClosed(foc121, TODAY), true);
  assert.equal(isPreorderClosed(foc121, "2026-12-20"), false);
  assert.equal(isPreorderClosed(foc121, "2026-12-21"), true);
});

check("closed-FOC books are excluded from BOTH views even when starred", () => {
  const closedStarred = { release_date: "2027-01-20", foc_date: "2026-12-14" };
  assert.equal(isPreorderClosed(closedStarred, TODAY), true);
  assert.equal(inCalendarWindow(closedStarred, "foc", TODAY, true), false);
  assert.equal(inCalendarWindow(closedStarred, "release", TODAY, true), false);
  assert.equal(inCalendarWindow(closedStarred, "foc", TODAY, false), false);
});

check("an open near deadline shows by default and stays in the FOC view", () => {
  const openNear = { release_date: "2027-01-27", foc_date: "2026-12-28" };
  assert.equal(focDeadline(openNear.foc_date), "2026-12-27");
  assert.equal(isPreorderClosed(openNear, TODAY), false);
  assert.equal(inCalendarWindow(openNear, "foc", TODAY, false), true);
  // 37 days to release: outside the release-date window unless starred.
  assert.equal(inCalendarWindow(openNear, "release", TODAY, false), false);
  assert.equal(inCalendarWindow(openNear, "release", TODAY, true), true);
});

check("an open far-future book is only shown when starred (open) and hidden when closed", () => {
  const far = { release_date: "2027-02-17", foc_date: "2027-01-25" };
  assert.equal(isPreorderClosed(far, TODAY), false);
  assert.equal(inCalendarWindow(far, "foc", TODAY, false), false);
  assert.equal(inCalendarWindow(far, "foc", TODAY, true), true);
  assert.equal(inCalendarWindow(far, "release", TODAY, true), true);
  // The same star on a book whose FOC already passed gets no calendar pass.
  const farClosed = { release_date: "2027-02-17", foc_date: "2026-12-14" };
  assert.equal(inCalendarWindow(farClosed, "foc", TODAY, true), false);
});

check("unknown FOC is kept when starred but not in the default window", () => {
  const unknown = { release_date: "2027-01-20", foc_date: null };
  assert.equal(isPreorderClosed(unknown, TODAY), false);
  assert.equal(inCalendarWindow(unknown, "foc", TODAY, false), false);
  assert.equal(inCalendarWindow(unknown, "foc", TODAY, true), true);
});

check("release-date window boundary: 13 days is in, 20 days is out", () => {
  const soon = { release_date: "2027-01-03", foc_date: "2027-01-11" };
  assert.equal(daysBetween(TODAY, soon.release_date), 13);
  assert.equal(inCalendarWindow(soon, "release", TODAY, false), true);
  const later = { release_date: "2027-01-10", foc_date: "2027-01-11" };
  assert.equal(daysBetween(TODAY, later.release_date), 20);
  assert.equal(inCalendarWindow(later, "release", TODAY, false), false);
});

check("an already-released book is closed for preorder and never in the calendar", () => {
  const released = { release_date: "2026-12-20", foc_date: "2026-12-07" };
  assert.equal(isPreorderClosed(released, TODAY), true);
  assert.equal(inCalendarWindow(released, "release", TODAY, true), false);
  assert.equal(inCalendarWindow(released, "foc", TODAY, true), false);
});

check("an unmarked next issue of a marked series stays in the default window (reminder card is visible)", () => {
  // 示例系列 #4 / 示例伙伴 #4: 34+ days out, not starred, but previous issue is marked.
  const nextIssue = { release_date: "2027-02-17", foc_date: "2027-01-25" };
  assert.equal(isPreorderClosed(nextIssue, TODAY), false);
  assert.equal(inCalendarWindow(nextIssue, "foc", TODAY, false, false), false);
  assert.equal(inCalendarWindow(nextIssue, "foc", TODAY, false, true), true);
  assert.equal(inCalendarWindow(nextIssue, "release", TODAY, false, true), true);
  // The reminder exception never revives a closed/book already released.
  const closedNext = { release_date: "2027-02-17", foc_date: "2026-12-14" };
  assert.equal(inCalendarWindow(closedNext, "foc", TODAY, false, true), false);
  const releasedNext = { release_date: "2026-12-20", foc_date: "2026-12-07" };
  assert.equal(inCalendarWindow(releasedNext, "foc", TODAY, false, true), false);
});

console.log(`\nALL PASS (${passed} checks)`);
