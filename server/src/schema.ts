// Drizzle schema for the comic recommendation wall.
//
// One row per recommended comic. `date` is the recommendation date
// (YYYY-MM-DD, a plain calendar date). Covers live either as a bundled
// client asset (`cover_asset`, used by the first issue) or as an owned
// blob (`cover_blob_key`, uploaded by add_recommendation). Interior-page
// previews follow the same split: `preview_items` is a JSON array of
// { blobKey } / { asset } entries in display order. `characters` is a
// JSON array of main-character names (Chinese), `art_style` a short
// label like 「细腻写实」. `status` is the user's own mark:
// none / want （想看） / read （看过）.
//
// `character_preferences` holds the user's favourite characters, one row
// per (publisher, name); the daily pick task reads them through
// get_character_preferences.

import {
  integer,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

export interface PreviewItem {
  blobKey?: string;
  asset?: string;
}

export const recommendations = sqliteTable("recommendations", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  date: text("date").notNull(),
  publisher: text("publisher", { enum: ["DC", "Marvel"] }).notNull(),
  titleZh: text("title_zh").notNull(),
  titleEn: text("title_en").notNull(),
  creators: text("creators").notNull(),
  startFrom: text("start_from").notNull(),
  synopsis: text("synopsis").notNull(),
  reason: text("reason").notNull(),
  coverBlobKey: text("cover_blob_key"),
  coverAsset: text("cover_asset"),
  characters: text("characters", { mode: "json" })
    .$type<string[]>()
    .notNull()
    .default([]),
  artStyle: text("art_style"),
  artist: text("artist"),
  // 亮点标签：故事好 / 画得好 / 点子新（可多选）。
  highlightTags: text("highlight_tags", { mode: "json" })
    .$type<string[]>()
    .notNull()
    .default([]),
  previewItems: text("preview_items", { mode: "json" })
    .$type<PreviewItem[]>()
    .notNull()
    .default([]),
  // 讨论度 (buzz): 0-100 score for discussion in the past 14 days only
  // (item count tiers 50 + interaction 30 + event driver 20). Null when
  // not researched yet; label is derived from the score.
  buzzScore: integer("buzz_score"),
  buzzBasis: text("buzz_basis"),
  buzzCheckedAt: text("buzz_checked_at"),
  status: text("status", { enum: ["none", "want", "read", "skip"] })
    .notNull()
    .default("none"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const characterPreferences = sqliteTable("character_preferences", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  publisher: text("publisher", { enum: ["DC", "Marvel"] }).notNull(),
  name: text("name").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Favourite interior artists (matched against recommendations.artist).
export const artistPreferences = sqliteTable("artist_preferences", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Favourite series by name (e.g. 示例系列, any publisher incl. Image):
// the calendar backfills that series' upcoming issues, reprints and
// specials, attributed via releases.series_preference.
export const seriesPreferences = sqliteTable("series_preferences", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// 自己加过的偏好名字登记表：凡是选过的名字（角色/画师/系列）都记一
// 笔，取消选择后名字还留在偏好面板里当未选 chip，再点一次就恢复——
// 自定义名字不在预置名单里，不登记的话一点取消就从界面消失、只能
// 重打（2026-12-20 维护者 反馈 示例系列、示例画师点没了）。只有
// forget_preference_name（未选 chip 上的 ×）才删登记。
export const preferenceNames = sqliteTable(
  "preference_names",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    groupKey: text("group_key", {
      enum: ["dc", "marvel", "artists", "series"],
    }).notNull(),
    name: text("name").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    uniqueIndex("preference_names_group_name_unique").on(
      table.groupKey,
      table.name,
    ),
  ],
);

// 偏好核查登记（增量补书）：每个偏好（角色/画师/系列）最近一次被
// 补书任务查完的时间，finish_calendar_refresh 收尾时写入。手动刷新
// 只查登记里没有（新增）或日历里还没覆盖的偏好，不全量重查已有
// 偏好；每日 08:55 全量查并刷新全部登记。偏好被取消选择时登记
// 一并删（savePreferences 清理），重新加回按新增处理。
export const preferenceChecks = sqliteTable(
  "preference_checks",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    groupKey: text("group_key", {
      enum: ["character", "artist", "series"],
    }).notNull(),
    name: text("name").notNull(),
    checkedAt: integer("checked_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    uniqueIndex("preference_checks_group_name_unique").on(
      table.groupKey,
      table.name,
    ),
  ],
);

// Midtown Comics （中城漫画） price-drop tracking, fed by the daily
// ~14:00 check task through add_midtown_deal. Prices are integer cents
// (USD). `publisher` is the filter bucket (DC / Marvel / Other) and
// `publisher_label` what the page shows (e.g. BOOM!). Covers follow the
// same split as recommendations: bundled asset for the seed issue, owned
// blob for later deals. `characters` / `artist` feed the preference-hit
// match against character_preferences / artist_preferences. Expired
// deals are not kept: rows with `status` 'expired' or a passed
// `expires_at` are deleted (list prunes them, writing expired deletes).
export const midtownDeals = sqliteTable("midtown_deals", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  publisher: text("publisher", { enum: ["DC", "Marvel", "Other"] }).notNull(),
  publisherLabel: text("publisher_label").notNull(),
  coverBlobKey: text("cover_blob_key"),
  coverAsset: text("cover_asset"),
  originalPriceCents: integer("original_price_cents").notNull(),
  salePriceCents: integer("sale_price_cents").notNull(),
  discountPercent: integer("discount_percent").notNull(),
  productUrl: text("product_url").notNull(),
  foundDate: text("found_date").notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
  characters: text("characters", { mode: "json" })
    .$type<string[]>()
    .notNull()
    .default([]),
  artist: text("artist"),
  status: text("status", { enum: ["active", "expired"] })
    .notNull()
    .default("active"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Site-wide Midtown sale banner (e.g. Holiday Blowout up to 75% off).
// The newest unexpired row is shown at the top of the deals tab;
// expired banner rows are pruned on list.
export const midtownPromos = sqliteTable("midtown_promos", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  subtitle: text("subtitle"),
  discountPercent: integer("discount_percent"),
  url: text("url").notNull(),
  foundDate: text("found_date").notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// 新刊日历：偏好角色 + 偏好画师 + 偏好系列的新书发售时间，由每日
// 任务通过 add_release 更新，同书名+发售日幂等。`character` 是中文
// 角色名（如 超人），`artist_preference` 是偏好画师名（如 Dexter
// Soy），`series_preference` 是偏好系列名（如 示例系列，非 DC/
// Marvel 也行）；一条至少挂一种归属，也可以多挂（偏好画师画偏好
// 角色的书、偏好系列同时命中偏好画师等）。
// 前端按当前偏好过滤显示；发售日已过的条目直接删除，不保留
// （维护者 的过期规则）。偏好移除后专属条目删除、双归属的保留。
// `variants` 是变体封面 JSON 数组（主封面+变体，详情画廊展示），封面图
// 同样分打包资源（asset，种子）/ owned blob（blobKey，后续写入）两种。
export interface ReleaseVariant {
  name: string;
  artist: string | null;
  priceCents: number | null;
  kind: string | null;
  blobKey?: string;
  asset?: string;
  // 单张变体升值潜力：0-100 分（等级高/中/低派生）+ 一句理由。
  // 口径 v2（2026-12-19 维护者 定）：激励比例不计分（比例版本身就
  // 贵、价格已反映稀缺，涨是跟随大盘），只看封面画师+画面本身+
  // 话题讨论；比例只留在 kind 里作信息展示。criteriaVersion 缺省
  // 或 <2 是旧口径评估，展示层隐藏、欠账逻辑判重评。随变体按名
  // 合并，省略不清；未评估缺省。
  appreciation?: { score: number; basis: string; criteriaVersion?: number };
  // 二级价（eBay 已成交）：只查已标想预定 + 偏好画师变体、发售后
  // 7 天内，每日刷新查一次（set_variant_secondary_price 写入）。
  // priceCents 为空 = 查过但无可靠成交，界面不显示、不编价；
  // checkedAt 记最近一次查的日期，防同一天重复派任务。发售后条目
  // 本应按过期规则删除，这类已标偏好画师变体的书保留到发售+7 天，
  // 让二级价有地方显示，之后照常删。
  secondary?: {
    priceCents: number | null;
    soldDate: string | null;
    condition: string | null;
    sourceUrl: string | null;
    checkedAt: string;
  };
}

// 升值潜力多维度评估：五维度各 0-20，总分 100 = 五维之和。
// 每维 basis 写查到的具体事实；无证据给低分并在 basis 注明。
export interface AppreciationDimension {
  score: number;
  basis: string;
}

export interface AppreciationDimensions {
  // 话题讨论：近 14 天论坛/社媒热度、梗、争议（与 buzz 同窗口）。
  topicBuzz: AppreciationDimension;
  // 封面画师：只看市场热度（人气、粉丝盘、其变体二级市场表现）；
  // v3 起不用用户偏好加权。
  coverArtist: AppreciationDimension;
  // 画面本身：构图/角色姿态/出圈潜力/名场面复刻，依据封面图与
  // 社媒反馈判断。
  coverArt: AppreciationDimension;
  // 关键性：首登场/起源/大事件关键期/周年里程碑号。
  keyIssue: AppreciationDimension;
  // 系列/角色热度：系列势头、影视/游戏带动等。
  seriesHeat: AppreciationDimension;
}

export const releases = sqliteTable("releases", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  publisher: text("publisher", { enum: ["DC", "Marvel", "Other"] }).notNull(),
  publisherLabel: text("publisher_label").notNull(),
  character: text("character"),
  artistPreference: text("artist_preference"),
  seriesPreference: text("series_preference"),
  releaseDate: text("release_date").notNull(),
  // FOC (Final Order Cutoff) 出版社截止日 YYYY-MM-DD（通常周一），
  // 与发售日同表同日历：同一本书两个时间点。只写核实过的，未核实留
  // null 显示「预定截止未公布」，不按规律推算。店里每周日截止
  // （维护者 2026-12-19 定）：实际能预定的最后一天是 foc_date 之前
  // 那个周日，页面/统计/欠评范围都按这个实际截止日换算，已截止的
  // 不进本周/本月统计。实际截止已过不删书，发售日已过才删。
  focDate: text("foc_date"),
  // 手动/补数可录的目录元数据：LOCG 编号、版次（如 First Printing）、
  // 封面状态（covered 已公布有图 / pending 待补 / unpublished 未公布）。
  locgId: text("locg_id"),
  edition: text("edition"),
  coverStatus: text("cover_status"),
  // 讨论度 (buzz)，口径与推荐墙一致：只看近 14 天论坛/社媒讨论，
  // 数量 50 + 互动 30 + 事件 20。由每日补数任务给未来两周发售 /
  // FOC 未到的新刊查并经 add_release 写入；未查留 null 不显示。
  buzzScore: integer("buzz_score"),
  buzzBasis: text("buzz_basis"),
  buzzCheckedAt: text("buzz_checked_at"),
  // 讨论度口径版本：v3 = 只看市场、不考虑用户偏好。null 或 <3 是旧口径，
  // 列表隐藏旧分，窗口任务按“旧口径待重查”重新查证覆盖。
  buzzCriteriaVersion: integer("buzz_criteria_version"),
  // 升值空间预测：0-100 潜力分 + 一句话依据，等级（低/中/高/很高）由
  // 分数派生。多维度评估（appreciation_dimensions，五维各 0-20）写入
  // 时总分由服务端按五维之和落 appreciation_score，保证拆解与总分
  // 一致；旧数据只有总分/依据、无维度，详情照常显示并提示待重评。
  // 依据只写查到的具体事实，不编印量/价格；未评估留 null 不显示。
  // 独立快速通道评估（refresh_appreciation）：只评已标想预定 +
  // FOC 未来 14 天内未截止的书，一批任务复用已有 buzz/字段逐本
  // 写回；其余待评，临近截止时再评。
  appreciationScore: integer("appreciation_score"),
  appreciationBasis: text("appreciation_basis"),
  appreciationCheckedAt: text("appreciation_checked_at"),
  // 整本升值口径版本：与讨论度共用 SCORE_CRITERIA_VERSION。旧口径分不展示、
  // 进快速评估重评队列；单张变体的版本仍存在 variants[].appreciation。
  appreciationCriteriaVersion: integer("appreciation_criteria_version"),
  appreciationDimensions: text("appreciation_dimensions", { mode: "json" })
    .$type<AppreciationDimensions>(),
  kind: text("kind", { enum: ["单刊", "合订本", "特别篇"] })
    .notNull()
    .default("单刊"),
  priceCents: integer("price_cents"),
  creators: text("creators"),
  note: text("note"),
  variants: text("variants", { mode: "json" })
    .$type<ReleaseVariant[]>()
    .notNull()
    .default([]),
  // 核查留痕（省 token，2026-12-20）：verified_at 是补书任务最近一次
  // 到来源页核对过这本（变体/FOC/发售日）的日期，每日窗口按它节流
  // ——临近截止/发售（7 天内）每天查，其余 3 天查一次，不再天天把
  // 4 周窗口全部重开一遍。cover_checked_at 是最近一次查过缺图变体
  // 封面的日期：查过但来源还没公布图的，7 天内（临近发售 2 天）
  // 不再进封面欠账清单，免得每次手动刷新都重派同一批查不到的图。
  verifiedAt: text("verified_at"),
  coverCheckedAt: text("cover_checked_at"),
  sourceName: text("source_name").notNull(),
  sourceUrl: text("source_url").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// 想预定的变体：用户在新刊详情封面画廊里星标的变体，一条一个标记。
// 独立成表、不进 releases.variants JSON——日历刷新补书、变体封面/价格
// 更新（add_release 按名合并）都冲不掉标记。身份是书名+变体名（小写
// key，与变体按名合并同一口径），不挂 releases.id：条目因偏好移除被
// 删、之后重新入历，标记还在；发售日改期也不丢。title / variant_name /
// release_date 存展示副本，release_date 只用来在发售日已过时清掉过期
// 标记（沿用日历过期规则）。
export const variantPreorderMarks = sqliteTable(
  "variant_preorder_marks",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    titleKey: text("title_key").notNull(),
    title: text("title").notNull(),
    releaseDate: text("release_date").notNull(),
    variantKey: text("variant_key").notNull(),
    variantName: text("variant_name").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    uniqueIndex("variant_preorder_marks_book_variant_unique").on(
      table.titleKey,
      table.variantKey,
    ),
  ],
);

// 「已确定购入」的变体：已收藏只认这张表，不再把想预定星标当收藏。
// 和想预定一样按书名 + 变体名持久化，刷新日历、改偏好都不会丢；
// list_releases 把它展开成 variants[].purchased。已收藏的刊即使发售
// 过去、偏好后来改掉，也保留在列表里（list_releases / refresh_calendar
// 的日历清理都会放过有 purchased 标记的书）。
export const variantPurchaseMarks = sqliteTable(
  "variant_purchase_marks",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    titleKey: text("title_key").notNull(),
    title: text("title").notNull(),
    releaseDate: text("release_date").notNull(),
    variantKey: text("variant_key").notNull(),
    variantName: text("variant_name").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    uniqueIndex("variant_purchase_marks_book_variant_unique").on(
      table.titleKey,
      table.variantKey,
    ),
  ],
);

// 已确定购入后的买书记录 / 到货阅读进度：一本刊一行（按书名 key）。
// 只在已收藏里有 purchased 标记的书上展示；stage 是阅读闭环，
// 其余是购买台账（日期 / 实付与币种 / 渠道 / 评分 / 短评）。
// 评级、签名、品相、存放位置和数量都是可选字段：旧记录默认未评级、
// 数量 1、币种 USD；收藏快照同步不会碰 purchase_records。
export const purchaseRecords = sqliteTable("purchase_records", {
  titleKey: text("title_key").primaryKey(),
  title: text("title").notNull(),
  releaseDate: text("release_date").notNull(),
  purchasedAt: text("purchased_at"),
  priceCents: integer("price_cents"),
  channel: text("channel"),
  stage: text("stage", {
    enum: ["ordered", "arrived", "reading", "read"],
  })
    .notNull()
    .default("ordered"),
  rating: integer("rating"),
  note: text("note"),
  gradingCompany: text("grading_company", {
    enum: ["CGC", "CBCS", "PGX"],
  }),
  grade: real("grade"),
  certNumber: text("cert_number"),
  signedBy: text("signed_by"),
  signatureAuth: text("signature_auth", {
    enum: ["SS", "COA", "未认证"],
  }),
  conditionGrade: text("condition_grade", {
    enum: [
      "NM",
      "NM-",
      "VF/NM",
      "VF",
      "VF-",
      "FN/VF",
      "FN",
      "FN-",
      "VG",
      "GD",
      "FR",
      "PR",
    ],
  }),
  storageLocation: text("storage_location"),
  // 收藏进阶：待付金额（按 purchase currency 的 cents）、预计到货日、
  // 出售状态与成交价（另记成交币种）、卖家备注。
  unpaidPriceCents: integer("unpaid_price_cents"),
  expectedArrivalDate: text("expected_arrival_date"),
  saleStatus: text("sale_status", {
    enum: ["holding", "for_sale", "sold"],
  })
    .notNull()
    .default("holding"),
  soldPriceCents: integer("sold_price_cents"),
  soldCurrency: text("sold_currency", {
    enum: ["USD", "CNY", "HKD", "JPY", "EUR"],
  })
    .notNull()
    .default("USD"),
  seller: text("seller"),
  quantity: integer("quantity").notNull().default(1),
  currency: text("currency", {
    enum: ["USD", "CNY", "HKD", "JPY", "EUR"],
  })
    .notNull()
    .default("USD"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// 新刊日历自动补数状态（单行，id=1）：refresh_calendar 用它判断数据是否
// 超过 24 小时没查、以及是否已有补数后台任务在跑（防重复派任务）。
// last_checked_at 由补数任务收尾时调 finish_calendar_refresh 写入；
// pending_characters / pending_artists / pending_series 是正在补的
// 角色/画师/系列名 JSON 数组。
export const calendarRefreshState = sqliteTable("calendar_refresh_state", {
  id: integer("id").primaryKey(),
  lastCheckedAt: integer("last_checked_at", { mode: "timestamp_ms" }),
  lastSpawnedAt: integer("last_spawned_at", { mode: "timestamp_ms" }),
  pendingCharacters: text("pending_characters", { mode: "json" })
    .$type<string[]>()
    .notNull()
    .default([]),
  pendingArtists: text("pending_artists", { mode: "json" })
    .$type<string[]>()
    .notNull()
    .default([]),
  pendingSeries: text("pending_series", { mode: "json" })
    .$type<string[]>()
    .notNull()
    .default([]),
  // 已收藏系列高价期刊查价任务最近一次派发时间：每周刷新价格，
  // refresh_calendar 用它做闸门（新加系列没数据时放宽到 24 小时）。
  seriesPriceSpawnedAt: integer("series_price_spawned_at", {
    mode: "timestamp_ms",
  }),
});

// 已收藏系列的高价期刊：关键期号/首登场/高价与独占变体，一条一本
// （同一系列同标题幂等）。price_cents 是最近可靠成交价（高成交），
// fmv_cents 是来源给的当前估值（CovrPrice FMV），两者都可空——
// 没查到可靠成交就不写价、界面留空，绝不拿挂牌价凑。trend_percent
// 带符号涨跌幅%，trend_basis 写清时间窗与来源口径。condition 品相
// （裸本 NM / 评级 9.8 等）。source_date 是来源数据日期（周榜为
// 该周周日），checked_at 是最近一次核查日期，每周刷新任务更新。
// 系列从偏好里移除时条目保留（重新加回还在），界面只按当前偏好展示。
export const seriesKeyIssues = sqliteTable(
  "series_key_issues",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    seriesName: text("series_name").notNull(),
    seriesKey: text("series_key").notNull(),
    title: text("title").notNull(),
    titleKey: text("title_key").notNull(),
    kind: text("kind", {
      enum: ["首登场", "关键期号", "独占变体", "高价变体"],
    }).notNull(),
    note: text("note"),
    coverBlobKey: text("cover_blob_key"),
    coverAsset: text("cover_asset"),
    priceCents: integer("price_cents"),
    fmvCents: integer("fmv_cents"),
    condition: text("condition"),
    trendPercent: real("trend_percent"),
    trendBasis: text("trend_basis"),
    sourceName: text("source_name").notNull(),
    sourceDate: text("source_date"),
    sourceUrl: text("source_url").notNull(),
    checkedAt: text("checked_at").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    uniqueIndex("series_key_issues_series_title_unique").on(
      table.seriesKey,
      table.titleKey,
    ),
  ],
);

// 升值潜力快速评估状态（单行，id=1）：与全量补书任务完全独立。
// refresh_appreciation 只评已标想预定 + FOC 未来 14 天内未截止的书，
// 一批派一个后台任务、逐本写回；pending_titles 是本批书名，total 是
// 本批总数，界面进度「已评 X/共 Y」= total - 本批里仍欠评的本数，
// 不用任务逐本汇报。finish_appreciation_refresh 清空 pending。
export const appreciationRefreshState = sqliteTable(
  "appreciation_refresh_state",
  {
    id: integer("id").primaryKey(),
    pendingTitles: text("pending_titles", { mode: "json" })
      .$type<string[]>()
      .notNull()
      .default([]),
    total: integer("total").notNull().default(0),
    spawnedAt: integer("spawned_at", { mode: "timestamp_ms" }),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
  },
);

// 近期热炒：二手市场价格被炒高的漫画记录（只展示、不推荐购买），由每周
// 任务通过 add_hot_comic 更新，同书名幂等。checked_at 超过 14 天未更新
// 的直接删除，不保留。价格走势小箭头：trend_direction up/down/flat +
// trend_percent 带符号涨跌幅%（涨正跌负，可空）+ trend_basis 一句依据
// （写清时间窗；成交量涨幅必须注明是量非价）。只有可靠数据才写，
// 证据不足三列全 null，界面不显示箭头、不编。
export const hotComics = sqliteTable("hot_comics", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  publisher: text("publisher", { enum: ["DC", "Marvel", "Other"] }).notNull(),
  publisherLabel: text("publisher_label").notNull(),
  reason: text("reason").notNull(),
  priceEvidence: text("price_evidence").notNull(),
  trendDirection: text("trend_direction", {
    enum: ["up", "down", "flat"],
  }),
  trendPercent: real("trend_percent"),
  trendBasis: text("trend_basis"),
  sourceName: text("source_name").notNull(),
  sourceDate: text("source_date"),
  sourceUrl: text("source_url").notNull(),
  checkedAt: text("checked_at").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
