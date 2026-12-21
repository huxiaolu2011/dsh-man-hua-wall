// 偏好模块：我的偏好浮层 + 偏好颜色/图标、搜索、预置角色名。
// 只负责展示和用户操作，数据读写仍由 App 通过回传的 props 完成。
import { useEffect, useRef, useState } from "react";
import { api, type ApiResponse } from "./api";
import { THEME_LABELS, type MhwThemeMode } from "./theme";

export type Preferences = ApiResponse<typeof api, "get_preferences">;
export type PrefType = "character" | "artist" | "series";
export type PrefGroup = "dc" | "marvel" | "artists" | "series";

export const PREF_META: Record<
  PrefType,
  { label: string; color: string; badge: string }
> = {
  character: {
    label: "偏好角色",
    color: "var(--pref-character)",
    badge: "var(--pref-character-badge)",
  },
  artist: {
    label: "偏好画师",
    color: "var(--pref-artist)",
    badge: "var(--pref-artist-badge)",
  },
  series: {
    label: "偏好系列",
    color: "var(--pref-series)",
    badge: "var(--pref-series-badge)",
  },
};

export function PrefTypeIcon({
  type,
  className = "h-3.5 w-3.5",
}: {
  type: PrefType;
  className?: string;
}) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`${className} shrink-0`}
    >
      {type === "character" ? (
        <>
          <circle cx="12" cy="8" r="3.6" />
          <path d="M5 20c1.4-3.4 3.9-5 7-5s5.6 1.6 7 5" />
        </>
      ) : type === "artist" ? (
        <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
      ) : (
        <>
          <path d="M12 6c-1.8-1.3-4-2-8-2v14c4 0 6.2.7 8 2 1.8-1.3 4-2 8-2V4c-4 0-6.2.7-8 2Z" />
          <path d="M12 6v14" />
        </>
      )}
    </svg>
  );
}


// --- Name search (preference + filter sheets) ---------------------------
// 偏好多了标签墙会挤：两个面板顶部都有搜索框，中英文模糊过滤
// （搜 chain 只剩 Chainkata，搜 superman 能找到超人，反之亦然）。
// 匹配口径：去掉空格/连字符/间隔号后子串包含，预置角色带英文别名；
// 自己加的名字按原名匹配。已选标签在组内始终排最前。
const NAME_ALIASES: Record<string, string[]> = {
  蝙蝠侠: ["batman", "bruce wayne"],
  超人: ["superman", "clark kent"],
  神奇女侠: ["wonder woman"],
  闪电侠: ["flash"],
  绿灯侠: ["green lantern"],
  海王: ["aquaman"],
  小丑: ["joker"],
  "哈莉·奎茵": ["harley quinn"],
  夜翼: ["nightwing"],
  罗宾: ["robin"],
  猫女: ["catwoman"],
  康斯坦丁: ["constantine"],
  沼泽怪物: ["swamp thing"],
  沙赞: ["shazam"],
  火星猎人: ["martian manhunter"],
  钢骨: ["cyborg"],
  蜘蛛侠: ["spider-man", "spiderman", "peter parker"],
  钢铁侠: ["iron man"],
  美国队长: ["captain america"],
  雷神: ["thor"],
  浩克: ["hulk"],
  黑寡妇: ["black widow"],
  鹰眼: ["hawkeye"],
  奇异博士: ["doctor strange", "dr strange"],
  黑豹: ["black panther"],
  惊奇队长: ["captain marvel"],
  死侍: ["deadpool"],
  金刚狼: ["wolverine", "logan"],
  X战警: ["x-men", "xmen"],
  夜魔侠: ["daredevil"],
  惩罚者: ["punisher"],
  月光骑士: ["moon knight"],
  神奇四侠: ["fantastic four"],
  洛基: ["loki"],
  暴狼: ["lobo"],
};

function normalizeSearchText(value: string): string {
  return value.toLowerCase().replace(/[\s\-·・_'’.]/g, "");
}

export function matchesSearch(name: string, query: string): boolean {
  const needle = normalizeSearchText(query);
  if (!needle) return true;
  const candidates = [name];
  for (const [zh, aliases] of Object.entries(NAME_ALIASES)) {
    // 午夜蜘蛛侠这类复合名也吃蜘蛛侠的别名；英文原名反查中文同理。
    if (
      name.includes(zh) ||
      aliases.some(
        (alias) => normalizeSearchText(alias) === normalizeSearchText(name),
      )
    ) {
      candidates.push(zh, ...aliases);
    }
  }
  return candidates.some((candidate) =>
    normalizeSearchText(candidate).includes(needle),
  );
}

// 已选排前、组内原顺序不变（稳定分区）。
export function selectedFirst<T>(
  items: T[],
  isSelected: (item: T) => boolean,
): T[] {
  return [
    ...items.filter((item) => isSelected(item)),
    ...items.filter((item) => !isSelected(item)),
  ];
}

export function SearchBox({
  value,
  onChange,
  placeholder,
  ariaLabel,
}: {
  value: string;
  onChange: (next: string) => void;
  placeholder: string;
  ariaLabel: string;
}) {
  return (
    <div className="relative">
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinecap="round"
        className="pointer-events-none absolute top-1/2 left-3.5 h-4.5 w-4.5 -translate-y-1/2 text-[var(--dim)]"
      >
        <circle cx="11" cy="11" r="7" />
        <path d="m20 20-3.8-3.8" />
      </svg>
      <input
        type="search"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        aria-label={ariaLabel}
        className="min-h-11 w-full rounded-full border border-[var(--ink)] bg-[var(--chip)] pr-11 pl-10 text-base outline-none [&::-webkit-search-cancel-button]:hidden"
      />
      {value && (
        <button
          type="button"
          onClick={() => onChange("")}
          aria-label="清除搜索"
          className="absolute top-1/2 right-1 flex h-11 w-9 -translate-y-1/2 items-center justify-center text-lg font-bold text-[var(--dim)]"
        >
          ×
        </button>
      )}
    </div>
  );
}


const PRESET_CHARACTERS: Record<"dc" | "marvel", string[]> = {
  dc: [
    "蝙蝠侠", "超人", "神奇女侠", "闪电侠", "绿灯侠", "海王",
    "小丑", "哈莉·奎茵", "夜翼", "罗宾", "猫女", "康斯坦丁",
    "沼泽怪物", "沙赞", "火星猎人", "钢骨",
  ],
  marvel: [
    "蜘蛛侠", "钢铁侠", "美国队长", "雷神", "浩克", "黑寡妇",
    "鹰眼", "奇异博士", "黑豹", "惊奇队长", "死侍", "金刚狼",
    "X战警", "夜魔侠", "惩罚者", "月光骑士", "神奇四侠", "洛基",
  ],
};

export function PreferenceSheet({
  prefs,
  wallArtists,
  customNames,
  error,
  loading,
  onClose,
  onToggle,
  onAddCustom,
  onForget,
  onOpenSeries,
  themeMode,
  onThemeChange,
}: {
  prefs: Preferences;
  wallArtists: string[];
  customNames: Record<PrefGroup, string[]>;
  error: string;
  loading: boolean;
  onClose: () => void;
  onToggle: (group: PrefGroup, name: string) => void;
  onAddCustom: (group: PrefGroup, name: string) => void;
  onForget: (group: PrefGroup, name: string) => void;
  onOpenSeries: (name: string) => void;
  themeMode: MhwThemeMode;
  onThemeChange: (mode: MhwThemeMode) => void;
}) {
  const [customGroup, setCustomGroup] = useState<PrefGroup>("dc");
  const [customText, setCustomText] = useState("");
  const [customError, setCustomError] = useState("");
  const [customOpen, setCustomOpen] = useState(false);
  const [query, setQuery] = useState("");
  // 打开时三组都收起，首屏只留已选摘要；组头点按展开。搜索时自动
  // 展开命中的组、隐藏没命中的组，折叠状态留到清除搜索后恢复。
  const [collapsedGroups, setCollapsedGroups] = useState<
    Partial<Record<PrefType, boolean>>
  >({ character: true, artist: true, series: true });
  const searching = query.trim().length > 0;
  const scrollerRef = useRef<HTMLDivElement>(null);

  // The chip groups replace the loading text once preferences arrive;
  // keep the sheet pinned to its header instead of scroll-anchoring
  // the title off the top.
  useEffect(() => {
    if (loading) return;
    const reset = () => {
      if (scrollerRef.current) scrollerRef.current.scrollTop = 0;
    };
    reset();
    const timer = window.setTimeout(reset, 350);
    return () => window.clearTimeout(timer);
  }, [loading]);

  // Esc closes the preference sheet. A series-key sheet may be stacked on
  // top of it; that inner sheet owns the first Escape.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (document.querySelectorAll('.mhw-scope [role="dialog"]').length > 1) return;
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Three kinds, three sections: 角色 (teal, person), 画师 (violet,
  // pencil), 系列 (magenta, book) — same colors/icons as card badges.
  const sections: {
    type: PrefType;
    title: string;
    desc: string;
    selected: string[];
    subgroups: {
      key: PrefGroup;
      title: string | null;
      names: string[];
      // 预置/墙上画师这类自带名字：取消后本来就留着，不给 ×；
      // 自己加的名字未选时带 ×，打错了能删掉。
      builtin: string[];
    }[];
  }[] = [
    {
      type: "character",
      title: "角色偏好",
      desc: "喜欢的英雄/人物：多推他们主演的书，新刊日历也按角色补书。",
      selected: [...prefs.dc, ...prefs.marvel],
      subgroups: [
        {
          key: "dc",
          title: "DC 角色",
          names: mergeNames(
            PRESET_CHARACTERS.dc,
            customNames.dc,
            prefs.known.dc,
            prefs.dc,
          ),
          builtin: PRESET_CHARACTERS.dc,
        },
        {
          key: "marvel",
          title: "Marvel 角色",
          names: mergeNames(
            PRESET_CHARACTERS.marvel,
            customNames.marvel,
            prefs.known.marvel,
            prefs.marvel,
          ),
          builtin: PRESET_CHARACTERS.marvel,
        },
      ],
    },
    {
      type: "artist",
      title: "画师偏好",
      desc: "喜欢的画师：多推他们画的书，他们的新刊（内页/主封面/重要变体）也进新刊日历和 FOC 预定视图。",
      selected: prefs.artists,
      subgroups: [
        {
          key: "artists",
          title: null,
          names: mergeNames(
            wallArtists,
            customNames.artists,
            prefs.known.artists,
            prefs.artists,
          ),
          builtin: wallArtists,
        },
      ],
    },
    {
      type: "series",
      title: "系列偏好",
    desc: "收藏的系列，不限出版社（Image 等也行）：新刊、再印和特别篇进新刊日历和 FOC 预定视图；点开已选系列看它的高价期刊（关键期号/首登场/高价变体，由 DSH 助手查证后更新价格）。",
      selected: prefs.series,
      subgroups: [
        {
          key: "series",
          title: null,
          names: mergeNames(customNames.series, prefs.known.series, prefs.series),
          builtin: [],
        },
      ],
    },
  ];

  // 搜索过滤三组标签（中英文模糊），已选始终排组内最前；搜索时没
  // 命中的小组/大组整组隐藏，搜 chain 就只剩 Chainkata。
  const visibleSections = sections
    .map((section) => ({
      ...section,
      subgroups: section.subgroups
        .map((group) => ({
          ...group,
          names: selectedFirst(
            group.names.filter((name) => matchesSearch(name, query)),
            (name) => prefs[group.key].includes(name),
          ),
        }))
        .filter((group) => !searching || group.names.length > 0),
    }))
    .filter((section) => !searching || section.subgroups.length > 0);

  const submitCustom = () => {
    const name = customText.trim();
    if (!name) {
      setCustomError("先写个名字再添加。");
      return;
    }
    if (name.length > 50) {
      setCustomError("名字太长了，控制在 50 字内。");
      return;
    }
    setCustomError("");
    setCustomText("");
    onAddCustom(customGroup, name);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 sm:items-center sm:p-6"
      onClick={onClose}
    >
      <div
        ref={scrollerRef}
        role="dialog"
        aria-modal="true"
        aria-label="我的偏好"
        className="max-h-[92dvh] w-full max-w-lg overflow-y-auto rounded-t-2xl border border-[var(--line)] bg-[var(--surface)] text-[var(--text)] [overflow-anchor:none] sm:rounded-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="px-5 pt-5 pb-safe-offset-5">
          <div className="sticky top-0 z-10 -mx-5 -mt-5 flex flex-col gap-3 bg-[var(--surface)] px-5 pt-5 pb-3">
            <div className="flex items-start gap-3">
              <h2 className="font-display text-xl">我的偏好</h2>
              <button
                type="button"
                onClick={onClose}
                aria-label="关闭我的偏好"
                className="ml-auto flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-[var(--ink)] bg-[var(--chip)] text-lg font-bold"
              >
                ×
              </button>
            </div>
            <SearchBox
              value={query}
              onChange={setQuery}
              placeholder="搜索角色 / 画师 / 系列，如 chain、超人"
              ariaLabel="搜索偏好"
            />
          </div>
          {!searching && (
            <>
              <p className="mt-1 text-xs text-[var(--dim)]">
                点选即保存，再点一次取消；已选名字会留在组里。
              </p>
              {!loading && (
                <div className="mt-2 flex flex-col gap-1 text-sm">
                  {sections.map((section) => (
                    <p key={section.type} className="flex items-start gap-1.5">
                      <span
                        className="mt-0.5 inline-flex shrink-0"
                        style={{ color: PREF_META[section.type].color }}
                      >
                        <PrefTypeIcon type={section.type} className="h-4 w-4" />
                      </span>
                      <span className="min-w-0">
                        <span
                          className="font-bold whitespace-nowrap"
                          style={{ color: PREF_META[section.type].color }}
                        >
                          {section.title}
                          {section.selected.length > 0
                            ? `（${section.selected.length}）`
                            : ""}
                          ：
                        </span>
                        {section.selected.length > 0 ? (
                          <span className="font-bold">
                            {section.selected.join("、")}
                          </span>
                        ) : (
                          <span className="text-[var(--dim)]">还没选</span>
                        )}
                      </span>
                    </p>
                  ))}
                </div>
              )}
            </>
          )}

          {!searching && (
            <section
              aria-label="外观"
              className="mt-4 rounded-xl border border-[var(--line)] bg-[var(--bg)] p-3"
            >
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <h3 className="font-display text-base">外观</h3>
                <span className="text-xs text-[var(--dim)]">
                  只影响漫画墙，不改 DSH 整体主题
                </span>
              </div>
              <div
                role="group"
                aria-label="漫画墙主题"
                className="mt-2 grid grid-cols-3 gap-1.5"
              >
                {(["auto", "light", "dark"] as MhwThemeMode[]).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    aria-pressed={themeMode === mode}
                    onClick={() => onThemeChange(mode)}
                    className={`min-h-11 rounded-full border border-[var(--ink)] text-[13px] font-bold ${
                      themeMode === mode
                        ? "bg-[var(--accent)] text-[var(--on-accent)]"
                        : "bg-[var(--chip)] text-[var(--text)]"
                    }`}
                  >
                    {THEME_LABELS[mode]}
                  </button>
                ))}
              </div>
            </section>
          )}

          {loading ? (
            <p className="py-10 text-center text-sm text-[var(--dim)]">
              正在读你的偏好…
            </p>
          ) : (
            visibleSections.map((section) => {
              const meta = PREF_META[section.type];
              const collapsed =
                !searching && !!collapsedGroups[section.type];
              return (
                <section
                  key={section.type}
                  aria-label={section.title}
                  className="mt-6"
                >
                  <button
                    type="button"
                    aria-expanded={!collapsed}
                    aria-label={`${collapsed ? "展开" : "折叠"}${section.title}，已选 ${section.selected.length} 个`}
                    onClick={() => {
                      if (searching) return;
                      setCollapsedGroups((prev) => ({
                        ...prev,
                        [section.type]: !prev[section.type],
                      }));
                    }}
                    className="flex min-h-11 w-full items-center gap-2 text-left"
                  >
                    <span
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-white"
                      style={{ backgroundColor: meta.badge }}
                    >
                      <PrefTypeIcon type={section.type} className="h-5 w-5" />
                    </span>
                    <span
                      className="font-display text-lg"
                      style={{ color: meta.color }}
                    >
                      {section.title}
                    </span>
                    <span className="text-xs whitespace-nowrap text-[var(--dim)] tabular-nums">
                      已选 {section.selected.length}
                    </span>
                    <span
                      aria-hidden="true"
                      className="h-0.5 min-w-4 flex-1 rounded-full opacity-40"
                      style={{ backgroundColor: meta.badge }}
                    />
                    <svg
                      aria-hidden="true"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2.4"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      className={`h-5 w-5 shrink-0 text-[var(--dim)] transition-transform ${
                        collapsed ? "-rotate-90" : ""
                      }`}
                    >
                      <path d="m6 9 6 6 6-6" />
                    </svg>
                  </button>
                  <div hidden={collapsed}>
                  <p className="mt-1.5 text-xs text-[var(--dim)]">
                    {section.desc}
                  </p>
                  {section.subgroups.map((group) => (
                    <div key={group.key} className="mt-3">
                      {group.title && (
                        <h4
                          className="text-[13px] font-bold"
                          style={{
                            color:
                              group.key === "dc"
                                ? "var(--dc)"
                                : "var(--marvel)",
                          }}
                        >
                          {group.title}
                          {prefs[group.key].length > 0 && (
                            <span className="ml-1.5 font-normal text-[var(--dim)] tabular-nums">
                              已选 {prefs[group.key].length}
                            </span>
                          )}
                        </h4>
                      )}
                      {group.names.length === 0 ? (
                        <p className="mt-2 text-xs text-[var(--dim)]">
                          {section.type === "series"
                            ? "还没收藏系列，在下面「自己加一个」里选系列、写系列名（如 Chainkata）。"
                            : "墙上还没有画师，先在下面自己加一个。"}
                        </p>
                      ) : (
                        <div className="mt-2 flex flex-wrap gap-2">
                          {group.names.map((name) => {
                            const active = prefs[group.key].includes(name);
                            // 自己加的名字取消后留着当未选 chip，
                            // 带 × 删登记（打错时清掉）；已选和预置
                            // 名字没有 ×，不会误点删没。
                            const forgettable =
                              !active && !group.builtin.includes(name);
                            return (
                              <span
                                key={name}
                                style={
                                  active
                                    ? { backgroundColor: meta.badge }
                                    : undefined
                                }
                                className={`flex min-h-11 items-center rounded-full border border-[var(--ink)] text-sm font-bold transition-colors ${
                                  active ? "text-white" : "bg-[var(--chip)]"
                                }`}
                              >
                                <button
                                  type="button"
                                  aria-pressed={active}
                                  aria-label={`${active ? "取消" : "设为"}${meta.label}：${name}`}
                                  onClick={() => onToggle(group.key, name)}
                                  className={`flex min-h-11 items-center gap-1.5 py-1.5 pl-3.5 ${
                                    forgettable ? "pr-1" : "pr-3.5"
                                  }`}
                                >
                                  <span
                                    className="inline-flex"
                                    style={
                                      active
                                        ? undefined
                                        : { color: meta.color }
                                    }
                                  >
                                    <PrefTypeIcon
                                      type={section.type}
                                      className="h-4 w-4"
                                    />
                                  </span>
                                  {active ? `✓ ${name}` : name}
                                </button>
                                {forgettable && (
                                  <button
                                    type="button"
                                    aria-label={`删掉自己加的${meta.label}名字：${name}`}
                                    onClick={() => onForget(group.key, name)}
                                    className="flex min-h-11 w-8 items-center justify-center pr-1 text-base text-[var(--dim)]"
                                  >
                                    ×
                                  </button>
                                )}
                              </span>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  ))}
                  {section.type === "series" &&
                    prefs.series.some((name) =>
                      matchesSearch(name, query),
                    ) && (
                    <div className="mt-3 flex flex-col gap-2">
                      {prefs.series
                        .filter((name) => matchesSearch(name, query))
                        .map((name) => (
                        <button
                          key={name}
                          type="button"
                          onClick={() => onOpenSeries(name)}
                          aria-label={`查看 ${name} 高价期刊`}
                          className="flex min-h-11 w-full items-center gap-2 rounded-xl border border-[var(--line)] bg-[var(--bg)] px-3.5 text-left text-sm font-bold"
                        >
                          <span
                            className="inline-flex shrink-0"
                            style={{ color: PREF_META.series.color }}
                          >
                            <PrefTypeIcon type="series" className="h-5 w-5" />
                          </span>
                          <span className="min-w-0 flex-1 truncate">
                            {name}
                          </span>
                          <span
                            className="shrink-0 text-[13px]"
                            style={{ color: PREF_META.series.color }}
                          >
                            高价期刊 ›
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                  </div>
                </section>
              );
            })
          )}
          {!loading && searching && visibleSections.length === 0 && (
            <p className="py-8 text-center text-sm text-[var(--dim)]">
              没有找到「{query.trim()}」。换个名字试试，或清除搜索后点「自己加一个」。
            </p>
          )}

          {!searching && (
          <section aria-label="自定义添加" className="mt-6">
            <button
              type="button"
              aria-expanded={customOpen}
              onClick={() => setCustomOpen((value) => !value)}
              className="flex min-h-11 w-full items-center gap-2 text-left"
            >
              <span className="font-display text-base">自己加一个</span>
              <span className="text-xs text-[var(--dim)]">没找到就手动加</span>
              <span
                aria-hidden="true"
                className="h-0.5 min-w-4 flex-1 rounded-full bg-[var(--line)]"
              />
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.4"
                strokeLinecap="round"
                strokeLinejoin="round"
                className={`h-5 w-5 shrink-0 text-[var(--dim)] transition-transform ${
                  customOpen ? "" : "-rotate-90"
                }`}
              >
                <path d="m6 9 6 6 6-6" />
              </svg>
            </button>
            {customOpen && (
            <>
            <p className="mt-1 text-xs text-[var(--dim)]">
              先选加的是角色、画师还是系列，再写名字。系列不限出版社，如
              Chainkata。
            </p>
            <div className="mt-2 flex flex-wrap gap-2" role="group" aria-label="添加类型：角色、画师还是系列">
              {(
                [
                  { key: "dc", label: "DC 角色", type: "character" },
                  { key: "marvel", label: "Marvel 角色", type: "character" },
                  { key: "artists", label: "画师", type: "artist" },
                  { key: "series", label: "系列", type: "series" },
                ] as { key: PrefGroup; label: string; type: PrefType }[]
              ).map(({ key, label, type }) => {
                const active = customGroup === key;
                const meta = PREF_META[type];
                return (
                  <button
                    key={key}
                    type="button"
                    aria-pressed={active}
                    aria-label={`添加类型：${label}`}
                    onClick={() => setCustomGroup(key)}
                    style={
                      active ? { backgroundColor: meta.badge } : undefined
                    }
                    className={`flex min-h-11 items-center gap-1.5 rounded-full border border-[var(--ink)] px-3.5 text-[13px] font-bold transition-colors ${
                      active ? "text-white" : "bg-[var(--chip)]"
                    }`}
                  >
                    <span
                      className="inline-flex"
                      style={active ? undefined : { color: meta.color }}
                    >
                      <PrefTypeIcon type={type} className="h-4 w-4" />
                    </span>
                    {label}
                  </button>
                );
              })}
            </div>
            <div className="mt-2 flex gap-2">
              <input
                value={customText}
                onChange={(event) => setCustomText(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") submitCustom();
                }}
                placeholder={
                  customGroup === "artists"
                    ? "画师名，如 Alex Ross"
                    : customGroup === "series"
                      ? "系列名，如 Chainkata"
                      : "角色名，如 暴狼"
                }
                aria-label={
                  customGroup === "artists"
                    ? "自定义偏好画师名字"
                    : customGroup === "series"
                      ? "自定义偏好系列名字"
                      : "自定义偏好角色名字"
                }
                className="min-h-11 min-w-0 flex-1 rounded-full border border-[var(--ink)] bg-[var(--chip)] px-4 text-base outline-none"
              />
              <button
                type="button"
                onClick={submitCustom}
                aria-label={
                  customGroup === "artists"
                    ? "添加为偏好画师"
                    : customGroup === "series"
                      ? "添加为偏好系列"
                      : "添加为偏好角色"
                }
                style={{
                  backgroundColor:
                    PREF_META[
                      customGroup === "artists"
                        ? "artist"
                        : customGroup === "series"
                          ? "series"
                          : "character"
                    ].badge,
                }}
                className="min-h-11 shrink-0 rounded-full border border-[var(--ink)] px-5 text-sm font-bold text-white"
              >
                添加
              </button>
            </div>
            {customError && (
              <p role="status" className="mt-2 text-xs font-bold text-[var(--marvel)]">
                {customError}
              </p>
            )}
            </>
            )}
          </section>
          )}

          {error && (
            <p role="status" className="mt-4 text-sm font-bold text-[var(--marvel)]">
              {error}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

function mergeNames(...lists: string[][]): string[] {
  const result: string[] = [];
  for (const list of lists) {
    for (const name of list) {
      if (!result.includes(name)) result.push(name);
    }
  }
  return result;
}
