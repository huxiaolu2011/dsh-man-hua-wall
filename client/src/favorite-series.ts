// 「已收藏」按系列整合：同系列 = 书名里 `#期号` 前的部分（先去掉
// `(2nd Printing)` / `(2026)` 这类括号限定），与服务端「同系列缺期
// 提醒」的 seriesIssue 口径一致。没有 `#期号` 的卷册/合订本才退回
// `series_preference` 或完整书名。纯函数，tests/favorite-series.test.mjs 覆盖。
export interface FavoriteSeriesFields {
  title: string;
  series_preference?: string | null;
}

export interface FavoriteSeries {
  key: string;
  name: string;
}

export function favoriteSeriesOf(item: FavoriteSeriesFields): FavoriteSeries {
  // 去掉括号限定，避免同一系列的 #1 (2nd Printing) 与 #3 被拆成两组。
  const stripped = item.title
    .replace(/\s*\([^)]*\)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const issue = /^(.*?)\s*#\s*[0-9]+[a-z]?\b/i.exec(stripped);
  const explicit = (item.series_preference ?? "").trim();
  const name = (issue?.[1]?.trim() || explicit || stripped || item.title).trim();
  const key = name
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  return { key: key || `title:${item.title.toLowerCase()}`, name };
}

export interface FavoriteSeriesGroup<T> extends FavoriteSeries {
  items: T[];
}

// 按传入顺序分组：空 key 由 map 的插入顺序决定。FavoritesView 先把
// 收藏按当前排序排好，再分组 —— 同一系列始终相邻，组间顺序跟着
// 该组最靠前的那本走，组内顺序保持当前排序。
export function groupByFavoriteSeries<T extends FavoriteSeriesFields>(
  items: T[],
): FavoriteSeriesGroup<T>[] {
  const groups = new Map<string, FavoriteSeriesGroup<T>>();
  for (const item of items) {
    const series = favoriteSeriesOf(item);
    const group = groups.get(series.key);
    if (group) {
      group.items.push(item);
    } else {
      groups.set(series.key, { ...series, items: [item] });
    }
  }
  return [...groups.values()];
}
