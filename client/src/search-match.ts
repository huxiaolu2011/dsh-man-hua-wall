// 漫画推荐墙 · 统一的本地搜索/联想匹配口径（零 AI、零网络）。
// 档位：1 前缀/精确，2 英文包含，3 中文包含，4 拼音全拼/首字母，
// 5 中英文别名，6 英文单单词内子序列。数字越小越强。
export const SEARCH_TIER = {
  prefix: 1,
  contains: 2,
  chineseContains: 3,
  pinyin: 4,
  alias: 5,
  subsequence: 6,
} as const;

const CJK = /[\u3400-\u9fff]/;

type AliasGroup = {
  zh: string[];
  en: string[];
  pinyin: string[];
};

// 中文名 / 英文别名 / 拼音全拼 + 首字母。中文名只要出现在目标文本里，
// 英文别名和拼音就能反向命中（superman → 超人、chaoren → 超人、cr → 超人）。
const ALIAS_GROUPS: AliasGroup[] = [
  { zh: ["蝙蝠侠"], en: ["batman", "bruce wayne", "absolute batman"], pinyin: ["bianfuxia", "bfx"] },
  { zh: ["超人"], en: ["superman", "clark kent", "absolute superman"], pinyin: ["chaoren", "cr"] },
  { zh: ["神奇女侠"], en: ["wonder woman", "absolute wonder woman"], pinyin: ["shenqinvxia", "sqnx"] },
  { zh: ["闪电侠"], en: ["flash", "barry allen", "absolute flash"], pinyin: ["shandianxia", "sdx"] },
  { zh: ["绿灯侠"], en: ["green lantern", "absolute green lantern"], pinyin: ["lvdengxia", "ldx"] },
  { zh: ["海王"], en: ["aquaman"], pinyin: ["haiwang", "hw"] },
  { zh: ["小丑"], en: ["joker"], pinyin: ["xiaochou", "xc"] },
  { zh: ["哈莉·奎茵"], en: ["harley quinn"], pinyin: ["halikuiyin", "hlky"] },
  { zh: ["夜翼"], en: ["nightwing"], pinyin: ["yeyi", "yy"] },
  { zh: ["罗宾"], en: ["robin"], pinyin: ["luobin", "lb"] },
  { zh: ["猫女"], en: ["catwoman"], pinyin: ["maonv", "mn"] },
  { zh: ["康斯坦丁"], en: ["constantine"], pinyin: ["kangsitanding", "kstd"] },
  { zh: ["沼泽怪物"], en: ["swamp thing"], pinyin: ["zhaozeguaiwu", "zzgw"] },
  { zh: ["沙赞"], en: ["shazam"], pinyin: ["shazan", "sz"] },
  { zh: ["火星猎人"], en: ["martian manhunter", "absolute martian manhunter"], pinyin: ["huoxinglieren", "hxlr"] },
  { zh: ["钢骨"], en: ["cyborg"], pinyin: ["ganggu", "gg"] },
  { zh: ["蜘蛛侠"], en: ["spider-man", "spiderman", "peter parker"], pinyin: ["zhizhuxia", "zzx"] },
  { zh: ["钢铁侠"], en: ["iron man"], pinyin: ["gangtiexia", "gtx"] },
  { zh: ["美国队长"], en: ["captain america"], pinyin: ["meiguoduizhang", "mgdz"] },
  { zh: ["雷神"], en: ["thor"], pinyin: ["leishen", "ls"] },
  { zh: ["浩克"], en: ["hulk"], pinyin: ["haoke", "hk"] },
  { zh: ["黑寡妇"], en: ["black widow"], pinyin: ["heiguafu", "hgf"] },
  { zh: ["鹰眼"], en: ["hawkeye"], pinyin: ["yingyan", "yy"] },
  { zh: ["奇异博士"], en: ["doctor strange", "dr strange"], pinyin: ["qiyiboshi", "qybs"] },
  { zh: ["黑豹"], en: ["black panther"], pinyin: ["heibao", "hb"] },
  { zh: ["惊奇队长"], en: ["captain marvel"], pinyin: ["jingqiduizhang", "jqdz"] },
  { zh: ["死侍"], en: ["deadpool"], pinyin: ["sishi", "ss"] },
  { zh: ["金刚狼"], en: ["wolverine", "logan"], pinyin: ["jinganglang", "jgl"] },
  { zh: ["X战警"], en: ["x-men", "xmen"], pinyin: ["xzhanjing", "xzj"] },
  { zh: ["夜魔侠"], en: ["daredevil"], pinyin: ["yemoxia", "ymx"] },
  { zh: ["惩罚者"], en: ["punisher"], pinyin: ["chengfazhe", "cfz"] },
  { zh: ["月光骑士"], en: ["moon knight"], pinyin: ["yueguangqishi", "ygqs"] },
  { zh: ["神奇四侠"], en: ["fantastic four"], pinyin: ["shenqisixia", "sqsx"] },
  { zh: ["洛基"], en: ["loki"], pinyin: ["luoji", "lj"] },
  { zh: ["暴狼"], en: ["lobo"], pinyin: ["baolang", "bl"] },
];

export function normalizeSearchText(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\-_:：·・'’.,，。()（）【】[\]]+/g, "");
}

function isOrderedSubsequence(needle: string, haystack: string): boolean {
  let at = 0;
  for (const char of haystack) {
    if (char === needle[at]) at += 1;
    if (at === needle.length) return true;
  }
  return false;
}

/** 0 = no match; 1..6 = tier (smaller is stronger). */
export function matchTier(query: string, text: string | null | undefined): number {
  const q = normalizeSearchText(query);
  const t = normalizeSearchText(text ?? "");
  if (!q || !t) return 0;
  if (t === q || t.startsWith(q)) return SEARCH_TIER.prefix;
  const queryHasCjk = CJK.test(q);
  if (t.includes(q)) return queryHasCjk ? SEARCH_TIER.chineseContains : SEARCH_TIER.contains;

  for (const group of ALIAS_GROUPS) {
    const textHasChineseName = group.zh.some((name) =>
      t.includes(normalizeSearchText(name)),
    );
    if (!textHasChineseName) continue;
    for (const pinyin of group.pinyin) {
      const p = normalizeSearchText(pinyin);
      if (q === p || p.startsWith(q) || (q.length >= 4 && q.includes(p))) {
        return SEARCH_TIER.pinyin;
      }
    }
    for (const alias of group.en) {
      const a = normalizeSearchText(alias);
      if (q === a || a.startsWith(q) || (q.length >= 4 && q.includes(a))) {
        return SEARCH_TIER.alias;
      }
    }
  }

  // 子序列只在“单个英文单词”里凑字母，绝不跨词；少于 3 个字母不做弱匹配。
  if (q.length >= 3 && /^[a-z0-9]+$/.test(q)) {
    const words = String(text).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    for (const word of words) {
      if (word.length >= q.length && isOrderedSubsequence(q, word)) {
        return SEARCH_TIER.subsequence;
      }
    }
  }
  return 0;
}

export function searchTierForFields(
  query: string,
  fields: Array<string | null | undefined>,
): number {
  let best = 0;
  for (const field of fields) {
    if (!field) continue;
    const tier = matchTier(query, field);
    if (tier > 0 && (best === 0 || tier < best)) best = tier;
  }
  return best;
}

/**
 * 过滤、分档排序、强压弱：只要出现前缀/包含（≤3 档）命中，就隐藏
 * 第 6 档的单单词子序列误联想；同档保持原始顺序。
 */
export function rankSearchDetailed<T>(
  query: string,
  items: T[],
  fieldsOf: (item: T) => Array<string | null | undefined>,
  includeWeak = false,
): { items: T[]; hiddenWeak: number; hasStrong: boolean } {
  const scored = items
    .map((item, index) => ({
      item,
      index,
      tier: searchTierForFields(query, fieldsOf(item)),
    }))
    .filter((entry) => entry.tier > 0);
  const hasStrong = scored.some(
    (entry) => entry.tier >= 1 && entry.tier <= SEARCH_TIER.chineseContains + 0,
  );
  const visible = scored.filter(
    (entry) =>
      includeWeak || !hasStrong || entry.tier !== SEARCH_TIER.subsequence,
  );
  const itemsSorted = visible
    .sort((a, b) => a.tier - b.tier || a.index - b.index)
    .map((entry) => entry.item);
  return {
    items: itemsSorted,
    hiddenWeak: visible.length < scored.length ? scored.length - visible.length : 0,
    hasStrong,
  };
}

export function rankSearch<T>(
  query: string,
  items: T[],
  fieldsOf: (item: T) => Array<string | null | undefined>,
): T[] {
  return rankSearchDetailed(query, items, fieldsOf).items;
}

export function matchesSearch(name: string, query: string): boolean {
  return searchTierForFields(query, [name]) > 0;
}
