// 新刊日历的纯日期规则（无 React / 无 DOM，tests/calendar-window.test.mjs
// 直接测这一层）。日期全是 YYYY-MM-DD；用 UTC 正午/零点做整数天差，
// 避免本机时区与夏令时把倒计时算歪。
export const CALENDAR_WINDOW_DAYS = 14;

export interface ReleaseWindowFields {
  release_date: string;
  foc_date: string | null;
}

// 从 from 到 to 的天数（to 在后为正）。
export function daysBetween(from: string, to: string): number {
  const start = new Date(`${from}T00:00:00Z`).getTime();
  const end = new Date(`${to}T00:00:00Z`).getTime();
  return Math.round((end - start) / 86_400_000);
}

// 店里每周日截止（维护者 2026-12-19 定）：foc_date 存的是出版社 FOC 日
// （通常周一），实际能预定的最后一天是它之前那个周日（foc_date 本身
// 是周日则当天）。倒计时、分组、已截止判定都按这个实际截止日算。
export function focDeadline(focDate: string | null): string | null {
  if (!focDate) return null;
  const date = new Date(`${focDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - date.getUTCDay());
  return date.toISOString().slice(0, 10);
}

// 预定是否已经关闭：FOC 实际截止日已过，或者书已经发售。
// 日历只放还能预定的刊；已截止/已发售的想订阅书留在「已收藏」。
export function isPreorderClosed(
  item: ReleaseWindowFields,
  today: string,
): boolean {
  if (daysBetween(today, item.release_date) < 0) return true;
  const deadline = focDeadline(item.foc_date);
  return deadline !== null && daysBetween(today, deadline) < 0;
}

// 新刊日历默认窗口（维护者 2026-12-20：「先只展示半个月，也就是两周的
// FOC 截止」）：按预定截止看 = 实际截止日（周日）在今天到未来 14 天内、
// 还没截止的书；按发售看 = 未来 14 天内发售的书。已截止预定/已发售的
// 一律不进日历（想订阅的留在「已收藏」）。已标想预定的还能预定的书
// 不论多远都保留可见；标过上一期、下一期还没标的书（`nextIssue`）也
// 保留——否则摘要说「下一期未标 N 本，卡片上有你标过上一期」时，那
// 两张卡还藏在「更远」里。更远的收起，底部展开。数据不删，筛选时查
// 全部（仍受「不含已截止」约束）。
export function inCalendarWindow(
  item: ReleaseWindowFields,
  view: "foc" | "release",
  today: string,
  marked: boolean,
  nextIssue = false,
): boolean {
  if (isPreorderClosed(item, today)) return false;
  if (marked || nextIssue) return true;
  if (view === "release") {
    const days = daysBetween(today, item.release_date);
    return days >= 0 && days <= CALENDAR_WINDOW_DAYS;
  }
  const deadline = focDeadline(item.foc_date);
  if (!deadline) return false;
  const days = daysBetween(today, deadline);
  return days >= 0 && days <= CALENDAR_WINDOW_DAYS;
}
