/**
 * 每日推荐选书规则（纯函数，零模型）：
 *   1. 只从已发售的候选里选（releaseDate 必须存在且 <= today）；
 *   2. 按当日种子做加权随机，同一天同候选池结果稳定，换一天会重抽；
 *   3. 角色偏好只加权重：基础权重 1，每命中一个偏好角色 +characterBoost（默认 2）。
 *      偏好为空或 characterBoost=0 时就是等权随机。
 *
 * 候选池本身（含已发售核实、来源链接）由调用方提供；本模块不联网、不写库。
 */

export interface DailyPickCandidate {
  id: number | string;
  title: string;
  /** YYYY-MM-DD；null / 缺失 / 晚于今天都不进池（不假设已发售）。 */
  releaseDate?: string | null;
  characters?: string[] | null;
  publisher?: string | null;
  /** 完整故事 / 合订本 / 原创图文书。false 或缺失表示不是优先的完整故事。 */
  completeStory?: boolean;
}

export interface DailyPickOptions {
  today: string;
  favoriteCharacters?: Iterable<string>;
  /** 从推荐墙 看过/想看/不感兴趣 汇总来的角色反馈分（见 buildCharacterFeedback）。 */
  characterFeedback?: Readonly<Record<string, number>>;
  count?: number;
  /** 每命中一个偏好角色额外加多少权重；默认 2（权重 1→3），0 = 关闭加权。 */
  characterBoost?: number;
  /** 默认用 today，可固定成同一天内的自定义种子。 */
  seed?: string;
  /** 可选：只从这个出版社抽（例如每天分开抽 DC、Marvel 各一本）。 */
  publisher?: string;
  /** 可选：返回 true 的候选不进池，例如已上墙/已推过的书。 */
  exclude?: (item: DailyPickCandidate) => boolean;
  /** 有完整故事候选时只从完整故事里抽；没有时退回同条件的其它已发售候选。 */
  preferCompleteStory?: boolean;
}

export interface DailyPickWeight<T> {
  item: T;
  weight: number;
  matchedCharacters: string[];
  feedbackScore: number;
}

export interface DailyPickResult<T> {
  picked: T[];
  candidateCount: number;
  seed: string;
  weights: DailyPickWeight<T>[];
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isReleasedCandidate(candidate: DailyPickCandidate, today: string): boolean {
  const date = candidate.releaseDate;
  return typeof date === "string" && DATE_RE.test(date) && date <= today;
}

/** 基础 1；命中角色偏好时按命中个数线性加权。 */
export function dailyPickWeight<T extends DailyPickCandidate>(
  item: T,
  favoriteCharacters: ReadonlySet<string>,
  characterBoost = 2,
  characterFeedback: Readonly<Record<string, number>> = {},
): DailyPickWeight<T> {
  const chars = new Set(item.characters ?? []);
  const matched = Array.from(chars).filter((name) => favoriteCharacters.has(name));
  const boost = Math.max(0, Number.isFinite(characterBoost) ? characterBoost : 2);
  const feedbackScore = Array.from(chars).reduce(
    (sum, name) => sum + (Number.isFinite(characterFeedback[name]) ? characterFeedback[name] : 0),
    0,
  );
  const weight = Math.max(0.25, 1 + matched.length * boost + feedbackScore);
  return { item, weight, matchedCharacters: matched, feedbackScore };
}

export interface RecommendationFeedback {
  characters?: string[] | null;
  status?: string | null;
}

/** 推荐墙反馈 → 角色分：看过 +2、想看 +1、不感兴趣 −1.5；其它 0。 */
export function buildCharacterFeedback(
  history: readonly RecommendationFeedback[],
): Record<string, number> {
  const scores = new Map<string, number>();
  const delta = (status?: string | null) =>
    status === "read" ? 2 : status === "want" ? 1 : status === "skip" ? -1.5 : 0;
  for (const item of history) {
    const add = delta(item.status);
    if (add === 0) continue;
    for (const name of new Set(item.characters ?? [])) {
      const next = Math.max(-3, Math.min(3, (scores.get(name) ?? 0) + add));
      scores.set(name, next);
    }
  }
  return Object.fromEntries(
    [...scores.entries()].filter(([, value]) => value !== 0).sort((a, b) => b[1] - a[1]),
  );
}

function seedNumber(text: string): number {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 返回已发售候选里按权重随机抽出的 count 本（不重复）；不改入参。 */
export function pickDailyReleased<T extends DailyPickCandidate>(
  items: readonly T[],
  options: DailyPickOptions,
): DailyPickResult<T> {
  const favorites = new Set(options.favoriteCharacters ?? []);
  const boost = options.characterBoost ?? 2;
  const seed = options.seed ?? options.today;
  let candidates = items.filter(
    (item) => isReleasedCandidate(item, options.today) && !(options.exclude?.(item) ?? false),
  );
  if (options.publisher) {
    candidates = candidates.filter((item) => item.publisher === options.publisher);
  }
  if (options.preferCompleteStory) {
    const complete = candidates.filter((item) => item.completeStory === true);
    if (complete.length > 0) candidates = complete;
  }
  const weights = candidates.map((item) =>
    dailyPickWeight(item, favorites, boost, options.characterFeedback),
  );
  const random = mulberry32(seedNumber(seed));
  const count = Math.max(0, Math.min(options.count ?? 1, weights.length));
  const pool = weights.map((entry) => ({ ...entry }));
  const picked: T[] = [];

  for (let i = 0; i < count; i += 1) {
    const total = pool.reduce((sum, entry) => sum + entry.weight, 0);
    let roll = random() * total;
    let chosen = pool.length - 1;
    for (let j = 0; j < pool.length; j += 1) {
      roll -= pool[j].weight;
      if (roll < 0) {
        chosen = j;
        break;
      }
    }
    picked.push(pool[chosen].item);
    pool.splice(chosen, 1);
  }

  return { picked, candidateCount: weights.length, seed, weights };
}
