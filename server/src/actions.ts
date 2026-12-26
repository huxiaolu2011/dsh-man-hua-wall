// Actions for the comic recommendation wall （漫画推荐墙）.
//
// - list_recommendations: the whole wall, newest date first, plus counts.
//   Each item carries characters, art_style and preview_images
//   (interior pages; url for blob-stored pages, asset key for the
//   first issue's bundled pages, resolved by the client).
// - set_status: mark one comic 想看 / 看过 / 未标记 (persisted).
// - add_recommendation: external entry point for the daily push task to
//   put a new comic on the wall. Idempotent on (date + title_en,
//   case-insensitive): a repeat call updates the row and keeps the
//   user's status mark instead of creating a duplicate. Cover and
//   preview pages may be passed as base64 (a {"$file": path} argument
//   also arrives as base64) and are stored as owned blobs. Optional
//   fields (characters / art_style / preview_images) may be omitted by
//   older callers; empty values never clear what's already stored.
// - set_variant_preorder: star/unstar one 新刊日历 variant as 想预定.
//   Marks live in their own table keyed by book title + variant name,
//   so calendar refreshes and variant updates never wipe them;
//   list_releases joins them onto each variant as want_preorder, and
//   derives previous_marked_issue （同系列缺期提醒） from them.
// - set_variant_purchased: mark/unmark one 新刊日历 variant as 已确定购入.
//   已收藏（favorites）只认这个标记，与想预定分开；list_releases
//   joins it as variants[].purchased. Purchased books survive calendar
//   pruning and release-date cleanup so they remain in 已收藏.
// - set_variant_secondary_price: eBay sold price for a starred
//   preferred-artist variant within 7 days after release (checked by
//   a small task refresh_calendar spawns daily); no reliable sale
//   records the check and leaves the gallery empty.
// - get_character_preferences / set_character_preferences: the user's
//   favourite characters grouped by publisher. The daily pick task
//   reads them to bias its choices; the page writes them.

import { defineAction, z, type ActionsModule, type Ctx } from "./sdk-shim";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";
import type {
  AppreciationDimensions,
  PreviewItem,
  ReleaseVariant,
} from "./schema";

const publisherInput = z
  .enum(["DC", "Marvel", "dc", "marvel", "漫威"])
  .transform((value): "DC" | "Marvel" =>
    value === "DC" || value === "dc" ? "DC" : "Marvel",
  );

const purchaseGradingCompanyInput = z.enum(["CGC", "CBCS", "PGX"]);
const purchaseSignatureAuthInput = z.enum(["SS", "COA", "未认证"]);
const purchaseConditionGradeInput = z.enum([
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
]);
const purchaseCurrencyInput = z.enum(["USD", "CNY", "HKD", "JPY", "EUR"]);
const characterName = z.string().trim().min(1).max(50);

const previewImageInput = z.union([
  // Raw base64 or a data URL; a {"$file": path} argument also arrives
  // in this form, exactly like cover_base64.
  z.string().max(14_000_000),
  z.object({
    base64: z.string().max(14_000_000),
    content_type: z.string().max(100).optional(),
  }),
]);

const recommendationShape = z.object({
  id: z.number(),
  date: z.string(),
  publisher: z.enum(["DC", "Marvel"]),
  title_zh: z.string(),
  title_en: z.string(),
  creators: z.string(),
  start_from: z.string(),
  synopsis: z.string(),
  reason: z.string(),
  cover_url: z.string().nullable(),
  cover_asset: z.string().nullable(),
  characters: z.array(z.string()),
  art_style: z.string().nullable(),
  artist: z.string().nullable(),
  highlight_tags: z.array(z.string()),
  preview_images: z.array(
    z.object({
      url: z.string().nullable(),
      asset: z.string().nullable(),
    }),
  ),
  status: z.enum(["none", "want", "read", "skip"]),
  buzz_score: z.number().nullable(),
  buzz_label: z.string().nullable(),
  buzz_basis: z.string().nullable(),
  buzz_checked_at: z.string().nullable(),
});

const characterPreferencesShape = z.object({
  dc: z.array(z.string()),
  marvel: z.array(z.string()),
});

const preferencesShape = z.object({
  dc: z.array(z.string()),
  marvel: z.array(z.string()),
  artists: z.array(z.string()),
  series: z.array(z.string()),
  // 自己加过的名字登记：取消选择后名字还留着（未选 chip），再点
  // 恢复；只有 forget_preference_name 才删。known 含当前已选。
  known: z.object({
    dc: z.array(z.string()),
    marvel: z.array(z.string()),
    artists: z.array(z.string()),
    series: z.array(z.string()),
  }),
});

const midtownDealShape = z.object({
  id: z.number(),
  title: z.string(),
  publisher: z.enum(["DC", "Marvel", "Other"]),
  publisher_label: z.string(),
  cover_url: z.string().nullable(),
  cover_asset: z.string().nullable(),
  original_price: z.number(),
  sale_price: z.number(),
  discount_percent: z.number(),
  savings: z.number(),
  product_url: z.string(),
  found_date: z.string(),
  expires_at: z.string().nullable(),
  characters: z.array(z.string()),
  artist: z.string().nullable(),
  preference_hit: z.boolean(),
  // Hit names split by preference type so the page can badge 角色 and
  // 画师 hits differently; preference_hits keeps the merged list
  // (artists prefixed 「画师 」) for older cached responses.
  preference_character_hits: z.array(z.string()),
  preference_artist_hits: z.array(z.string()),
  preference_series_hits: z.array(z.string()),
  preference_hits: z.array(z.string()),
  // Same book on the 新刊日历 (title match), or null. The deals tab
  // badges it 「日历上有」 so a discount on a book already tracked for
  // preorder/release stands out.
  calendar_match: z
    .object({
      title: z.string(),
      character: z.string().nullable(),
      artist_preference: z.string().nullable(),
      series_preference: z.string().nullable(),
      release_date: z.string(),
    })
    .nullable(),
});

const midtownPromoShape = z.object({
  id: z.number(),
  title: z.string(),
  subtitle: z.string().nullable(),
  discount_percent: z.number().nullable(),
  url: z.string(),
  found_date: z.string(),
  expires_at: z.string().nullable(),
});

const hotComicShape = z.object({
  id: z.number(),
  title: z.string(),
  publisher: z.enum(["DC", "Marvel", "Other"]),
  publisher_label: z.string(),
  reason: z.string(),
  price_evidence: z.string(),
  // 价格走势小箭头：只有可靠数据才有，证据不足为 null（界面不显示）。
  // percent 带符号（涨正跌负），可空（只知方向不知幅度）；basis 一句
  // 依据，成交量涨幅在 basis 里注明是量非价。
  trend: z
    .object({
      direction: z.enum(["up", "down", "flat"]),
      percent: z.number().nullable(),
      basis: z.string(),
    })
    .nullable(),
  source_name: z.string(),
  source_date: z.string().nullable(),
  source_url: z.string(),
  checked_at: z.string(),
});

// 升值潜力多维度拆解（口径 v2）：话题讨论/封面画师/画面本身/
// 关键性/系列角色热度，五维各 0-20，总分 100 = 五维之和；每维
// basis 写查到的事实。激励比例不计分。旧口径评估（旧维度键或
// 只有总分）一律 null，待按新口径重评。
const appreciationDimensionShape = z.object({
  score: z.number(),
  basis: z.string(),
});
const appreciationDimensionsShape = z
  .object({
    topic_buzz: appreciationDimensionShape,
    cover_artist: appreciationDimensionShape,
    cover_art: appreciationDimensionShape,
    key_issue: appreciationDimensionShape,
    series_heat: appreciationDimensionShape,
  })
  .nullable();

const releaseShape = z.object({
  id: z.number(),
  title: z.string(),
  publisher: z.enum(["DC", "Marvel", "Other"]),
  publisher_label: z.string(),
  // Preference attribution: preferred character (Chinese name),
  // preferred artist and/or preferred series; at least one is set on
  // every entry.
  character: z.string().nullable(),
  artist_preference: z.string().nullable(),
  series_preference: z.string().nullable(),
  release_date: z.string(),
  foc_date: z.string().nullable(),
  locg_id: z.string().nullable(),
  edition: z.string().nullable(),
  cover_status: z.enum(["covered", "pending", "unpublished"]).nullable(),
  kind: z.enum(["单刊", "合订本", "特别篇"]),
  price: z.number().nullable(),
  creators: z.string().nullable(),
  note: z.string().nullable(),
  variants: z.array(
    z.object({
      name: z.string(),
      artist: z.string().nullable(),
      price: z.number().nullable(),
      kind: z.string().nullable(),
      cover_url: z.string().nullable(),
      cover_asset: z.string().nullable(),
      // The user's 想预定 star on this variant (set_variant_preorder).
      want_preorder: z.boolean(),
      // 已确定购入（set_variant_purchased）——已收藏只认这个，不是想预定。
      purchased: z.boolean(),
      // 单张变体升值潜力 (0-100, label 高/中/低 derived) + one-line
      // reason; null until assessed.
      appreciation_score: z.number().nullable(),
      appreciation_label: z.string().nullable(),
      appreciation_basis: z.string().nullable(),
      // 评估口径版本；<2 是旧口径（比例计过分），分数已置 null。
      appreciation_criteria_version: z.number().nullable(),
      // 二级价（eBay 已成交，USD）：只查已标想预定 + 偏好画师变体、
      // 发售后 7 天内；无可靠成交 price 为 null 不显示，checked_at
      // 是最近一次查的日期（查过无成交也记，防重复派任务）。
      secondary_price: z.number().nullable(),
      secondary_sold_date: z.string().nullable(),
      secondary_condition: z.string().nullable(),
      secondary_source_url: z.string().nullable(),
      secondary_checked_at: z.string().nullable(),
    }),
  ),
  // 同系列缺期提醒：用户标过同系列更早一期（书名去期号匹配）时，
  // 这里是标过的最近一期期号；没标过同系列为 null。卡片标
  // 「你标过上一期」，本周小结数未标的下一期。
  previous_marked_issue: z.number().nullable(),
  // 已确定购入后的买书记录 / 到货阅读进度（purchase_records 一行）。
  purchase_record: z
    .object({
      stage: z.enum(["ordered", "arrived", "reading", "read"]),
      purchased_at: z.string().nullable(),
      price: z.number().nullable(),
      channel: z.string().nullable(),
      rating: z.number().nullable(),
      note: z.string().nullable(),
      grading_company: purchaseGradingCompanyInput.nullable(),
      grade: z.number().nullable(),
      cert_number: z.string().nullable(),
      signed_by: z.string().nullable(),
      signature_auth: purchaseSignatureAuthInput.nullable(),
      condition_grade: purchaseConditionGradeInput.nullable(),
      storage_location: z.string().nullable(),
      quantity: z.number(),
      currency: purchaseCurrencyInput,
      unpaid_price: z.number().nullable(),
      expected_arrival_date: z.string().nullable(),
      sale_status: z.enum(["holding", "for_sale", "sold"]),
      sold_price: z.number().nullable(),
      sold_currency: purchaseCurrencyInput,
      seller: z.string().nullable(),
      updated_at: z.string(),
    })
    .nullable(),
  source_name: z.string(),
  source_url: z.string(),
  verified_at: z.string().nullable(),
  cover_checked_at: z.string().nullable(),
  // 讨论度 (past-14-days buzz, same scale as the wall); null until the
  // daily refresh researches this release.
  buzz_score: z.number().nullable(),
  buzz_label: z.string().nullable(),
  buzz_basis: z.string().nullable(),
  buzz_checked_at: z.string().nullable(),
  buzz_criteria_version: z.number().nullable(),
  // 升值空间预测 (appreciation potential 0-100, label 低/中/高/很高
  // derived from the score); null until the daily refresh assesses it.
  appreciation_score: z.number().nullable(),
  appreciation_label: z.string().nullable(),
  appreciation_basis: z.string().nullable(),
  appreciation_checked_at: z.string().nullable(),
  appreciation_criteria_version: z.number().nullable(),
  appreciation_dimensions: appreciationDimensionsShape,
  // 快速评估队列：pending = 现在欠评（已标想预定或 FOC 未来 14 天内
  // 未截止且没评/旧口径/该重评）；in_batch = 已在本批快速评估任务里。
  // 都为 false 且无分 = 还没到评估窗口，界面显示「待评」。
  appreciation_pending: z.boolean(),
  appreciation_in_batch: z.boolean(),
  // Best current Midtown discount on this same book (title match), or
  // null. The calendar card badges it 「中城 -N%」.
  midtown_deal: z
    .object({
      title: z.string(),
      discount_percent: z.number(),
      original_price: z.number(),
      sale_price: z.number(),
      product_url: z.string(),
    })
    .nullable(),
});

// 已收藏系列高价期刊一行：价格 USD cents，null = 没查到可靠成交。
const seriesKeyIssueShape = z.object({
  id: z.number(),
  series: z.string(),
  title: z.string(),
  kind: z.enum(["首登场", "关键期号", "独占变体", "高价变体"]),
  note: z.string().nullable(),
  cover_url: z.string().nullable(),
  cover_asset: z.string().nullable(),
  price_cents: z.number().nullable(),
  fmv_cents: z.number().nullable(),
  condition: z.string().nullable(),
  trend_percent: z.number().nullable(),
  trend_basis: z.string().nullable(),
  source_name: z.string(),
  source_date: z.string().nullable(),
  source_url: z.string(),
  checked_at: z.string(),
});

// 升值潜力快速评估进度：running 时 done/total 是本批进度（逐本写回、
// 增量显示），due 是现在全部欠评本数（已标想预定 + FOC 未来 14 天内
// 未截止），pending_titles 是本批书单。
const appreciationStatusShape = z.object({
  running: z.boolean(),
  done: z.number(),
  total: z.number(),
  due: z.number(),
  pending_titles: z.array(z.string()),
});

// 升值五维入参（add_release / add_releases / set_appreciation_batch 共用）。
const appreciationDimensionInput = z.object({
  score: z.number().int().min(0).max(20),
  basis: z.string().trim().min(1).max(300),
});
const appreciationDimensionsInput = z.object({
  topic_buzz: appreciationDimensionInput,
  cover_artist: appreciationDimensionInput,
  cover_art: appreciationDimensionInput,
  key_issue: appreciationDimensionInput,
  series_heat: appreciationDimensionInput,
});

// 新刊一条的入参（add_release 单条 / add_releases 批量共用同一份，
// 批量写回省的是逐本 invoke 的往返和重复字段，不是校验）。
const releaseItemSchema = z.object({
  title: z.string().trim().min(1).max(300),
  publisher: z.string().trim().min(1).max(50),
  character: characterName.nullable().optional(),
  artist_preference: z.string().trim().min(1).max(100).nullable().optional(),
  series_preference: z.string().trim().min(1).max(100).nullable().optional(),
  release_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "release_date 必须是 YYYY-MM-DD"),
  foc_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "foc_date 必须是 YYYY-MM-DD")
    .nullable()
    .optional(),
  kind: z.enum(["单刊", "合订本", "特别篇"]).optional(),
  price: z.number().positive().max(100000).optional(),
  creators: z.string().trim().max(200).optional(),
  note: z.string().trim().max(300).optional(),
  locg_id: z.string().trim().max(80).nullable().optional(),
  edition: z.string().trim().max(100).nullable().optional(),
  cover_status: z
    .enum(["covered", "pending", "unpublished"])
    .nullable()
    .optional(),
  variants: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(50),
        artist: z.string().trim().max(100).optional(),
        price: z.number().positive().max(100000).optional(),
        kind: z.string().trim().max(50).optional(),
        // 单张变体升值潜力：分+一句理由一起传；省略不清已评估。
        appreciation_score: z.number().int().min(0).max(100).optional(),
        appreciation_basis: z.string().trim().max(200).optional(),
        cover_base64: z.string().max(14_000_000).optional(),
        cover_content_type: z.string().max(100).optional(),
      }),
    )
    .max(20)
    .optional(),
  source_name: z.string().trim().min(1).max(100),
  source_url: z.string().trim().url().max(1000),
  // 手动添加已收藏：允许已发售日期、允许无偏好归属。只给 UI 用；
  // 普通抓取不传，旧行为不变。
  manual: z.boolean().optional(),
  buzz_score: z.number().int().min(0).max(100).optional(),
  buzz_basis: z.string().trim().max(300).optional(),
  buzz_checked_at: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "buzz_checked_at 必须是 YYYY-MM-DD")
    .optional(),
  // 升值空间预测；null/省略/空 basis 都不清已存评估。
  appreciation_score: z.number().int().min(0).max(100).nullable().optional(),
  appreciation_basis: z.string().trim().max(300).nullable().optional(),
  // 多维度拆解：五维各 0-20 + 逐维依据；传了总分以五维之和为准。
  appreciation_dimensions: appreciationDimensionsInput.nullable().optional(),
  appreciation_checked_at: z
    .string()
    .regex(
      /^\d{4}-\d{2}-\d{2}$/,
      "appreciation_checked_at 必须是 YYYY-MM-DD",
    )
    .nullable()
    .optional(),
});
type ReleaseItemArgs = z.infer<typeof releaseItemSchema>;

// 高价期刊一条的入参（add_series_key_issue / 批量版共用）。
const seriesKeyIssueItemSchema = z.object({
  series: z.string().trim().min(1).max(100),
  title: z.string().trim().min(1).max(200),
  kind: z.enum(["首登场", "关键期号", "独占变体", "高价变体"]),
  note: z.string().trim().max(500).optional(),
  cover_base64: z.string().max(14_000_000).optional(),
  cover_content_type: z.string().max(100).optional(),
  price: z.number().min(0).max(1_000_000).nullable().optional(),
  fmv: z.number().min(0).max(1_000_000).nullable().optional(),
  condition: z.string().trim().max(100).nullable().optional(),
  trend_percent: z.number().min(-100).max(100_000).nullable().optional(),
  trend_basis: z.string().trim().max(500).nullable().optional(),
  source_name: z.string().trim().min(1).max(100),
  source_date: z.string().nullable().optional(),
  source_url: z.string().trim().min(1).max(2000),
  checked_at: z.string(),
});
type SeriesKeyIssueItemArgs = z.infer<typeof seriesKeyIssueItemSchema>;

type RecommendationRow = typeof schema.recommendations.$inferSelect;

interface UpsertInput {
  date: string;
  publisher: "DC" | "Marvel";
  titleZh: string;
  titleEn: string;
  creators: string;
  startFrom: string;
  synopsis: string;
  reason: string;
  coverBlobKey?: string | null;
  coverAsset?: string | null;
  characters?: string[];
  artStyle?: string | null;
  artist?: string | null;
  highlightTags?: string[];
  previewItems?: PreviewItem[];
  buzzScore?: number | null;
  buzzBasis?: string | null;
  buzzCheckedAt?: string | null;
}

export const Actions = {
  list_recommendations: defineAction({
    description:
      "Lists every comic on the recommendation wall, newest date first (DC before Marvel on the same day), with cover URLs, main characters, art-style label, interior-page preview images, the user's 想看/看过/不感兴趣 marks, total/want/read/skipped counts, and the user's preferences ({dc, marvel, artists}) so the page's first screen needs this one request only.",
    request: z.object({}),
    response: z.object({
      items: z.array(recommendationShape),
      stats: z.object({
        total: z.number(),
        want: z.number(),
        read: z.number(),
        skipped: z.number(),
      }),
      preferences: preferencesShape,
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const [rows, preferences] = await Promise.all([
        db
          .select()
          .from(schema.recommendations)
          .orderBy(
            desc(schema.recommendations.date),
            asc(schema.recommendations.publisher),
            asc(schema.recommendations.id),
          ),
        loadPreferences(ctx),
      ]);
      const items = await Promise.all(
        rows.map(async (row) => ({
          id: row.id,
          date: row.date,
          publisher: row.publisher,
          title_zh: row.titleZh,
          title_en: row.titleEn,
          creators: row.creators,
          start_from: row.startFrom,
          synopsis: row.synopsis,
          reason: row.reason,
          cover_url: row.coverBlobKey
            ? await ctx.blobs.getUrl(row.coverBlobKey)
            : null,
          cover_asset: row.coverAsset,
          characters: row.characters ?? [],
          art_style: row.artStyle,
          artist: row.artist,
          highlight_tags: row.highlightTags ?? [],
          preview_images: await Promise.all(
            (row.previewItems ?? []).map(async (item) => ({
              url: item.blobKey ? await ctx.blobs.getUrl(item.blobKey) : null,
              asset: item.asset ?? null,
            })),
          ),
          status: row.status,
          buzz_score: row.buzzScore,
          buzz_label: row.buzzScore === null ? null : buzzLabel(row.buzzScore),
          buzz_basis: row.buzzBasis,
          buzz_checked_at: row.buzzCheckedAt,
        })),
      );
      return {
        items,
        stats: {
          total: rows.length,
          want: rows.filter((row) => row.status === "want").length,
          read: rows.filter((row) => row.status === "read").length,
          skipped: rows.filter((row) => row.status === "skip").length,
        },
        preferences,
      };
    },
  }),

  set_status: defineAction({
    description:
      "Sets the user's mark on one comic: want （想看）, read （看过）, skip （不感兴趣，负反馈，推荐权重会用）, or none to clear it. The mark persists across visits.",
    request: z.object({
      id: z.number().int().positive(),
      status: z.enum(["none", "want", "read", "skip"]),
    }),
    response: z.object({
      id: z.number(),
      status: z.enum(["none", "want", "read", "skip"]),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [updated] = await db
        .update(schema.recommendations)
        .set({ status: args.status, updatedAt: new Date() })
        .where(eq(schema.recommendations.id, args.id))
        .returning();
      if (!updated) {
        throw new Error("这部漫画不在墙上，可能已被移除。");
      }
      ctx.invalidateQueries({ queryKey: ["recommendations"] });
      return { id: updated.id, status: updated.status };
    },
  }),

  add_recommendation: defineAction({
    description:
      "Adds one recommendation to the wall (daily DC/Marvel push). Idempotent on date+English title; repeat updates and keeps the user's 想看/看过 mark. cover_base64 + preview_images (2-3 interior pages; base64/data URL/{base64,content_type}/$file) stored with the artifact. characters （中文名）/art_style/artist optional; omitting/empty keeps stored. buzz_* （讨论度） when researched: PAST 14 DAYS discussion only (Goodreads totals score nothing, basis context only); score=dedicated posts/articles/videos/podcasts tiered to 50 (0=0,1=15,2-3=30,4-6=40,7+=50; check Reddit/social/news/podcasts, count only found) + interaction 0-30 + event driver 0-20; buzz_basis names found items+dates or 「近两周没查到明显讨论」; old classics with no recent discussion honestly score low. Omitting buzz keeps stored.",
    request: z.object({
      date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, "date 必须是 YYYY-MM-DD"),
      publisher: publisherInput,
      title_zh: z.string().trim().min(1).max(200),
      title_en: z.string().trim().min(1).max(300),
      creators: z.string().trim().min(1).max(300),
      start_from: z.string().trim().min(1).max(500),
      synopsis: z.string().trim().min(1).max(2000),
      reason: z.string().trim().min(1).max(2000),
      cover_base64: z.string().max(14_000_000).optional(),
      cover_content_type: z.string().max(100).optional(),
      characters: z.array(characterName).max(12).optional(),
      art_style: z.string().trim().max(50).optional(),
      artist: z.string().trim().max(100).optional(),
      highlight_tags: z
        .array(z.enum(["故事好", "画得好", "点子新"]))
        .max(3)
        .optional(),
      preview_images: z.array(previewImageInput).max(6).optional(),
      buzz_score: z.number().int().min(0).max(100).optional(),
      buzz_basis: z.string().trim().max(300).optional(),
      buzz_checked_at: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, "buzz_checked_at 必须是 YYYY-MM-DD")
        .optional(),
    }),
    response: z.object({
      id: z.number(),
      created: z.boolean(),
      updated: z.boolean(),
    }),
    async handler(ctx, args) {
      assertValidDate(args.date);
      if (args.buzz_checked_at) assertValidDate(args.buzz_checked_at);
      let coverBlobKey: string | null | undefined;
      if (args.cover_base64) {
        const cover = decodeImage(args.cover_base64, args.cover_content_type);
        coverBlobKey = `covers/${args.date}-${slugify(args.title_en)}.${cover.extension}`;
        await ctx.blobs.put(coverBlobKey, cover.bytes, {
          contentType: cover.contentType,
        });
      }
      let previewItems: PreviewItem[] | undefined;
      if (args.preview_images && args.preview_images.length > 0) {
        previewItems = [];
        for (const [index, item] of args.preview_images.entries()) {
          const image =
            typeof item === "string"
              ? decodeImage(item, undefined)
              : decodeImage(item.base64, item.content_type);
          const blobKey = `previews/${args.date}-${slugify(args.title_en)}-${index + 1}.${image.extension}`;
          await ctx.blobs.put(blobKey, image.bytes, {
            contentType: image.contentType,
          });
          previewItems.push({ blobKey });
        }
      }
      const characters = dedupeNames(args.characters ?? []);
      const result = await upsertRecommendation(ctx, {
        date: args.date,
        publisher: args.publisher,
        titleZh: args.title_zh,
        titleEn: args.title_en,
        creators: args.creators,
        startFrom: args.start_from,
        synopsis: args.synopsis,
        reason: args.reason,
        coverBlobKey,
        // A fresh blob cover supersedes any bundled asset cover.
        coverAsset: coverBlobKey ? null : undefined,
        // Empty values mean "not provided": keep what's stored.
        characters: characters.length > 0 ? characters : undefined,
        artStyle: args.art_style ? args.art_style : undefined,
        artist: args.artist ? args.artist : undefined,
        highlightTags: args.highlight_tags?.length ? args.highlight_tags : undefined,
        previewItems,
        buzzScore: args.buzz_score,
        buzzBasis: args.buzz_basis ? args.buzz_basis : undefined,
        buzzCheckedAt: args.buzz_checked_at,
      });
      ctx.invalidateQueries({ queryKey: ["recommendations"] });
      return result;
    },
  }),

  get_character_preferences: defineAction({
    description:
      "Returns the user's favourite characters grouped by publisher ({dc: [...], marvel: [...]}). The daily pick task reads this to bias DC/Marvel choices toward characters the user likes; empty arrays mean no preference set yet.",
    request: z.object({}),
    response: characterPreferencesShape,
    async handler(ctx) {
      const prefs = await loadPreferences(ctx);
      return { dc: prefs.dc, marvel: prefs.marvel };
    },
  }),

  get_preferences: defineAction({
    description:
      "Returns user preferences {dc, marvel, artists, series} （角色中文名 by publisher, 偏好画师， 偏好系列 any publisher e.g. 示例系列) plus known (every name ever added per group; deselected custom names stay for unselected chips). Daily pick task biases choices by this; calendar backfill tracks series. Empty = none set.",
    request: z.object({}),
    response: preferencesShape,
    async handler(ctx) {
      return loadPreferences(ctx);
    },
  }),

  set_character_preferences: defineAction({
    description:
      "Replaces the user's favourite characters with the given DC and Marvel name lists (used by the wall page when the user taps character chips). Returns the saved lists.",
    request: z.object({
      dc: z.array(characterName).max(100),
      marvel: z.array(characterName).max(100),
    }),
    response: characterPreferencesShape,
    async handler(ctx, args) {
      const current = await loadPreferences(ctx);
      const saved = await savePreferences(ctx, {
        dc: args.dc,
        marvel: args.marvel,
        artists: current.artists,
        series: current.series,
      });
      return { dc: saved.dc, marvel: saved.marvel };
    },
  }),

  set_preferences: defineAction({
    description:
      "Replaces all of the user's preferences (DC characters, Marvel characters, favourite interior artists, favourite series by name — any publisher, e.g. 示例系列) with the given lists; used by the wall page when the user taps preference chips or the 喜欢这个画师 button. Omitting series keeps the stored series preferences. Returns the saved preferences.",
    request: z.object({
      dc: z.array(characterName).max(100),
      marvel: z.array(characterName).max(100),
      artists: z.array(z.string().trim().min(1).max(100)).max(100),
      series: z.array(z.string().trim().min(1).max(100)).max(100).optional(),
    }),
    response: preferencesShape,
    async handler(ctx, args) {
      const current = args.series === undefined ? await loadPreferences(ctx) : null;
      return savePreferences(ctx, {
        dc: args.dc,
        marvel: args.marvel,
        artists: args.artists,
        series: args.series ?? current?.series ?? [],
      });
    },
  }),

  add_preferences: defineAction({
    description:
      "Adds preference names without removing any existing ones (merge-add per group: dc / marvel characters, artists, series; every group optional). Use this to add or restore a favourite — e.g. series [\"示例系列\"] — instead of set_preferences, which replaces everything. Added names are also registered in known, so deselecting them later keeps the chip visible. Returns the saved preferences.",
    request: z.object({
      dc: z.array(characterName).max(100).optional(),
      marvel: z.array(characterName).max(100).optional(),
      artists: z.array(z.string().trim().min(1).max(100)).max(100).optional(),
      series: z.array(z.string().trim().min(1).max(100)).max(100).optional(),
    }),
    response: preferencesShape,
    async handler(ctx, args) {
      const current = await loadPreferences(ctx);
      return savePreferences(ctx, {
        dc: [...current.dc, ...(args.dc ?? [])],
        marvel: [...current.marvel, ...(args.marvel ?? [])],
        artists: [...current.artists, ...(args.artists ?? [])],
        series: [...current.series, ...(args.series ?? [])],
      });
    },
  }),

  forget_preference_name: defineAction({
    description:
      "Forgets one remembered preference name (group: dc / marvel / artists / series) so its unselected chip disappears from the preference panel — for cleaning up a typo the user typed. Does not change the current selection; a still-selected name stays listed in known until deselected and forgotten. Returns the saved preferences.",
    request: z.object({
      group: z.enum(["dc", "marvel", "artists", "series"]),
      name: z.string().trim().min(1).max(100),
    }),
    response: preferencesShape,
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db
        .delete(schema.preferenceNames)
        .where(
          and(
            eq(schema.preferenceNames.groupKey, args.group),
            eq(schema.preferenceNames.name, args.name),
          ),
        );
      ctx.invalidateQueries({
        queryKeys: [["recommendations"], ["midtown-deals"]],
      });
      return loadPreferences(ctx);
    },
  }),

  list_midtown_deals: defineAction({
    description:
      "Lists Midtown Comics （中城） price drops, biggest saving first. Expired deals are deleted before listing, never returned. Each deal: title, publisher bucket+label, cover, original/sale USD, discount %, savings, product URL, found date, expiry, preference hits (preference_character_hits/preference_artist_hits/preference_series_hits), calendar_match when the same book is on the 新刊日历. Plus current site-wide promo banner or null, and active count.",
    request: z.object({}),
    response: z.object({
      deals: z.array(midtownDealShape),
      promo: midtownPromoShape.nullable(),
      stats: z.object({ active: z.number() }),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      // One parallel batch instead of prune-then-list serial selects:
      // expired rows are filtered in memory and deleted below (the
      // common no-expiry case does no writes at all).
      const [allRows, promoRowsAll, prefs, releaseRows] = await Promise.all([
        db.select().from(schema.midtownDeals),
        db
          .select()
          .from(schema.midtownPromos)
          .orderBy(desc(schema.midtownPromos.id)),
        loadPreferences(ctx),
        // For the 降价↔日历 cross-mark: same-book title matching runs
        // here so the page needs no extra request.
        db.select().from(schema.releases),
      ]);
      const rows = allRows.filter(
        (row) =>
          row.status !== "expired" &&
          (row.expiresAt === null || row.expiresAt.getTime() > now),
      );
      const expiredRows = allRows.filter((row) => !rows.includes(row));
      const expiredPromos = promoRowsAll.filter(
        (row) => row.expiresAt !== null && row.expiresAt.getTime() <= now,
      );
      if (expiredRows.length > 0 || expiredPromos.length > 0) {
        await deleteExpiredMidtown(ctx, expiredRows, expiredPromos);
      }
      const favCharacters = new Set([...prefs.dc, ...prefs.marvel]);
      const favArtists = new Set(prefs.artists);
      const favSeries = new Set(prefs.series);
      const today = todayInShanghai();
      const upcomingReleases = releaseRows.filter(
        (row) => row.releaseDate >= today,
      );
      const deals = await Promise.all(
        rows.map(async (row) => {
          const calendarMatch = matchReleaseForDeal(row.title, upcomingReleases);
          const characterHits = dedupeNames([
            ...(row.characters ?? []).filter((name) =>
              favCharacters.has(name),
            ),
            // The tracking task doesn't always fill characters; a
            // preferred character's English name in the title (or a
            // calendar match for that character) still counts.
            ...[...favCharacters].filter((name) =>
              titleMentionsCharacter(row.title, name),
            ),
            ...(calendarMatch?.character &&
            favCharacters.has(calendarMatch.character)
              ? [calendarMatch.character]
              : []),
          ]);
          const artistHits = dedupeNames([
            ...(row.artist && favArtists.has(row.artist) ? [row.artist] : []),
            // A calendar match attributed to a preferred artist counts
            // too (the deal itself may not name the artist).
            ...(calendarMatch?.artistPreference &&
            favArtists.has(calendarMatch.artistPreference)
              ? [calendarMatch.artistPreference]
              : []),
          ]);
          // Series hits: the series name in the deal title (word-boundary
          // on the normalized title), or a calendar match attributed to
          // a preferred series.
          const seriesHits = dedupeNames([
            ...[...favSeries].filter((name) =>
              titleMentionsSeries(row.title, name),
            ),
            ...(calendarMatch?.seriesPreference &&
            favSeries.has(calendarMatch.seriesPreference)
              ? [calendarMatch.seriesPreference]
              : []),
          ]);
          const hits = [
            ...characterHits,
            ...artistHits.map((name) => `画师 ${name}`),
            ...seriesHits.map((name) => `系列 ${name}`),
          ];
          return {
            id: row.id,
            title: row.title,
            publisher: row.publisher,
            publisher_label: row.publisherLabel,
            cover_url: row.coverBlobKey
              ? await ctx.blobs.getUrl(row.coverBlobKey)
              : null,
            cover_asset: row.coverAsset,
            original_price: row.originalPriceCents / 100,
            sale_price: row.salePriceCents / 100,
            discount_percent: row.discountPercent,
            savings: (row.originalPriceCents - row.salePriceCents) / 100,
            product_url: row.productUrl,
            found_date: row.foundDate,
            expires_at: row.expiresAt ? row.expiresAt.toISOString() : null,
            characters: row.characters ?? [],
            artist: row.artist,
            preference_hit: hits.length > 0,
            preference_character_hits: characterHits,
            preference_artist_hits: artistHits,
            preference_series_hits: seriesHits,
            preference_hits: hits,
            calendar_match: calendarMatch
              ? {
                  title: calendarMatch.title,
                  character: calendarMatch.character,
                  artist_preference: calendarMatch.artistPreference,
                  series_preference: calendarMatch.seriesPreference,
                  release_date: calendarMatch.releaseDate,
                }
              : null,
          };
        }),
      );
      deals.sort(
        (a, b) =>
          b.savings - a.savings || b.found_date.localeCompare(a.found_date),
      );
      const promoRow = promoRowsAll.find(
        (row) => row.expiresAt === null || row.expiresAt.getTime() > now,
      );
      return {
        deals,
        promo: promoRow
          ? {
              id: promoRow.id,
              title: promoRow.title,
              subtitle: promoRow.subtitle,
              discount_percent: promoRow.discountPercent,
              url: promoRow.url,
              found_date: promoRow.foundDate,
              expires_at: promoRow.expiresAt
                ? promoRow.expiresAt.toISOString()
                : null,
            }
          : null,
        stats: { active: deals.length },
      };
    },
  }),

  add_midtown_deal: defineAction({
    description:
      "Adds/updates one Midtown price drop (daily ~14:00 check). Idempotent on product_url+title. original_price/sale_price USD; discount computed. publisher DC/Marvel/漫威/other label (Other bucket, label kept). Optional cover_base64/$file, characters （中文名）+artist for preference matching, expires_at (ISO with timezone), status active/expired; found_date YYYY-MM-DD. Expired (status or past expires_at) deletes instead of saving (deleted=true).",
    request: z.object({
      title: z.string().trim().min(1).max(300),
      publisher: z.string().trim().min(1).max(50),
      original_price: z.number().positive().max(100000),
      sale_price: z.number().positive().max(100000),
      product_url: z.string().trim().url().max(1000),
      found_date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, "found_date 必须是 YYYY-MM-DD"),
      expires_at: z.string().trim().max(60).optional(),
      cover_base64: z.string().max(14_000_000).optional(),
      cover_content_type: z.string().max(100).optional(),
      characters: z.array(characterName).max(12).optional(),
      artist: z.string().trim().max(100).optional(),
      status: z.enum(["active", "expired"]).optional(),
    }),
    response: z.object({
      id: z.number(),
      created: z.boolean(),
      updated: z.boolean(),
      deleted: z.boolean(),
      discount_percent: z.number(),
    }),
    async handler(ctx, args) {
      assertValidDate(args.found_date);
      if (args.sale_price > args.original_price) {
        throw new Error("现价不能高于原价，请核对价格再写入。");
      }
      const expiresAt = args.expires_at
        ? parseExpiry(args.expires_at)
        : undefined;
      const alreadyExpired =
        args.status === "expired" ||
        (expiresAt !== undefined && expiresAt.getTime() <= Date.now());
      let coverBlobKey: string | undefined;
      if (args.cover_base64 && !alreadyExpired) {
        const cover = decodeImage(args.cover_base64, args.cover_content_type);
        coverBlobKey = `midtown/${args.found_date}-${slugify(args.title)}.${cover.extension}`;
        await ctx.blobs.put(coverBlobKey, cover.bytes, {
          contentType: cover.contentType,
        });
      }
      const result = await upsertMidtownDeal(ctx, {
        title: args.title,
        publisherLabel: args.publisher,
        originalPriceCents: Math.round(args.original_price * 100),
        salePriceCents: Math.round(args.sale_price * 100),
        productUrl: args.product_url,
        foundDate: args.found_date,
        expiresAt,
        coverBlobKey,
        coverAsset: coverBlobKey ? null : undefined,
        characters: dedupeNames(args.characters ?? []),
        artist: args.artist ? args.artist : undefined,
        status: args.status,
      });
      // No invalidateQueries here: background tasks write these in
      // bursts (dozens of rows in seconds); invalidating per write
      // made an open page refetch + re-render + re-cache everything
      // per row and froze the webview. finish_calendar_refresh (or
      // the manual refresh button / staleTime) refreshes once.
      return result;
    },
  }),

  set_midtown_promo: defineAction({
    description:
      "Sets the site-wide Midtown Comics sale banner shown atop the deals tab (e.g. Holiday Blowout up to 75% off), replacing the previous banner. Pass title, url, found_date (YYYY-MM-DD), and optionally subtitle, discount_percent (the headline max percent), expires_at (ISO datetime with timezone).",
    request: z.object({
      title: z.string().trim().min(1).max(200),
      subtitle: z.string().trim().max(300).optional(),
      discount_percent: z.number().int().min(1).max(100).optional(),
      url: z.string().trim().url().max(1000),
      found_date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, "found_date 必须是 YYYY-MM-DD"),
      expires_at: z.string().trim().max(60).optional(),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      assertValidDate(args.found_date);
      const db = ctx.db<typeof schema>();
      const [inserted] = await db
        .insert(schema.midtownPromos)
        .values({
          title: args.title,
          subtitle: args.subtitle ?? null,
          discountPercent: args.discount_percent ?? null,
          url: args.url,
          foundDate: args.found_date,
          expiresAt: args.expires_at ? parseExpiry(args.expires_at) : null,
        })
        .returning();
      if (!inserted) throw new Error("保存大促横幅失败，请重试。");
      // No invalidateQueries here: background tasks write these in
      // bursts (dozens of rows in seconds); invalidating per write
      // made an open page refetch + re-render + re-cache everything
      // per row and froze the webview. finish_calendar_refresh (or
      // the manual refresh button / staleTime) refreshes once.
      return { id: inserted.id };
    },
  }),


  list_hot_comics: defineAction({
    description:
      "Lists 近期热炒 records (secondhand-market price spikes, display only — not buying recommendations), newest checked date first. Entries not updated for over 14 days are deleted from the database before listing, never returned — only current records are kept.",
    request: z.object({}),
    response: z.object({
      items: z.array(hotComicShape),
      stats: z.object({ total: z.number() }),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      const allRows = await db.select().from(schema.hotComics);
      const rows = allRows.filter((row) => !isHotStale(row.checkedAt, now));
      const stale = allRows.filter((row) => isHotStale(row.checkedAt, now));
      if (stale.length > 0) {
        await db.delete(schema.hotComics).where(
          inArray(
            schema.hotComics.id,
            stale.map((row) => row.id),
          ),
        );
      }
      const items = rows.map((row) => ({
        id: row.id,
        title: row.title,
        publisher: row.publisher,
        publisher_label: row.publisherLabel,
        reason: row.reason,
        price_evidence: row.priceEvidence,
        trend:
          row.trendDirection && row.trendBasis
            ? {
                direction: row.trendDirection,
                percent: row.trendPercent,
                basis: row.trendBasis,
              }
            : null,
        source_name: row.sourceName,
        source_date: row.sourceDate,
        source_url: row.sourceUrl,
        checked_at: row.checkedAt,
      }));
      items.sort(
        (a, b) =>
          b.checked_at.localeCompare(a.checked_at) || a.id - b.id,
      );
      return { items, stats: { total: items.length } };
    },
  }),

  add_hot_comic: defineAction({
    description:
      "Adds/updates one 近期热炒 record (weekly market check; display only, never a buying recommendation). Idempotent on title (case-insensitive). title=English name+issue/variant; publisher DC/Marvel/漫威/other label; reason=why it heated up, one line; price_evidence=recent sale prices/gains with condition (raw NM, CGC 9.8…); source_name/source_url/source_date cite the numbers; checked_at=research date. trend {direction up/down/flat, percent signed (omit/null if only direction known), basis naming window} only when the source gives a reliable movement — high sale vs FMV is NOT a trend, never invent a percent; omit/null trend clears the stored arrow. Volume movement counts but basis MUST say 量，非价格. checked_at >14 days ago deletes the record (deleted=true).",
    request: z.object({
      title: z.string().trim().min(1).max(300),
      publisher: z.string().trim().min(1).max(50),
      reason: z.string().trim().min(1).max(500),
      price_evidence: z.string().trim().min(1).max(500),
      // 价格走势：省略/null = 本次无可靠走势，清掉旧箭头（整条替换语义，
      // 与其它必填字段一致，不留过期走势）。
      trend: z
        .object({
          direction: z.enum(["up", "down", "flat"]),
          percent: z.number().min(-100).max(100000).nullable().optional(),
          basis: z.string().trim().min(1).max(200),
        })
        .nullable()
        .optional(),
      source_name: z.string().trim().min(1).max(100),
      source_date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, "source_date 必须是 YYYY-MM-DD")
        .optional(),
      source_url: z.string().trim().url().max(1000),
      checked_at: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, "checked_at 必须是 YYYY-MM-DD"),
    }),
    response: z.object({
      id: z.number(),
      created: z.boolean(),
      updated: z.boolean(),
      deleted: z.boolean(),
    }),
    async handler(ctx, args) {
      assertValidDate(args.checked_at);
      if (args.source_date) assertValidDate(args.source_date);
      const trendPercent = args.trend?.percent ?? null;
      if (
        args.trend &&
        trendPercent !== null &&
        ((args.trend.direction === "up" && trendPercent < 0) ||
          (args.trend.direction === "down" && trendPercent > 0))
      ) {
        throw new Error(
          "trend.percent 要带符号：涨为正、跌为负，方向和符号对不上。",
        );
      }
      const result = await upsertHotComic(ctx, {
        title: args.title,
        publisherLabel: args.publisher,
        reason: args.reason,
        priceEvidence: args.price_evidence,
        trend: args.trend
          ? {
              direction: args.trend.direction,
              percent: trendPercent,
              basis: args.trend.basis,
            }
          : null,
        sourceName: args.source_name,
        sourceDate: args.source_date ?? null,
        sourceUrl: args.source_url,
        checkedAt: args.checked_at,
      });
      // No invalidateQueries here: background tasks write these in
      // bursts (dozens of rows in seconds); invalidating per write
      // made an open page refetch + re-render + re-cache everything
      // per row and froze the webview. finish_calendar_refresh (or
      // the manual refresh button / staleTime) refreshes once.
      return result;
    },
  }),


  add_release: defineAction({
    description:
      "Adds/updates one 新刊日历 entry (upcoming release for a favourite character/artist/series). Idempotent on title+release_date (title case-insensitive). manual=true is for the user's manual 已收藏 add: it allows a past release_date (not deleted) and allows no preference attribution; it does not change normal add_release behavior. character=偏好角色中文名 (same names as preferences;衍生刊也填偏好角色名）, artist_preference=偏好画师名 (interior/main cover/important variant; dual attribution when both apply), series_preference=偏好系列名 (any publisher; reprints/specials count, title them e.g. 示例系列 #1 (3rd Printing)); at least one attribution required on a new entry, omitting keeps stored, null clears. foc_date=verified publisher FOC (usually Monday) — shop deadline is the Sunday before it, page derives it; never estimate foc_date, omit keeps stored, null clears. variants merge by name (omitting variants/a cover never clears); each {name, artist, price USD, kind （主封面/Card Stock/Foil/1:25 激励版…), cover_base64 or $file ≤480px/≤80KB}; only verified variants, published covers must carry the image. buzz_* （讨论度） only for books releasing ≤14d or shop deadline not passed: past-14-days discussion only, forums AND social (Reddit/X/Threads/news/podcasts), score=items tiered to 50 (0=0,1=15,2-3=30,4-6=40,7+=50, count only found) + interaction 0-30 + event driver 0-20; buzz_basis names found items+dates or 「近两周没查到明显讨论」. appreciation: prefer set_appreciation_batch; here appreciation_dimensions=five dims 0-20 {score,basis} topic_buzz/cover_artist/cover_art/key_issue/series_heat (total=sum, server stores it; incentive ratio/foil do NOT score), per-variant appreciation_score 0-100 (cover artist 0-40 + cover art 0-35 + topic 0-25) + basis; assess only 想预定-starred or deadline ≤14d unpassed. Omitting buzz/appreciation/foc/variants/price/creators/note/kind keeps stored values (partial updates safe). Past release_date deletes the entry (deleted=true), except manual=true. 想预定 stars are stored separately and survive. For several books use add_releases (one call).",
    request: releaseItemSchema,
    response: z.object({
      id: z.number(),
      created: z.boolean(),
      updated: z.boolean(),
      deleted: z.boolean(),
    }),
    async handler(ctx, args) {
      return writeReleaseItem(ctx, args);
    },
  }),

  add_releases: defineAction({
    description:
      "Batch version of add_release: writes up to 12 新刊日历 entries in ONE call (same per-item fields/rules as add_release). Background backfill tasks should write in batches of ~8 instead of one invoke per book — same validation/idempotency, far fewer round trips. A failing item does not abort the batch; response counts created/updated/deleted and lists failed titles with errors (retry those singly).",
    request: z.object({
      items: z.array(releaseItemSchema).min(1).max(12),
    }),
    response: z.object({
      created: z.number(),
      updated: z.number(),
      deleted: z.number(),
      failed: z.array(z.object({ title: z.string(), error: z.string() })),
    }),
    async handler(ctx, args) {
      let created = 0;
      let updated = 0;
      let deleted = 0;
      const failed: { title: string; error: string }[] = [];
      for (const item of args.items) {
        try {
          const result = await writeReleaseItem(ctx, item);
          if (result.created) created += 1;
          else if (result.updated) updated += 1;
          else if (result.deleted) deleted += 1;
        } catch (error) {
          failed.push({
            title: item.title,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return { created, updated, deleted, failed };
    },
  }),

  set_appreciation_batch: defineAction({
    description:
      "Writes 升值空间预测 assessments for up to 24 calendar books in ONE call, matched by exact title (upcoming entries). Each item: title, appreciation_dimensions (five dims 0-20 {score,basis}: topic_buzz/cover_artist/cover_art/key_issue/series_heat; incentive ratio/foil do NOT score; total stored as the sum), appreciation_basis (one sentence), appreciation_checked_at, variants [{name, appreciation_score 0-100 = cover artist 0-40 + cover art 0-35 + topic 0-25, appreciation_basis}]. Touches ONLY appreciation fields — covers/prices/FOC/attribution/buzz are never cleared, so no publisher/source fields needed. Unknown titles come back in missing. This is the write path for the refresh_appreciation fast-channel task (write in batches of ~8 as assessed).",
    request: z.object({
      items: z
        .array(
          z.object({
            title: z.string().trim().min(1).max(300),
            appreciation_dimensions: appreciationDimensionsInput,
            appreciation_basis: z.string().trim().min(1).max(300),
            appreciation_checked_at: z
              .string()
              .regex(
                /^\d{4}-\d{2}-\d{2}$/,
                "appreciation_checked_at 必须是 YYYY-MM-DD",
              ),
            variants: z
              .array(
                z.object({
                  name: z.string().trim().min(1).max(50),
                  appreciation_score: z.number().int().min(0).max(100),
                  appreciation_basis: z.string().trim().max(200),
                }),
              )
              .max(20)
              .optional(),
          }),
        )
        .min(1)
        .max(24),
    }),
    response: z.object({
      updated: z.number(),
      missing: z.array(z.string()),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const today = todayInShanghai();
      const rows = await db.select().from(schema.releases);
      const byTitle = new Map(
        rows
          .filter((row) => row.releaseDate >= today)
          .map((row) => [row.title.trim().toLowerCase(), row]),
      );
      let updated = 0;
      const missing: string[] = [];
      const statements: BatchItem<"sqlite">[] = [];
      for (const item of args.items) {
        assertValidDate(item.appreciation_checked_at);
        const row = byTitle.get(item.title.trim().toLowerCase());
        if (!row) {
          missing.push(item.title);
          continue;
        }
        const dimensions: AppreciationDimensions = {
          topicBuzz: item.appreciation_dimensions.topic_buzz,
          coverArtist: item.appreciation_dimensions.cover_artist,
          coverArt: item.appreciation_dimensions.cover_art,
          keyIssue: item.appreciation_dimensions.key_issue,
          seriesHeat: item.appreciation_dimensions.series_heat,
        };
        const existingVariantNames = new Set(
          (row.variants ?? []).map((variant) => variant.name.toLowerCase()),
        );
        const variantScores: ReleaseVariant[] = (item.variants ?? [])
          .filter((variant) =>
            existingVariantNames.has(variant.name.toLowerCase()),
          )
          .map((variant) => ({
            name: variant.name,
            artist: null,
            priceCents: null,
            kind: null,
            appreciation: {
              score: variant.appreciation_score,
              basis: variant.appreciation_basis,
              criteriaVersion: APPRECIATION_CRITERIA_VERSION,
            },
          }));
        statements.push(
          db
            .update(schema.releases)
            .set({
              appreciationScore: appreciationDimensionsTotal(dimensions),
              appreciationBasis: item.appreciation_basis,
              appreciationCheckedAt: item.appreciation_checked_at,
              appreciationDimensions: dimensions,
              appreciationCriteriaVersion: APPRECIATION_CRITERIA_VERSION,
              variants: mergeVariants(row.variants ?? [], variantScores),
              updatedAt: new Date(),
            })
            .where(eq(schema.releases.id, row.id)),
        );
        updated += 1;
      }
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      // No invalidateQueries per batch: finish_appreciation_refresh
      // refreshes once; the page polls appreciation_status meanwhile.
      return { updated, missing };
    },
  }),

  list_releases: defineAction({
    description:
      "Lists 新刊日历 entries, soonest release first. Past-release entries deleted before listing (past foc_date alone never deletes), except 想预定-starred preferred-artist books kept 7 days post-release for secondary price; purchased（已确定购入）books are kept so 已收藏 does not lose them. Each entry: title, publisher/label, character/artist_preference/series_preference attribution, release_date, foc_date (publisher FOC; shop deadline=Sunday before, null=unverified), kind, price USD, creators, note, variants (want_preorder star, purchased check, per-variant appreciation score/label/basis, secondary sold price), previous_marked_issue （同系列标过上一期）, source, buzz_* （讨论度 past-14-days, null=unresearched), appreciation_* (five-dimension potential, label 低/中/高/很高， null=unassessed/old criteria), appreciation_pending/in_batch, midtown_deal when discounted at Midtown, plus appreciation_status {running,done,total,due,pending_titles}.",
    request: z.object({}),
    response: z.object({
      items: z.array(releaseShape),
      stats: z.object({ total: z.number() }),
      appreciation_status: appreciationStatusShape,
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const today = todayInShanghai();
      const [allRows, dealRows, markRows, purchaseRows, purchaseRecordRows, appreciationStateRows, prefs] =
        await Promise.all([
          db.select().from(schema.releases),
          // For the 日历↔降价 cross-mark; expired deals are filtered in
          // memory here (list_midtown_deals owns deleting them).
          db.select().from(schema.midtownDeals),
          db.select().from(schema.variantPreorderMarks),
          db.select().from(schema.variantPurchaseMarks),
          db.select().from(schema.purchaseRecords),
          db.select().from(schema.appreciationRefreshState),
          loadPreferences(ctx),
        ]);
      // 想预定 marks join onto variants by book title + variant name.
      // Marks outlive their book by 60 days so the 同系列缺期提醒
      // (previous_marked_issue) still fires when the next issue's
      // deadline falls after this issue released; marks whose entry
      // merely left the calendar (preference removed) are kept, so
      // they come back if the book does.
      const markKeys = new Set(
        markRows.map((mark) =>
          preorderMarkKey(mark.title, mark.variantName),
        ),
      );
      const purchaseKeys = new Set(
        purchaseRows.map((mark) =>
          preorderMarkKey(mark.title, mark.variantName),
        ),
      );
      const purchasedTitleKeys = new Set(
        purchaseRows.map((mark) => mark.titleKey),
      );
      const purchaseRecordByTitle = new Map(
        purchaseRecordRows.map((record) => [record.titleKey, record]),
      );
      // A book rescheduled later keeps its marks: only prune when the
      // stored date is over 60 days past AND no upcoming entry carries
      // the title.
      const upcomingTitles = new Set(
        allRows
          .filter((row) => row.releaseDate >= today)
          .map((row) => row.title.trim().toLowerCase()),
      );
      const pastMarkIds = markRows
        .filter(
          (mark) =>
            daysFrom(today, mark.releaseDate) < -60 &&
            !upcomingTitles.has(mark.titleKey),
        )
        .map((mark) => mark.id);
      if (pastMarkIds.length > 0) {
        await db.delete(schema.variantPreorderMarks).where(
          inArray(schema.variantPreorderMarks.id, pastMarkIds),
        );
      }
      const now = Date.now();
      const activeDeals = dealRows.filter(
        (row) =>
          row.status !== "expired" &&
          (row.expiresAt === null || row.expiresAt.getTime() > now),
      );
      // 已发售照常删，唯一例外：已标想预定 + 偏好画师变体的书保留
      // 到发售后 7 天，显示 eBay 二级成交价，之后照常删。
      const rows = allRows.filter(
        (row) =>
          row.releaseDate >= today ||
          retainedForSecondary(row, markKeys, prefs.artists, today) ||
          purchasedTitleKeys.has(row.title.trim().toLowerCase()),
      );
      const past = allRows.filter((row) => !rows.includes(row));
      if (past.length > 0) {
        await db.delete(schema.releases).where(
          inArray(
            schema.releases.id,
            past.map((row) => row.id),
          ),
        );
      }
      // 升值快速评估进度 + 每本待评标记（与 refresh_appreciation 同
      // 口径：已标想预定 + FOC 未来 14 天内未截止才欠评，其余待评）。
      const markedTitleKeys = new Set(markRows.map((mark) => mark.titleKey));
      const appreciationStatus = computeAppreciationStatus(
        rows,
        markedTitleKeys,
        appreciationStateRows[0],
        today,
      );
      const batchTitleKeys = new Set(
        appreciationStatus.pending_titles.map((title) =>
          title.trim().toLowerCase(),
        ),
      );
      const items = await Promise.all(
        rows.map(async (row) => {
          // 旧口径评估（旧维度键/只有总分）不展示，待新口径重评。
          const dimensions = currentDimensions(
            row.appreciationDimensions,
            row.appreciationCriteriaVersion,
          );
          const buzzCurrent = isCurrentCriteria(row.buzzCriteriaVersion);
          const purchaseRecord = purchaseRecordByTitle.get(
            row.title.trim().toLowerCase(),
          );
          return {
            id: row.id,
            title: row.title,
            publisher: row.publisher,
            publisher_label: row.publisherLabel,
            character: row.character,
            artist_preference: row.artistPreference,
            series_preference: row.seriesPreference,
            release_date: row.releaseDate,
            foc_date: row.focDate,
            locg_id: row.locgId,
            edition: row.edition,
            cover_status: row.coverStatus,
            kind: row.kind,
            price: row.priceCents === null ? null : row.priceCents / 100,
            creators: row.creators,
            note: row.note,
            variants: await Promise.all(
              (row.variants ?? []).map(async (variant) => {
                const variantAppreciation =
                  currentVariantAppreciation(variant);
                return {
                  name: variant.name,
                  artist: variant.artist,
                  price:
                    variant.priceCents === null
                      ? null
                      : variant.priceCents / 100,
                  kind: variant.kind,
                  cover_url: variant.blobKey
                    ? await ctx.blobs.getUrl(variant.blobKey)
                    : null,
                  cover_asset: variant.asset ?? null,
                  want_preorder: markKeys.has(
                    preorderMarkKey(row.title, variant.name),
                  ),
                  purchased: purchaseKeys.has(
                    preorderMarkKey(row.title, variant.name),
                  ),
                  appreciation_score: variantAppreciation?.score ?? null,
                  appreciation_label: variantAppreciation
                    ? variantAppreciationLabel(variantAppreciation.score)
                    : null,
                  appreciation_basis: variantAppreciation?.basis ?? null,
                  appreciation_criteria_version:
                    variantAppreciation?.criteriaVersion ?? null,
                  secondary_price:
                    variant.secondary?.priceCents == null
                      ? null
                      : variant.secondary.priceCents / 100,
                  secondary_sold_date: variant.secondary?.soldDate ?? null,
                  secondary_condition: variant.secondary?.condition ?? null,
                  secondary_source_url: variant.secondary?.sourceUrl ?? null,
                  secondary_checked_at: variant.secondary?.checkedAt ?? null,
                };
              }),
            ),
            previous_marked_issue: previousMarkedIssue(row.title, markRows),
            purchase_record: purchaseRecord
              ? {
                  stage: purchaseRecord.stage,
                  purchased_at: purchaseRecord.purchasedAt,
                  price:
                    purchaseRecord.priceCents === null
                      ? null
                      : purchaseRecord.priceCents / 100,
                  channel: purchaseRecord.channel,
                  rating: purchaseRecord.rating,
                  note: purchaseRecord.note,
                  grading_company: purchaseRecord.gradingCompany,
                  grade: purchaseRecord.grade,
                  cert_number: purchaseRecord.certNumber,
                  signed_by: purchaseRecord.signedBy,
                  signature_auth: purchaseRecord.signatureAuth,
                  condition_grade: purchaseRecord.conditionGrade,
                  storage_location: purchaseRecord.storageLocation,
                  quantity: purchaseRecord.quantity,
                  currency: purchaseRecord.currency,
                  unpaid_price:
                    purchaseRecord.unpaidPriceCents === null
                      ? null
                      : purchaseRecord.unpaidPriceCents / 100,
                  expected_arrival_date: purchaseRecord.expectedArrivalDate,
                  sale_status: purchaseRecord.saleStatus,
                  sold_price:
                    purchaseRecord.soldPriceCents === null
                      ? null
                      : purchaseRecord.soldPriceCents / 100,
                  sold_currency: purchaseRecord.soldCurrency,
                  seller: purchaseRecord.seller,
                  updated_at: purchaseRecord.updatedAt.toISOString(),
                }
              : null,
            source_name: row.sourceName,
            source_url: row.sourceUrl,
            verified_at: row.verifiedAt,
            cover_checked_at: row.coverCheckedAt,
            buzz_score: buzzCurrent ? row.buzzScore : null,
            buzz_label:
              buzzCurrent && row.buzzScore !== null
                ? buzzLabel(row.buzzScore)
                : null,
            buzz_basis: buzzCurrent ? row.buzzBasis : null,
            buzz_checked_at: buzzCurrent ? row.buzzCheckedAt : null,
            buzz_criteria_version: row.buzzCriteriaVersion,
            appreciation_score: dimensions ? row.appreciationScore : null,
            appreciation_label:
              dimensions && row.appreciationScore !== null
                ? appreciationLabel(row.appreciationScore)
                : null,
            appreciation_basis: dimensions ? row.appreciationBasis : null,
            appreciation_checked_at: dimensions
              ? row.appreciationCheckedAt
              : null,
            appreciation_criteria_version: row.appreciationCriteriaVersion,
            appreciation_dimensions: dimensions
              ? {
                  topic_buzz: dimensions.topicBuzz,
                  cover_artist: dimensions.coverArtist,
                  cover_art: dimensions.coverArt,
                  key_issue: dimensions.keyIssue,
                  series_heat: dimensions.seriesHeat,
                }
              : null,
            appreciation_pending: appreciationDue(
              row,
              today,
              markedTitleKeys,
            ),
            appreciation_in_batch:
              appreciationStatus.running &&
              batchTitleKeys.has(row.title.trim().toLowerCase()),
            midtown_deal: (() => {
              const deal = matchDealForRelease(row, activeDeals);
              return deal
                ? {
                    title: deal.title,
                    discount_percent: deal.discountPercent,
                    original_price: deal.originalPriceCents / 100,
                    sale_price: deal.salePriceCents / 100,
                    product_url: deal.productUrl,
                  }
                : null;
            })(),
          };
        }),
      );
      items.sort(
        (a, b) => a.release_date.localeCompare(b.release_date) || a.id - b.id,
      );
      return {
        items,
        stats: { total: items.length },
        appreciation_status: appreciationStatus,
      };
    },
  }),

  set_variant_preorder: defineAction({
    description:
      "Stars or unstars one 新刊日历 variant as 想预定 (want_preorder=true to mark, false to clear). The mark is keyed by book title + variant name and persists across calendar refreshes and variant updates; list_releases returns it as each variant's want_preorder. The book (title + release_date) and variant_name must exist on the calendar.",
    request: z.object({
      title: z.string().trim().min(1).max(300),
      release_date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, "release_date 必须是 YYYY-MM-DD"),
      variant_name: z.string().trim().min(1).max(50),
      want_preorder: z.boolean(),
    }),
    response: z.object({
      title: z.string(),
      variant_name: z.string(),
      want_preorder: z.boolean(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [release] = await db
        .select()
        .from(schema.releases)
        .where(
          sql`lower(${schema.releases.title}) = lower(${args.title}) AND ${schema.releases.releaseDate} = ${args.release_date}`,
        )
        .limit(1);
      if (!release) {
        throw new Error("这本新刊不在日历上，可能已发售或被移除。");
      }
      const variant = (release.variants ?? []).find(
        (entry) =>
          entry.name.trim().toLowerCase() ===
          args.variant_name.trim().toLowerCase(),
      );
      if (!variant) {
        throw new Error("这个变体不在这本书的封面画廊里，可能已更新。");
      }
      const titleKey = release.title.trim().toLowerCase();
      const variantKey = variant.name.trim().toLowerCase();
      if (args.want_preorder) {
        await db
          .insert(schema.variantPreorderMarks)
          .values({
            titleKey,
            title: release.title,
            releaseDate: release.releaseDate,
            variantKey,
            variantName: variant.name,
          })
          .onConflictDoUpdate({
            target: [
              schema.variantPreorderMarks.titleKey,
              schema.variantPreorderMarks.variantKey,
            ],
            set: {
              title: release.title,
              releaseDate: release.releaseDate,
              variantName: variant.name,
            },
          });
      } else {
        await db
          .delete(schema.variantPreorderMarks)
          .where(
            sql`${schema.variantPreorderMarks.titleKey} = ${titleKey} AND ${schema.variantPreorderMarks.variantKey} = ${variantKey}`,
          );
      }
      ctx.invalidateQueries({ queryKey: ["releases"] });
      return {
        title: release.title,
        variant_name: variant.name,
        want_preorder: args.want_preorder,
      };
    },
  }),

  set_variant_purchased: defineAction({
    description:
      "Marks/unmarks one 新刊日历 variant as 已确定购入 (purchased=true to mark, false to clear). 已收藏 only lists these; this is separate from 想预定 (set_variant_preorder). Keyed by book title + variant name, list_releases returns each variant's purchased flag. Purchased books stay in list_releases and survive calendar pruning even after release or a preference change.",
    request: z.object({
      title: z.string().trim().min(1).max(300),
      release_date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, "release_date 必须是 YYYY-MM-DD"),
      variant_name: z.string().trim().min(1).max(50),
      purchased: z.boolean(),
    }),
    response: z.object({
      title: z.string(),
      variant_name: z.string(),
      purchased: z.boolean(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [release] = await db
        .select()
        .from(schema.releases)
        .where(
          sql`lower(${schema.releases.title}) = lower(${args.title}) AND ${schema.releases.releaseDate} = ${args.release_date}`,
        )
        .limit(1);
      if (!release) {
        throw new Error("这本新刊不在日历上，可能已发售或被移除。");
      }
      const variant = (release.variants ?? []).find(
        (entry) =>
          entry.name.trim().toLowerCase() ===
          args.variant_name.trim().toLowerCase(),
      );
      if (!variant) {
        throw new Error("这个变体不在这本书的封面画廊里，可能已更新。");
      }
      const titleKey = release.title.trim().toLowerCase();
      const variantKey = variant.name.trim().toLowerCase();
      if (args.purchased) {
        await db
          .insert(schema.variantPurchaseMarks)
          .values({
            titleKey,
            title: release.title,
            releaseDate: release.releaseDate,
            variantKey,
            variantName: variant.name,
          })
          .onConflictDoUpdate({
            target: [
              schema.variantPurchaseMarks.titleKey,
              schema.variantPurchaseMarks.variantKey,
            ],
            set: {
              title: release.title,
              releaseDate: release.releaseDate,
              variantName: variant.name,
            },
          });
        await db
          .insert(schema.purchaseRecords)
          .values({
            titleKey,
            title: release.title,
            releaseDate: release.releaseDate,
            stage: "ordered",
            updatedAt: new Date(),
          })
          .onConflictDoNothing();
      } else {
        await db
          .delete(schema.variantPurchaseMarks)
          .where(
            sql`${schema.variantPurchaseMarks.titleKey} = ${titleKey} AND ${schema.variantPurchaseMarks.variantKey} = ${variantKey}`,
          );
      }
      ctx.invalidateQueries({ queryKey: ["releases"] });
      return {
        title: release.title,
        variant_name: variant.name,
        purchased: args.purchased,
      };
    },
  }),

  set_purchase_record: defineAction({
    description:
      "Updates the purchase ledger / reading status for one release（已收藏的购买台账）: stage = ordered（待到货）| arrived（已到货）| reading（在读）| read（已读完）, purchased_at YYYY-MM-DD, price in currency (USD/CNY/HKD/JPY/EUR, default USD), channel, rating 1–5（个人评分）, note. Optional collectible details: grading_company CGC/CBCS/PGX + grade 0.5–10 + cert_number（评级三项要么全填、要么全空）, signed_by + signature_auth SS/COA/未认证（签名两项要么全填、要么全空）, condition_grade NM…PR, storage_location, quantity ≥1（default 1）. Omitted fields keep their value; pass null to clear an optional field. Does not change purchased marks or recommendation 想看/看过. Idempotent on book title.",
    request: z.object({
      title: z.string().trim().min(1).max(300),
      release_date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, "release_date 必须是 YYYY-MM-DD"),
      purchased_at: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, "purchased_at 必须是 YYYY-MM-DD")
        .nullable()
        .optional(),
      price: z.number().min(0).max(100000).nullable().optional(),
      channel: z.string().trim().max(100).nullable().optional(),
      stage: z.enum(["ordered", "arrived", "reading", "read"]).optional(),
      rating: z.number().int().min(1).max(5).nullable().optional(),
      note: z.string().trim().max(500).nullable().optional(),
      currency: purchaseCurrencyInput.optional(),
      grading_company: purchaseGradingCompanyInput.nullable().optional(),
      grade: z.number().min(0.5).max(10).nullable().optional(),
      cert_number: z.string().trim().max(60).nullable().optional(),
      signed_by: z.string().trim().max(200).nullable().optional(),
      signature_auth: purchaseSignatureAuthInput.nullable().optional(),
      condition_grade: purchaseConditionGradeInput.nullable().optional(),
      storage_location: z.string().trim().max(100).nullable().optional(),
      quantity: z.number().int().min(1).max(999).nullable().optional(),
      unpaid_price: z.number().min(0).max(100000).nullable().optional(),
      expected_arrival_date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, "expected_arrival_date 必须是 YYYY-MM-DD")
        .nullable()
        .optional(),
      sale_status: z.enum(["holding", "for_sale", "sold"]).optional(),
      sold_price: z.number().min(0).max(100000).nullable().optional(),
      sold_currency: purchaseCurrencyInput.optional(),
      seller: z.string().trim().max(100).nullable().optional(),
    }),
    response: z.object({
      ok: z.boolean(),
      title: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [release] = await db
        .select()
        .from(schema.releases)
        .where(
          sql`lower(${schema.releases.title}) = lower(${args.title}) AND ${schema.releases.releaseDate} = ${args.release_date}`,
        )
        .limit(1);
      if (!release) {
        throw new Error("这本新刊不在日历上，可能已发售或被移除。");
      }
      const titleKey = release.title.trim().toLowerCase();
      const [current] = await db
        .select()
        .from(schema.purchaseRecords)
        .where(eq(schema.purchaseRecords.titleKey, titleKey))
        .limit(1);
      const purchasedAt =
        args.purchased_at !== undefined
          ? args.purchased_at
          : (current?.purchasedAt ?? null);
      const priceCents =
        args.price !== undefined
          ? args.price === null
            ? null
            : Math.round(args.price * 100)
          : (current?.priceCents ?? null);
      const channel =
        args.channel !== undefined ? args.channel : (current?.channel ?? null);
      const stage = args.stage ?? current?.stage ?? "ordered";
      const rating =
        args.rating !== undefined ? args.rating : (current?.rating ?? null);
      const note =
        args.note !== undefined ? args.note : (current?.note ?? null);
      const gradingCompany =
        args.grading_company !== undefined
          ? args.grading_company
          : (current?.gradingCompany ?? null);
      const grade =
        args.grade !== undefined ? args.grade : (current?.grade ?? null);
      const certNumber =
        args.cert_number !== undefined
          ? args.cert_number
          : (current?.certNumber ?? null);
      const signedBy =
        args.signed_by !== undefined
          ? args.signed_by
          : (current?.signedBy ?? null);
      const signatureAuth =
        args.signature_auth !== undefined
          ? args.signature_auth
          : (current?.signatureAuth ?? null);
      const conditionGrade =
        args.condition_grade !== undefined
          ? args.condition_grade
          : (current?.conditionGrade ?? null);
      const storageLocation =
        args.storage_location !== undefined
          ? args.storage_location
          : (current?.storageLocation ?? null);
      const quantity =
        args.quantity !== undefined
          ? (args.quantity ?? 1)
          : (current?.quantity ?? 1);
      const currency = args.currency ?? current?.currency ?? "USD";
      const unpaidPriceCents =
        args.unpaid_price !== undefined
          ? args.unpaid_price === null
            ? null
            : Math.round(args.unpaid_price * 100)
          : (current?.unpaidPriceCents ?? null);
      const expectedArrivalDate =
        args.expected_arrival_date !== undefined
          ? args.expected_arrival_date
          : (current?.expectedArrivalDate ?? null);
      const saleStatus = args.sale_status ?? current?.saleStatus ?? "holding";
      const soldPriceCents =
        args.sold_price !== undefined
          ? args.sold_price === null
            ? null
            : Math.round(args.sold_price * 100)
          : (current?.soldPriceCents ?? null);
      const soldCurrency = args.sold_currency ?? current?.soldCurrency ?? "USD";
      const seller =
        args.seller !== undefined ? args.seller : (current?.seller ?? null);
      if (
        (gradingCompany !== null || grade !== null || certNumber !== null) &&
        (gradingCompany === null || grade === null || certNumber === null)
      ) {
        throw new Error("评级要同时填写机构、分数和证书号，三项都留空表示未评级。");
      }
      if (
        (signedBy !== null || signatureAuth !== null) &&
        (signedBy === null || signatureAuth === null)
      ) {
        throw new Error("签名要同时填写签名人和认证方式，两项都留空表示无签名。");
      }
      const updatedAt = new Date();
      await db
        .insert(schema.purchaseRecords)
        .values({
          titleKey,
          title: release.title,
          releaseDate: release.releaseDate,
          purchasedAt,
          priceCents,
          channel,
          stage,
          rating,
          note,
          gradingCompany,
          grade,
          certNumber,
          signedBy,
          signatureAuth,
          conditionGrade,
          storageLocation,
          quantity,
          currency,
          unpaidPriceCents,
          expectedArrivalDate,
          saleStatus,
          soldPriceCents,
          soldCurrency,
          seller,
          updatedAt,
        })
        .onConflictDoUpdate({
          target: schema.purchaseRecords.titleKey,
          set: {
            title: release.title,
            releaseDate: release.releaseDate,
            purchasedAt,
            priceCents,
            channel,
            stage,
            rating,
            note,
            gradingCompany,
            grade,
            certNumber,
            signedBy,
            signatureAuth,
            conditionGrade,
            storageLocation,
            quantity,
            currency,
            unpaidPriceCents,
            expectedArrivalDate,
            saleStatus,
            soldPriceCents,
            soldCurrency,
            seller,
            updatedAt,
          },
        });
      ctx.invalidateQueries({ queryKey: ["releases"] });
      return { ok: true, title: release.title };
    },
  }),

  set_variant_secondary_price: defineAction({
    description:
      "Records eBay secondary sold price （二级价） for one calendar variant, or that today's check found no reliable sale. Scope enforced server-side: 想预定-starred + preferred-artist variant, ≤7 days after release. price USD+sold_date+condition+source_url only from an actual completed eBay sale of this exact issue+variant — never asking/presale/lots/invented. No reliable sale: omit price, pass checked_at=today (recorded, not repeated today; earlier price kept, gallery stays empty).",
    request: z.object({
      title: z.string().trim().min(1).max(300),
      release_date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, "release_date 必须是 YYYY-MM-DD"),
      variant_name: z.string().trim().min(1).max(50),
      price: z.number().positive().max(100000).nullable().optional(),
      sold_date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, "sold_date 必须是 YYYY-MM-DD")
        .nullable()
        .optional(),
      condition: z.string().trim().min(1).max(50).nullable().optional(),
      source_url: z.string().trim().url().max(1000).nullable().optional(),
      checked_at: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, "checked_at 必须是 YYYY-MM-DD"),
    }),
    response: z.object({
      title: z.string(),
      variant_name: z.string(),
      secondary_price: z.number().nullable(),
      checked_at: z.string(),
    }),
    async handler(ctx, args) {
      assertValidDate(args.release_date);
      assertValidDate(args.checked_at);
      if (args.sold_date) assertValidDate(args.sold_date);
      const today = todayInShanghai();
      const daysSinceRelease = -daysFrom(today, args.release_date);
      if (
        daysSinceRelease < 0 ||
        daysSinceRelease > SECONDARY_WINDOW_DAYS
      ) {
        throw new Error(
          "二级价只查发售后 7 天内的变体，这本不在窗口里。",
        );
      }
      if (args.price != null && (!args.sold_date || !args.condition)) {
        throw new Error("写二级价必须带成交日期 sold_date 和品相 condition。");
      }
      if (args.sold_date && args.sold_date > today) {
        throw new Error("成交日期不能在未来。");
      }
      const db = ctx.db<typeof schema>();
      const [[release], markRows, prefs] = await Promise.all([
        db
          .select()
          .from(schema.releases)
          .where(
            sql`lower(${schema.releases.title}) = lower(${args.title}) AND ${schema.releases.releaseDate} = ${args.release_date}`,
          )
          .limit(1),
        db.select().from(schema.variantPreorderMarks),
        loadPreferences(ctx),
      ]);
      if (!release) {
        throw new Error("这本新刊不在日历上，可能已过二级价窗口被移除。");
      }
      const variant = (release.variants ?? []).find(
        (entry) =>
          entry.name.trim().toLowerCase() ===
          args.variant_name.trim().toLowerCase(),
      );
      if (!variant) {
        throw new Error("这个变体不在这本书的封面画廊里，可能已更新。");
      }
      const markKeys = new Set(
        markRows.map((mark) =>
          preorderMarkKey(mark.title, mark.variantName),
        ),
      );
      const inScope = secondaryVariantsOf(
        release,
        markKeys,
        prefs.artists,
      ).some((entry) => entry.name === variant.name);
      if (!inScope) {
        throw new Error(
          "二级价只查已标想预定 + 偏好画师的变体，这张不在范围里。",
        );
      }
      const prev = variant.secondary;
      const secondary =
        args.price != null
          ? {
              priceCents: Math.round(args.price * 100),
              soldDate: args.sold_date ?? null,
              condition: args.condition ?? null,
              sourceUrl: args.source_url ?? null,
              checkedAt: args.checked_at,
            }
          : {
              // 查过无可靠成交：只记查的日期，已有成交价保留，
              // 没有就留空，界面不显示。
              priceCents: prev?.priceCents ?? null,
              soldDate: prev?.soldDate ?? null,
              condition: prev?.condition ?? null,
              sourceUrl: prev?.sourceUrl ?? null,
              checkedAt: args.checked_at,
            };
      const variants = (release.variants ?? []).map((entry) =>
        entry.name === variant.name ? { ...entry, secondary } : entry,
      );
      await db
        .update(schema.releases)
        .set({ variants, updatedAt: new Date() })
        .where(eq(schema.releases.id, release.id));
      ctx.invalidateQueries({ queryKey: ["releases"] });
      return {
        title: release.title,
        variant_name: variant.name,
        secondary_price:
          secondary.priceCents === null ? null : secondary.priceCents / 100,
        checked_at: args.checked_at,
      };
    },
  }),

  refresh_calendar: defineAction({
    description:
      "Incrementally syncs 新刊日历 with character/artist/series preferences — NO full re-check. Prunes released/unpreferred entries (multi-attributed keep the preferred side). Kicks due-item channels in parallel: appreciation fast channel, secondary-price check, weekly series 高价期刊 prices. Then spawns ONE backfill task for only: (1) new/changed preferences (no preference_checks record or no calendar coverage), whole-checked ~2 months on LOCG; (2) daily only: 4-week FOC window books due for re-check (verified_at cadence: deadline/release ≤7d daily, else every 3 days — recently verified books are skipped); (3) cover debt due (missing covers, not checked within 7d/2d near release; manual ≤8, daily ≤12). Page button=source manual (~2-3 min); response names what's backfilling + cover_debt (due count)/cover_debt_included/window_books. already_running when same scope is running; manual new-preference still spawns during daily. Task writes via add_releases, finishes via finish_calendar_refresh.",
    request: z.object({
      source: z.enum(["manual", "daily"]).optional(),
    }),
    response: z.object({
      started: z.boolean(),
      already_running: z.boolean(),
      up_to_date: z.boolean(),
      missing_characters: z.array(z.string()),
      characters: z.array(z.string()),
      missing_artists: z.array(z.string()),
      artists: z.array(z.string()),
      missing_series: z.array(z.string()),
      series: z.array(z.string()),
      pruned: z.number(),
      appreciation_started: z.boolean(),
      appreciation_already_running: z.boolean(),
      appreciation_done: z.number(),
      appreciation_total: z.number(),
      appreciation_due: z.number(),
      // 二级价：已标+偏好画师变体发售后 7 天内、今天还没查的张数，
      // 以及是否已派查 eBay 已成交的后台任务。
      secondary_started: z.boolean(),
      secondary_due: z.number(),
      // 封面欠账：60 天内发售、变体缺图或无变体记录的本数；
      // cover_debt_included 是本次任务实际带上的本数（手动≤8、
      // 每日≤12）。window_books 是每日 4 周窗口书单本数（手动 0）。
      cover_debt: z.number(),
      cover_debt_included: z.number(),
      window_books: z.number(),
      incremental: z.boolean(),
      // 已收藏系列高价期刊每周查价：是否已派任务、欠查系列名单。
      series_prices_started: z.boolean(),
      series_price_due: z.array(z.string()),
    }),
    async handler(ctx, args) {
      return refreshCalendar(ctx, args.source ?? "manual");
    },
  }),

  finish_calendar_refresh: defineAction({
    description:
      "Marks a 新刊日历 backfill task done: clears pending, registers characters_checked/artists_checked/series_checked (ONLY new/changed preferences whole-checked; empty arrays if none; call even if a new preference had no releases) so they are not whole-checked again. Also stamps check dates to stop repeat research: verified_titles = window books the task actually re-checked at the source (even if unchanged — they then skip the daily window for 3 days, 1 day when deadline/release ≤7d); cover_checked_titles = cover-debt books checked but whose missing covers are still unpublished (skipped 7 days, 2 near release). Books written via add_release/add_releases are stamped automatically; only list unchanged/still-missing ones here.",
    request: z.object({
      characters_checked: z.array(characterName).max(50).optional(),
      artists_checked: z
        .array(z.string().trim().min(1).max(100))
        .max(50)
        .optional(),
      series_checked: z
        .array(z.string().trim().min(1).max(100))
        .max(50)
        .optional(),
      verified_titles: z
        .array(z.string().trim().min(1).max(300))
        .max(200)
        .optional(),
      cover_checked_titles: z
        .array(z.string().trim().min(1).max(300))
        .max(100)
        .optional(),
    }),
    response: z.object({
      ok: z.boolean(),
      checked_at: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = new Date();
      const today = todayInShanghai();
      const statements: BatchItem<"sqlite">[] = [
        db
          .insert(schema.calendarRefreshState)
          .values({
            id: 1,
            lastCheckedAt: now,
            lastSpawnedAt: null,
            pendingCharacters: [],
            pendingArtists: [],
            pendingSeries: [],
          })
          .onConflictDoUpdate({
            target: schema.calendarRefreshState.id,
            set: {
              lastCheckedAt: now,
              lastSpawnedAt: null,
              pendingCharacters: [],
              pendingArtists: [],
              pendingSeries: [],
            },
          }),
        // 登记本次查完的新增偏好：之后不再整查，只在进窗口时逐本核对。
        ...[
          ...(args.characters_checked ?? []).map((name) => ({
            groupKey: "character" as const,
            name,
            checkedAt: now,
          })),
          ...(args.artists_checked ?? []).map((name) => ({
            groupKey: "artist" as const,
            name,
            checkedAt: now,
          })),
          ...(args.series_checked ?? []).map((name) => ({
            groupKey: "series" as const,
            name,
            checkedAt: now,
          })),
        ].map((row) =>
          db
            .insert(schema.preferenceChecks)
            .values(row)
            .onConflictDoUpdate({
              target: [
                schema.preferenceChecks.groupKey,
                schema.preferenceChecks.name,
              ],
              set: { checkedAt: now },
            }),
        ),
      ];
      // 核查留痕：查过没变化的窗口书、查过仍没图的欠账书，盖上
      // 今天日期，窗口/欠账节流据此跳过，不重复派任务重查。
      const verifiedKeys = new Set(
        (args.verified_titles ?? []).map((title) =>
          title.trim().toLowerCase(),
        ),
      );
      const coverCheckedKeys = new Set(
        (args.cover_checked_titles ?? []).map((title) =>
          title.trim().toLowerCase(),
        ),
      );
      if (verifiedKeys.size > 0 || coverCheckedKeys.size > 0) {
        const rows = await db
          .select({ id: schema.releases.id, title: schema.releases.title })
          .from(schema.releases);
        const verifiedIds = rows
          .filter((row) => verifiedKeys.has(row.title.trim().toLowerCase()))
          .map((row) => row.id);
        const coverCheckedIds = rows
          .filter((row) =>
            coverCheckedKeys.has(row.title.trim().toLowerCase()),
          )
          .map((row) => row.id);
        if (verifiedIds.length > 0) {
          statements.push(
            db
              .update(schema.releases)
              .set({ verifiedAt: today })
              .where(inArray(schema.releases.id, verifiedIds)),
          );
        }
        if (coverCheckedIds.length > 0) {
          statements.push(
            db
              .update(schema.releases)
              .set({ coverCheckedAt: today })
              .where(inArray(schema.releases.id, coverCheckedIds)),
          );
        }
      }
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      ctx.invalidateQueries({ queryKey: ["releases"] });
      return { ok: true, checked_at: now.toISOString() };
    },
  }),

  refresh_appreciation: defineAction({
    description:
      "升值潜力 fast channel, independent of backfill: assesses ONLY 想预定-starred books (even closed) + shop-Sunday deadline ≤14d unpassed (no FOC: release ≤14d); rest stay 待评. ONE task per batch (starred first, max 24) with stored data embedded (buzz reused, no repeat social research, no per-book deep search); task writes via set_appreciation_batch, finishes via finish_appreciation_refresh. Returns started/already_running/up_to_date + done/total/due; dry_run only reports. Triggered by refresh button (via refresh_calendar), daily schedule, post-submit.",
    request: z.object({
      dry_run: z.boolean().optional(),
    }),
    response: z.object({
      started: z.boolean(),
      already_running: z.boolean(),
      up_to_date: z.boolean(),
      done: z.number(),
      total: z.number(),
      due: z.number(),
      titles: z.array(z.string()),
    }),
    async handler(ctx, args) {
      return refreshAppreciation(ctx, args.dry_run ?? false);
    },
  }),

  appreciation_status: defineAction({
    description:
      "Reports 升值空间预测 fast-channel progress without starting anything: running, done/total for the current batch （已评 X/共 Y), due (books currently owed an assessment: 想预定-starred, even if already closed, + shop Sunday deadline within the next 14 days and not passed), due_titles and the current batch's pending_titles.",
    request: z.object({}),
    response: z.object({
      running: z.boolean(),
      done: z.number(),
      total: z.number(),
      due: z.number(),
      due_titles: z.array(z.string()),
      pending_titles: z.array(z.string()),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const today = todayInShanghai();
      const [rows, markRows, stateRows] = await Promise.all([
        db.select().from(schema.releases),
        db.select().from(schema.variantPreorderMarks),
        db.select().from(schema.appreciationRefreshState),
      ]);
      const markedTitleKeys = new Set(markRows.map((mark) => mark.titleKey));
      const upcoming = rows.filter((row) => row.releaseDate >= today);
      const status = computeAppreciationStatus(
        upcoming,
        markedTitleKeys,
        stateRows[0],
        today,
      );
      return {
        ...status,
        due_titles: appreciationDueRows(upcoming, today, markedTitleKeys).map(
          (row) => row.title,
        ),
      };
    },
  }),

  finish_appreciation_refresh: defineAction({
    description:
      "Marks an appreciation batch done (clears pending, refreshes calendar once). The refresh_appreciation task calls this last, after set_appreciation_batch writes; call even if some books failed.",
    request: z.object({}),
    response: z.object({
      ok: z.boolean(),
      done: z.number(),
      total: z.number(),
      due: z.number(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const today = todayInShanghai();
      const [rows, markRows, stateRows] = await Promise.all([
        db.select().from(schema.releases),
        db.select().from(schema.variantPreorderMarks),
        db.select().from(schema.appreciationRefreshState),
      ]);
      const markedTitleKeys = new Set(markRows.map((mark) => mark.titleKey));
      const status = computeAppreciationStatus(
        rows.filter((row) => row.releaseDate >= today),
        markedTitleKeys,
        stateRows[0],
        today,
      );
      const now = new Date();
      await db
        .insert(schema.appreciationRefreshState)
        .values({
          id: 1,
          pendingTitles: [],
          total: 0,
          spawnedAt: null,
          finishedAt: now,
        })
        .onConflictDoUpdate({
          target: schema.appreciationRefreshState.id,
          set: { pendingTitles: [], total: 0, finishedAt: now },
        });
      ctx.invalidateQueries({ queryKey: ["releases"] });
      return {
        ok: true,
        done: status.done,
        total: status.total,
        due: status.due,
      };
    },
  }),


list_series_key_issues: defineAction({
    description:
      "Lists 高价期刊 (key/first-appearance/high-price variants) for collected series, price-desc within series. Pass series for one series only (cheaper). Rows: cover, sold price + FMV in USD cents (null=no reliable sale, never asking price), signed trend % + basis, condition, source name/date/URL, checked_at (weekly refresh).",
    request: z.object({
      series: z.string().trim().min(1).max(100).optional(),
    }),
    response: z.object({
      items: z.array(seriesKeyIssueShape),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.seriesKeyIssues);
      const filtered = args.series
        ? rows.filter(
            (row) => row.seriesKey === args.series!.trim().toLowerCase(),
          )
        : rows;
      filtered.sort(
        (a, b) =>
          a.seriesName.localeCompare(b.seriesName) ||
          (b.priceCents ?? b.fmvCents ?? -1) -
            (a.priceCents ?? a.fmvCents ?? -1) ||
          a.title.localeCompare(b.title),
      );
      return {
        items: await Promise.all(
          filtered.map(async (row) => ({
            id: row.id,
            series: row.seriesName,
            title: row.title,
            kind: row.kind,
            note: row.note,
            cover_url: row.coverBlobKey
              ? await ctx.blobs.getUrl(row.coverBlobKey)
              : null,
            cover_asset: row.coverAsset,
            price_cents: row.priceCents,
            fmv_cents: row.fmvCents,
            condition: row.condition,
            trend_percent: row.trendPercent,
            trend_basis: row.trendBasis,
            source_name: row.sourceName,
            source_date: row.sourceDate,
            source_url: row.sourceUrl,
            checked_at: row.checkedAt,
          })),
        ),
      };
    },
  }),

  add_series_key_issue: defineAction({
    description:
      "Adds/updates one 高价期刊 row for a collected series (weekly price check). Idempotent on series+title (case-insensitive). kind=首登场/关键期号/独占变体/高价变体; note=why key in one line. price=most recent reliable SOLD price USD (eBay sold / CovrPrice high sale), fmv=source estimate (e.g. CovrPrice raw NM FMV); omit/null when no reliable sale — never an asking price, never invent. condition=sold copy condition （裸本 NM, 评级 9.8…). trend_percent signed + trend_basis naming window/source, only with evidence. source_name/source_url/source_date=evidence page (weekly list: that Sunday), checked_at=today. cover_base64/$file ≤480px/≤80KB; omitting keeps stored cover. Several rows: use add_series_key_issues.",
    request: seriesKeyIssueItemSchema,
    response: z.object({
      id: z.number(),
      created: z.boolean(),
      updated: z.boolean(),
    }),
    async handler(ctx, args) {
      const result = await writeSeriesKeyIssueItem(ctx, args);
      ctx.invalidateQueries({ queryKey: ["series-key-issues"] });
      return result;
    },
  }),

  add_series_key_issues: defineAction({
    description:
      "Batch version of add_series_key_issue: up to 16 高价期刊 rows in ONE call (same per-item fields/rules). The weekly series price task writes each series' rows in one batch instead of one invoke per row. Failing items don't abort the batch; response counts created/updated and lists failed titles.",
    request: z.object({
      items: z.array(seriesKeyIssueItemSchema).min(1).max(16),
    }),
    response: z.object({
      created: z.number(),
      updated: z.number(),
      failed: z.array(z.object({ title: z.string(), error: z.string() })),
    }),
    async handler(ctx, args) {
      let created = 0;
      let updated = 0;
      const failed: { title: string; error: string }[] = [];
      for (const item of args.items) {
        try {
          const result = await writeSeriesKeyIssueItem(ctx, item);
          if (result.created) created += 1;
          else updated += 1;
        } catch (error) {
          failed.push({
            title: item.title,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      ctx.invalidateQueries({ queryKey: ["series-key-issues"] });
      return { created, updated, failed };
    },
  }),


} satisfies ActionsModule;


// Verified 2026-12-19 on midtowncomics.com/deal-of-the-day/ (prices,
// titles, covers) and the Holiday Blowout banner (up to 75% off online)
// reported by the tracking setup the same day. Deal of the Day runs
// midnight–23:59 US Eastern, so expiry is 2026-12-19T23:59:00-05:00.




// Verified 2026-12-19 market records (display only, not buying
// advice). Sources: Bound 4 You weekly market report 2026-12-16,
// Bleeding Cool speculator corner 2026-12-17, and Bleeding
// Cool/CovrPrice Top 10 Hottest Comics published 2026-12-16 (week
// ending 2026-12-13).





// 想预定 mark identity: book title + variant name, case-insensitive —
// the same keys add_release merges variants by, so a mark survives
// calendar refreshes, variant cover/price updates, and the entry
// leaving and re-entering the calendar.
function preorderMarkKey(title: string, variantName: string): string {
  return `${title.trim().toLowerCase()}\n${variantName.trim().toLowerCase()}`;
}

// Release dates are plain calendar dates; "past" is judged against
// today in the user's timezone (Asia/Shanghai).
function todayInShanghai(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

// --- 降价↔日历同书匹配 -------------------------------------------------
// A Midtown deal title usually carries a variant suffix the calendar
// title doesn't ("Superman #45 Cover B Card Stock Variant" vs
// "Superman #45"), and subtitles/punctuation differ between sources.
// Match on normalized titles: exact, whole-word prefix either way, or
// same series + same issue number. The trailing-space prefix rule
// keeps #4 from matching #45.
function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/\([^)]*\)/g, " ") // (2026), (of 5) qualifiers
    .replace(/['’]/g, "") // world's -> worlds, same on both sides
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9#]+/g, " ")
    .trim()
    .replace(/\s+/g, " ")
    .replace(/^the /, "");
}

function splitIssue(normalized: string): { series: string; issue: string } | null {
  const match = /^(.*?)\s*#(\d+[a-z]?)(?:\s|$)/.exec(normalized);
  if (!match || !match[1]) return null;
  return { series: match[1].trim(), issue: match[2] ?? "" };
}

function titlesMatch(a: string, b: string): boolean {
  const na = normalizeTitle(a);
  const nb = normalizeTitle(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.startsWith(`${nb} `) || nb.startsWith(`${na} `)) return true;
  const pa = splitIssue(na);
  const pb = splitIssue(nb);
  return (
    pa !== null && pb !== null && pa.series === pb.series && pa.issue === pb.issue
  );
}

// A deal on an old volume can share series+issue with an upcoming
// release; when the deal title carries a (YYYY) year far before the
// release year, it isn't the same book.
function dealYearTooOld(dealTitle: string, releaseDate: string): boolean {
  const match = /\((\d{4})\)/.exec(dealTitle);
  if (!match) return false;
  const dealYear = Number(match[1]);
  const releaseYear = Number(releaseDate.slice(0, 4));
  return dealYear < releaseYear - 1;
}

type ReleaseRow = typeof schema.releases.$inferSelect;
type MarkRow = typeof schema.variantPreorderMarks.$inferSelect;

// 同系列缺期提醒：系列名 = 书名去期号（归一化后 # 前的部分），
// 期号取 # 后数字。标过同系列更早一期、这本还没标时，卡片提示
// 「你标过上一期」防漏期；标记保留到发售后 60 天（见
// list_releases 清理），下一期截止在上一期发售之后也不丢提示。
function seriesIssue(title: string): { series: string; issue: number } | null {
  const parts = splitIssue(normalizeTitle(title));
  if (!parts) return null;
  const issue = Number.parseInt(parts.issue, 10);
  return Number.isNaN(issue) ? null : { series: parts.series, issue };
}

function previousMarkedIssue(
  title: string,
  markRows: MarkRow[],
): number | null {
  const current = seriesIssue(title);
  if (!current) return null;
  let best: number | null = null;
  for (const mark of markRows) {
    const marked = seriesIssue(mark.title);
    if (
      marked &&
      marked.series === current.series &&
      marked.issue < current.issue &&
      (best === null || marked.issue > best)
    ) {
      best = marked.issue;
    }
  }
  return best;
}

// 偏好画师匹配变体画师：归一化（小写、去空格标点）后相等或互含，
// 认「示例画师」vs「药妖」这类写法差异。
function normalizeArtist(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, "");
}

function artistMatchesPreference(
  artist: string | null,
  preferredArtists: string[],
): boolean {
  if (!artist) return false;
  const normalized = normalizeArtist(artist);
  if (!normalized) return false;
  return preferredArtists.some((name) => {
    const pref = normalizeArtist(name);
    return (
      pref !== "" &&
      (normalized === pref ||
        normalized.includes(pref) ||
        pref.includes(normalized))
    );
  });
}

// 二级价范围（省 token）：只查已标想预定 + 偏好画师的变体，且在
// 发售后 7 天内（含发售当天）。这类书发售后保留到 +7 天不删
// （过期规则的唯一例外），让二级价有地方显示；其余已发售照常删。
const SECONDARY_WINDOW_DAYS = 7;

function secondaryVariantsOf(
  row: ReleaseRow,
  markKeys: Set<string>,
  preferredArtists: string[],
): ReleaseVariant[] {
  return (row.variants ?? []).filter(
    (variant) =>
      markKeys.has(preorderMarkKey(row.title, variant.name)) &&
      artistMatchesPreference(variant.artist, preferredArtists),
  );
}

function retainedForSecondary(
  row: ReleaseRow,
  markKeys: Set<string>,
  preferredArtists: string[],
  today: string,
): boolean {
  const daysSinceRelease = -daysFrom(today, row.releaseDate);
  return (
    daysSinceRelease >= 1 &&
    daysSinceRelease <= SECONDARY_WINDOW_DAYS &&
    secondaryVariantsOf(row, markKeys, preferredArtists).length > 0
  );
}

// 今天还没查过的二级价待查清单（每日刷新派任务查 eBay 已成交）。
function secondaryDueList(
  rows: ReleaseRow[],
  markRows: MarkRow[],
  preferredArtists: string[],
  today: string,
): { row: ReleaseRow; variant: ReleaseVariant }[] {
  const markKeys = new Set(
    markRows.map((mark) => preorderMarkKey(mark.title, mark.variantName)),
  );
  const due: { row: ReleaseRow; variant: ReleaseVariant }[] = [];
  for (const row of rows) {
    const daysSinceRelease = -daysFrom(today, row.releaseDate);
    if (daysSinceRelease < 0 || daysSinceRelease > SECONDARY_WINDOW_DAYS) {
      continue;
    }
    for (const variant of secondaryVariantsOf(
      row,
      markKeys,
      preferredArtists,
    )) {
      if (variant.secondary?.checkedAt !== today) {
        due.push({ row, variant });
      }
    }
  }
  return due;
}

function matchReleaseForDeal(
  dealTitle: string,
  releases: ReleaseRow[],
): ReleaseRow | null {
  const matches = releases
    .filter(
      (row) =>
        titlesMatch(dealTitle, row.title) &&
        !dealYearTooOld(dealTitle, row.releaseDate),
    )
    .sort((a, b) => a.releaseDate.localeCompare(b.releaseDate) || a.id - b.id);
  return matches[0] ?? null;
}

function matchDealForRelease(
  release: ReleaseRow,
  deals: MidtownDealRow[],
): MidtownDealRow | null {
  // Deepest discount wins when several variants of the book are on sale.
  const matches = deals
    .filter(
      (row) =>
        titlesMatch(row.title, release.title) &&
        !dealYearTooOld(row.title, release.releaseDate),
    )
    .sort(
      (a, b) =>
        b.discountPercent - a.discountPercent ||
        b.originalPriceCents - b.salePriceCents -
          (a.originalPriceCents - a.salePriceCents),
    );
  return matches[0] ?? null;
}

// Preferred characters are stored in Chinese; deal titles are English.
// This map (the preset preference names plus 暴狼） lets a deal hit a
// preference by title alone when the tracking task didn't fill the
// characters field. Word-boundary match on the normalized title.
const CHARACTER_ENGLISH_NAMES: Record<string, string[]> = {
  蝙蝠侠: ["batman"],
  超人: ["superman"],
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
  暴狼: ["lobo"],
  蜘蛛侠: ["spider man"],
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
  金刚狼: ["wolverine"],
  X战警: ["x men"],
  夜魔侠: ["daredevil"],
  惩罚者: ["punisher"],
  月光骑士: ["moon knight"],
  神奇四侠: ["fantastic four"],
  洛基: ["loki"],
};

// Preferred series are stored by their (usually English) series name;
// a deal title mentioning it as whole words counts as a hit.
function titleMentionsSeries(title: string, seriesName: string): boolean {
  const name = normalizeTitle(seriesName);
  if (!name) return false;
  return ` ${normalizeTitle(title)} `.includes(` ${name} `);
}

function titleMentionsCharacter(title: string, chineseName: string): boolean {
  const names =
    CHARACTER_ENGLISH_NAMES[chineseName] ??
    (/^[a-z]/i.test(chineseName) ? [normalizeTitle(chineseName)] : []);
  if (names.length === 0) return false;
  const padded = ` ${normalizeTitle(title)} `;
  return names.some((name) => name !== "" && padded.includes(` ${name} `));
}

function mergeVariants(
  existing: ReleaseVariant[],
  incoming: ReleaseVariant[] | undefined,
): ReleaseVariant[] {
  if (!incoming || incoming.length === 0) return existing;
  const merged = [...existing];
  for (const variant of incoming) {
    const index = merged.findIndex(
      (entry) => entry.name.toLowerCase() === variant.name.toLowerCase(),
    );
    if (index === -1) {
      merged.push(variant);
    } else {
      const prev = merged[index] as ReleaseVariant;
      // 单张潜力省略不清：只传封面/价格的更新不冲掉已评估的小标；
      // 旧口径小标不保留（比例计过分），等新口径重评。
      const prevAppreciation = currentVariantAppreciation(prev);
      merged[index] = {
        name: variant.name,
        artist: variant.artist ?? prev.artist,
        priceCents: variant.priceCents ?? prev.priceCents,
        kind: variant.kind ?? prev.kind,
        ...(variant.appreciation
          ? { appreciation: variant.appreciation }
          : prevAppreciation
            ? { appreciation: prevAppreciation }
            : {}),
        // 二级价省略不清：补书/评估更新不冲掉已查到的成交价。
        ...(variant.secondary
          ? { secondary: variant.secondary }
          : prev.secondary
            ? { secondary: prev.secondary }
            : {}),
        ...(variant.blobKey
          ? { blobKey: variant.blobKey }
          : variant.asset
            ? { asset: variant.asset }
            : prev.blobKey
              ? { blobKey: prev.blobKey }
              : prev.asset
                ? { asset: prev.asset }
                : {}),
      };
    }
  }
  return merged;
}

async function upsertRelease(
  ctx: Ctx,
  input: ReleaseInput,
): Promise<{ id: number; created: boolean; updated: boolean; deleted: boolean }> {
  const db = ctx.db<typeof schema>();
  const [existing] = await db
    .select()
    .from(schema.releases)
    .where(
      sql`lower(${schema.releases.title}) = lower(${input.title}) AND ${schema.releases.releaseDate} = ${input.releaseDate}`,
    )
    .limit(1);
  if (input.manual === true && existing) {
    throw new Error("这本已经在日历或已收藏里了，直接在它的购买记录里改，别重复添加。");
  }
  // 过期不保存：发售日已过就删掉，不留。唯一例外：已标想预定 +
  // 偏好画师变体的书发售后保留 7 天查二级价，这期间的更新
  // （评估写回等）不删条目。
  const today = todayInShanghai();
  if (input.releaseDate < today && input.manual !== true) {
    let retained = false;
    if (existing) {
      const [markRows, purchaseRows, prefs] = await Promise.all([
        db.select().from(schema.variantPreorderMarks),
        db.select().from(schema.variantPurchaseMarks),
        loadPreferences(ctx),
      ]);
      const markKeys = new Set(
        markRows.map((mark) =>
          preorderMarkKey(mark.title, mark.variantName),
        ),
      );
      retained =
        purchaseRows.some(
          (mark) =>
            mark.titleKey === existing.title.trim().toLowerCase(),
        ) ||
        retainedForSecondary(existing, markKeys, prefs.artists, today);
    }
    if (!retained) {
      if (existing) {
        await db
          .delete(schema.releases)
          .where(eq(schema.releases.id, existing.id));
      }
      return {
        id: existing?.id ?? 0,
        created: false,
        updated: false,
        deleted: existing !== undefined,
      };
    }
  }
  // 维度与总分一致性：传维度则总分=五维之和；只传新总分（旧口径）
  // 且与已有维度之和对不上时清掉旧维度，免得拆解和总分打架，
  // 刷新欠账逻辑会再派多维度重评。
  const storedDimensions = currentDimensions(
    existing?.appreciationDimensions,
    existing?.appreciationCriteriaVersion,
  );
  const appreciationDimensions =
    input.appreciationDimensions !== undefined
      ? input.appreciationDimensions
      : input.appreciationScore != null &&
          storedDimensions !== null &&
          input.appreciationScore !==
            appreciationDimensionsTotal(storedDimensions)
        ? null
        : storedDimensions;
  const values = {
    title: input.title,
    publisher: publisherBucket(input.publisherLabel),
    publisherLabel: input.publisherLabel,
    // Attribution merge: omitting keeps the stored side, null clears it.
    character:
      input.character !== undefined
        ? input.character
        : (existing?.character ?? null),
    artistPreference:
      input.artistPreference !== undefined
        ? input.artistPreference
        : (existing?.artistPreference ?? null),
    seriesPreference:
      input.seriesPreference !== undefined
        ? input.seriesPreference
        : (existing?.seriesPreference ?? null),
    releaseDate: input.releaseDate,
    // Omitting focDate keeps the stored cutoff; explicit null clears it.
    focDate:
      input.focDate !== undefined ? input.focDate : (existing?.focDate ?? null),
    locgId:
      input.locgId !== undefined ? input.locgId : (existing?.locgId ?? null),
    edition:
      input.edition !== undefined ? input.edition : (existing?.edition ?? null),
    coverStatus:
      input.coverStatus !== undefined
        ? input.coverStatus
        : (existing?.coverStatus ?? null),
    kind: input.kind ?? existing?.kind ?? "单刊",
    // Null price/creators/note mean "not provided" on update: keep the
    // stored values so partial updates (e.g. buzz-only) clear nothing.
    priceCents: input.priceCents ?? existing?.priceCents ?? null,
    creators: input.creators ?? existing?.creators ?? null,
    note: input.note ?? existing?.note ?? null,
    // Variants merge by name: provided entries update same-name rows
    // (non-null fields win, a missing cover keeps the stored one) and
    // unmentioned variants are kept. Omitting variants keeps all.
    variants: mergeVariants(existing?.variants ?? [], input.variants),
    buzzScore:
      input.buzzScore !== undefined
        ? input.buzzScore
        : (existing?.buzzScore ?? null),
    buzzBasis:
      input.buzzBasis !== undefined
        ? input.buzzBasis
        : (existing?.buzzBasis ?? null),
    buzzCheckedAt:
      input.buzzCheckedAt !== undefined
        ? input.buzzCheckedAt
        : (existing?.buzzCheckedAt ?? null),
    // 新写入的讨论度盖当前口径版本；没传分数时保留旧版本（旧口径
    // 继续欠重查，不被一次书目更新洗白）。
    buzzCriteriaVersion:
      input.buzzScore !== undefined
        ? input.buzzScore === null
          ? null
          : SCORE_CRITERIA_VERSION
        : (existing?.buzzCriteriaVersion ?? null),
    // 多维度写入时总分以五维之和为准（拆解与总分永远一致）；
    // 只传总分的旧调用照常落总分、保留已有维度。
    appreciationScore:
      input.appreciationDimensions != null
        ? appreciationDimensionsTotal(input.appreciationDimensions)
        : input.appreciationScore !== undefined
          ? input.appreciationScore
          : (existing?.appreciationScore ?? null),
    appreciationBasis:
      input.appreciationBasis !== undefined
        ? input.appreciationBasis
        : (existing?.appreciationBasis ?? null),
    appreciationCheckedAt:
      input.appreciationCheckedAt !== undefined
        ? input.appreciationCheckedAt
        : (existing?.appreciationCheckedAt ?? null),
    appreciationDimensions,
    appreciationCriteriaVersion:
      input.appreciationDimensions != null ||
      input.appreciationScore !== undefined
        ? SCORE_CRITERIA_VERSION
        : (existing?.appreciationCriteriaVersion ?? null),
    verifiedAt: input.verifiedAt ?? existing?.verifiedAt ?? null,
    coverCheckedAt: input.coverCheckedAt ?? existing?.coverCheckedAt ?? null,
    sourceName: input.sourceName,
    sourceUrl: input.sourceUrl,
  };
  const hasAttribution = Boolean(
    values.character || values.artistPreference || values.seriesPreference,
  );
  const hadAttribution = Boolean(
    existing &&
        (existing.character ||
          existing.artistPreference ||
          existing.seriesPreference),
  );
  if (!hasAttribution && (!existing || hadAttribution) && input.manual !== true) {
    // 新条目必须至少挂一个偏好。已有但三条归属全空的遗留种子行
    // （例如 Dark Knights of Steel II #6）允许只补封面/价格的更新，
    // 不会因为 add_release 的归属校验而永远补不上图；试图把已有
    // 归属全部清空的调用仍然被拒绝。
    throw new Error(
      "新刊条目至少要挂一个偏好：character（偏好角色）、artist_preference（偏好画师）或 series_preference（偏好系列）。",
    );
  }
  if (existing) {
    await db
      .update(schema.releases)
      .set({ ...values, updatedAt: new Date() })
      .where(eq(schema.releases.id, existing.id));
    return { id: existing.id, created: false, updated: true, deleted: false };
  }
  const [inserted] = await db
    .insert(schema.releases)
    .values(values)
    .returning({ id: schema.releases.id });
  return {
    id: inserted?.id ?? 0,
    created: true,
    updated: false,
    deleted: false,
  };
}

// add_release / add_releases 共用的单条写入：封面图并行存 blob 后
// upsert。核查留痕在这里盖：带书目字段（foc/kind/price/creators/
// note/真实变体记录）的写入视为任务刚核对过这本，盖 verifiedAt；
// 带真实变体记录（有画师/类型/价格/封面，不是只有升值小标）的
// 写入盖 coverCheckedAt。纯 buzz/纯升值写入不盖，免得没查封面
// 却把欠账压下去。
async function writeReleaseItem(
  ctx: Ctx,
  args: ReleaseItemArgs,
): Promise<{ id: number; created: boolean; updated: boolean; deleted: boolean }> {
  assertValidDate(args.release_date);
  if (args.foc_date) assertValidDate(args.foc_date);
  if (args.buzz_checked_at) assertValidDate(args.buzz_checked_at);
  if (args.appreciation_checked_at) {
    assertValidDate(args.appreciation_checked_at);
  }
  const variants: ReleaseVariant[] | undefined = args.variants
    ? await Promise.all(
        args.variants.map(async (variant) => {
          let blobKey: string | undefined;
          if (variant.cover_base64) {
            const cover = decodeImage(
              variant.cover_base64,
              variant.cover_content_type,
            );
            blobKey = `releases/${args.release_date}-${slugify(args.title)}-${slugify(variant.name)}.${cover.extension}`;
            await ctx.blobs.put(blobKey, cover.bytes, {
              contentType: cover.contentType,
            });
          }
          return {
            name: variant.name,
            artist: variant.artist ? variant.artist : null,
            priceCents:
              variant.price === undefined
                ? null
                : Math.round(variant.price * 100),
            kind: variant.kind ? variant.kind : null,
            ...(variant.appreciation_score !== undefined
              ? {
                  appreciation: {
                    score: variant.appreciation_score,
                    basis: variant.appreciation_basis ?? "",
                    criteriaVersion: APPRECIATION_CRITERIA_VERSION,
                  },
                }
              : {}),
            ...(blobKey ? { blobKey } : {}),
          };
        }),
      )
    : undefined;
  const hasRealVariants = (args.variants ?? []).some(
    (variant) =>
      variant.artist !== undefined ||
      variant.kind !== undefined ||
      variant.price !== undefined ||
      variant.cover_base64 !== undefined,
  );
  const bibliographic =
    args.foc_date !== undefined ||
    args.kind !== undefined ||
    args.price !== undefined ||
    args.creators !== undefined ||
    args.note !== undefined ||
    hasRealVariants;
  const today = todayInShanghai();
  // No invalidateQueries here: background tasks write these in bursts;
  // invalidating per write made an open page refetch + re-render +
  // re-cache everything per row and froze the webview.
  // finish_calendar_refresh (or the refresh button / staleTime)
  // refreshes once.
  return upsertRelease(ctx, {
    title: args.title,
    publisherLabel: args.publisher,
    character: args.character,
    artistPreference: args.artist_preference,
    seriesPreference: args.series_preference,
    releaseDate: args.release_date,
    locgId: args.locg_id,
    edition: args.edition,
    coverStatus: args.cover_status,
    focDate: args.foc_date,
    kind: args.kind,
    priceCents:
      args.price === undefined ? null : Math.round(args.price * 100),
    creators: args.creators ? args.creators : null,
    note: args.note ? args.note : null,
    variants,
    buzzScore: args.buzz_score,
    buzzBasis: args.buzz_basis ? args.buzz_basis : undefined,
    buzzCheckedAt: args.buzz_checked_at,
    // 空值不清：null/省略/空 basis 一律当没传，保留已存评估。
    appreciationScore: args.appreciation_score ?? undefined,
    appreciationBasis: args.appreciation_basis
      ? args.appreciation_basis
      : undefined,
    appreciationCheckedAt: args.appreciation_checked_at ?? undefined,
    appreciationDimensions: args.appreciation_dimensions
      ? {
          topicBuzz: args.appreciation_dimensions.topic_buzz,
          coverArtist: args.appreciation_dimensions.cover_artist,
          coverArt: args.appreciation_dimensions.cover_art,
          keyIssue: args.appreciation_dimensions.key_issue,
          seriesHeat: args.appreciation_dimensions.series_heat,
        }
      : undefined,
    ...(bibliographic && args.manual !== true ? { verifiedAt: today } : {}),
    ...(hasRealVariants && args.manual !== true ? { coverCheckedAt: today } : {}),
    sourceName: args.source_name,
    sourceUrl: args.source_url,
    manual: args.manual === true,
  });
}


// 过期不保存（维护者 2026-12-19）：降价过期、热炒超 14 天未更新，
// 直接删行（连封面 blob），界面不再置灰保留。
const HOT_STALE_MS = 14 * 24 * 60 * 60 * 1000;

function isHotStale(checkedAt: string, now: number): boolean {
  return now - new Date(`${checkedAt}T00:00:00Z`).getTime() > HOT_STALE_MS;
}

type MidtownDealRow = typeof schema.midtownDeals.$inferSelect;
type MidtownPromoRow = typeof schema.midtownPromos.$inferSelect;

// Deletes already-identified expired deals (with cover blobs) and
// promos. Callers select once, filter in memory, and only pay for
// writes when something actually expired.
async function deleteExpiredMidtown(
  ctx: Ctx,
  expired: MidtownDealRow[],
  expiredPromos: MidtownPromoRow[],
): Promise<void> {
  const db = ctx.db<typeof schema>();
  if (expired.length > 0) {
    await db.delete(schema.midtownDeals).where(
      inArray(
        schema.midtownDeals.id,
        expired.map((row) => row.id),
      ),
    );
    await Promise.all(
      expired
        .filter((row) => row.coverBlobKey)
        .map((row) =>
          ctx.blobs.delete(row.coverBlobKey as string).catch(() => undefined),
        ),
    );
  }
  if (expiredPromos.length > 0) {
    await db.delete(schema.midtownPromos).where(
      inArray(
        schema.midtownPromos.id,
        expiredPromos.map((row) => row.id),
      ),
    );
  }
}

async function upsertHotComic(
  ctx: Ctx,
  input: HotComicInput,
): Promise<{ id: number; created: boolean; updated: boolean; deleted: boolean }> {
  const db = ctx.db<typeof schema>();
  const [existing] = await db
    .select()
    .from(schema.hotComics)
    .where(sql`lower(${schema.hotComics.title}) = lower(${input.title})`)
    .limit(1);
  if (isHotStale(input.checkedAt, Date.now())) {
    if (existing) {
      await db
        .delete(schema.hotComics)
        .where(eq(schema.hotComics.id, existing.id));
    }
    return {
      id: existing?.id ?? 0,
      created: false,
      updated: false,
      deleted: existing !== undefined,
    };
  }
  const values = {
    title: input.title,
    publisher: publisherBucket(input.publisherLabel),
    publisherLabel: input.publisherLabel,
    reason: input.reason,
    priceEvidence: input.priceEvidence,
    trendDirection: input.trend?.direction ?? null,
    trendPercent: input.trend?.percent ?? null,
    trendBasis: input.trend?.basis ?? null,
    sourceName: input.sourceName,
    sourceDate: input.sourceDate,
    sourceUrl: input.sourceUrl,
    checkedAt: input.checkedAt,
  };
  if (existing) {
    const [updated] = await db
      .update(schema.hotComics)
      .set({ ...values, updatedAt: new Date() })
      .where(eq(schema.hotComics.id, existing.id))
      .returning();
    if (!updated) throw new Error("更新热炒记录失败，请重试。");
    return { id: updated.id, created: false, updated: true, deleted: false };
  }
  const [inserted] = await db
    .insert(schema.hotComics)
    .values(values)
    .returning();
  if (!inserted) throw new Error("添加热炒记录失败，请重试。");
  return { id: inserted.id, created: true, updated: false, deleted: false };
}

function publisherBucket(label: string): "DC" | "Marvel" | "Other" {
  const normalized = label.trim().toLowerCase();
  if (normalized === "dc" || normalized === "dc comics") return "DC";
  if (
    normalized === "marvel" ||
    normalized === "marvel comics" ||
    label.trim() === "漫威"
  ) {
    return "Marvel";
  }
  return "Other";
}

function parseExpiry(value: string): Date {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`expires_at 不是有效时间：${value}`);
  }
  return date;
}

async function upsertMidtownDeal(
  ctx: Ctx,
  input: MidtownDealInput,
): Promise<{
  id: number;
  created: boolean;
  updated: boolean;
  deleted: boolean;
  discount_percent: number;
}> {
  const db = ctx.db<typeof schema>();
  const discountPercent =
    input.originalPriceCents > 0
      ? Math.round(
          (1 - input.salePriceCents / input.originalPriceCents) * 100,
        )
      : 0;
  const [existing] = await db
    .select()
    .from(schema.midtownDeals)
    .where(
      sql`${schema.midtownDeals.productUrl} = ${input.productUrl} AND lower(${schema.midtownDeals.title}) = lower(${input.title})`,
    )
    .limit(1);

  // 过期不保存：写入 expired（或截止时间已过）等于删除这一条。
  const alreadyExpired =
    input.status === "expired" ||
    (input.expiresAt != null && input.expiresAt.getTime() <= Date.now());
  if (alreadyExpired) {
    if (existing) {
      await db
        .delete(schema.midtownDeals)
        .where(eq(schema.midtownDeals.id, existing.id));
      if (existing.coverBlobKey) {
        await ctx.blobs.delete(existing.coverBlobKey).catch(() => undefined);
      }
    }
    return {
      id: existing?.id ?? 0,
      created: false,
      updated: false,
      deleted: existing !== undefined,
      discount_percent: discountPercent,
    };
  }

  if (existing) {
    const [updated] = await db
      .update(schema.midtownDeals)
      .set({
        title: input.title,
        publisher: publisherBucket(input.publisherLabel),
        publisherLabel: input.publisherLabel,
        originalPriceCents: input.originalPriceCents,
        salePriceCents: input.salePriceCents,
        discountPercent,
        foundDate: input.foundDate,
        ...(input.expiresAt !== undefined
          ? { expiresAt: input.expiresAt }
          : {}),
        ...(input.coverBlobKey !== undefined
          ? { coverBlobKey: input.coverBlobKey }
          : {}),
        ...(input.coverAsset !== undefined
          ? { coverAsset: input.coverAsset }
          : {}),
        ...(input.characters && input.characters.length > 0
          ? { characters: input.characters }
          : {}),
        ...(input.artist ? { artist: input.artist } : {}),
        ...(input.status ? { status: input.status } : {}),
        updatedAt: new Date(),
      })
      .where(eq(schema.midtownDeals.id, existing.id))
      .returning();
    if (!updated) throw new Error("更新降价失败，请重试。");
    return {
      id: updated.id,
      created: false,
      updated: true,
      deleted: false,
      discount_percent: discountPercent,
    };
  }

  const [inserted] = await db
    .insert(schema.midtownDeals)
    .values({
      title: input.title,
      publisher: publisherBucket(input.publisherLabel),
      publisherLabel: input.publisherLabel,
      coverBlobKey: input.coverBlobKey ?? null,
      coverAsset: input.coverAsset ?? null,
      originalPriceCents: input.originalPriceCents,
      salePriceCents: input.salePriceCents,
      discountPercent,
      productUrl: input.productUrl,
      foundDate: input.foundDate,
      expiresAt: input.expiresAt ?? null,
      characters: input.characters ?? [],
      artist: input.artist ?? null,
      status: input.status ?? "active",
    })
    .returning();
  if (!inserted) throw new Error("添加降价失败，请重试。");
  return {
    id: inserted.id,
    created: true,
    updated: false,
    deleted: false,
    discount_percent: discountPercent,
  };
}

interface PreferenceLists {
  dc: string[];
  marvel: string[];
  artists: string[];
  series: string[];
}

interface Preferences extends PreferenceLists {
  // 自己加过的名字登记（preference_names + 当前已选的并集）：取消
  // 选择后 chip 还留着，再点恢复，不会一点就消失。
  known: PreferenceLists;
}

// 新刊日历自动补数（全增量，2026-12-20 维护者 定：取消全量）：
// 手动刷新和每日 08:55 都只查增量清单，区别只在每日多带窗口
// 检查：①新增/变更偏好——preference_checks 登记里没有（没被
// 补书任务查完过）或日历里还没覆盖的角色/画师/系列，整偏好
// 查未来约两个月；②（仅每日）未来 4 周 FOC 窗口内的书——
// 店里周日实际截止在未来 28 天内、或 14 天内发售的已有条目，
// 逐本核对新公布变体/FOC 变化/讨论度，并查同刊下一期（截止
// 落在窗口内的才写）；窗口外的远期书不重查，进窗口自动纳入，
// 任务说明只列窗口内书单；③封面欠账（手动限 8 本、每日限
// 12 本最近发售的）；④到期小项（升值快速通道、二级价、系列
// 高价，各自独立小任务）。目标手动 2-3 分钟、每日 2-4 分钟。
// 任务去 League of Comic Geeks 查，经 add_release 写回、
// finish_calendar_refresh 收尾并登记本次查完的新增偏好。
// pending 列表 + 派发时间做单飞闸门，spawnTask 的 dedupeKey
// 再兜一层；每日任务在跑时新增偏好的手动增量用独立 dedupeKey
// 照常派，不等每日。已发售、归属偏好全被移除的条目直接删
// （偏好全为空时不删，那时显示全部）；双归属条目只移除一边时
// 保留并清掉被移除边的归属。偏好一本未发售书都没有时按新增
// 处理、每日都查，系列休刊后恢复也能捡回来。
// 任务目标 2-4 分钟；闸门 30 分钟足够防重复派，任务真死了也不用
// 等 45 分钟才能重刷（旧值）。
const CALENDAR_TASK_WINDOW_MS = 30 * 60 * 1000;
const COVER_DEBT_MANUAL_MAX = 8;
const COVER_DEBT_DAILY_MAX = 12;
// 每日窗口：店里周日实际截止在未来 28 天内（4 周 FOC 窗口），
// 或 14 天内发售（没公布 FOC 的临近书也进窗口查讨论度）。
const CALENDAR_WINDOW_DEADLINE_DAYS = 28;
const CALENDAR_WINDOW_RELEASE_DAYS = 14;
// 窗口书核查节流（省 token）：verified_at 是上次到来源页核对的
// 日期。临近决策（实际截止或发售 ≤7 天）每天查；其余窗口书
// 3 天查一次——变体/FOC 公布节奏没那么快，天天把 4 周窗口
// 全部重开一遍是每日任务最大的 token 开销。讨论度随窗口检查
// 一起更新（临近周每天、其余每 3 天）。
const WINDOW_RECHECK_DAYS = 3;
const WINDOW_URGENT_DAYS = 7;

function windowBookDue(row: ReleaseRow, today: string): boolean {
  const deadline = focDeadline(row.focDate);
  const deadlineInWindow =
    deadline !== null &&
    daysFrom(today, deadline) >= 0 &&
    daysFrom(today, deadline) <= CALENDAR_WINDOW_DEADLINE_DAYS;
  const releaseInWindow =
    daysFrom(today, row.releaseDate) <= CALENDAR_WINDOW_RELEASE_DAYS;
  if (!deadlineInWindow && !releaseInWindow) return false;
  if (!row.verifiedAt) return true;
  const urgent =
    (deadline !== null &&
      daysFrom(today, deadline) >= 0 &&
      daysFrom(today, deadline) <= WINDOW_URGENT_DAYS) ||
    daysFrom(today, row.releaseDate) <= WINDOW_URGENT_DAYS;
  const sinceVerified = daysFrom(row.verifiedAt, today);
  return urgent ? sinceVerified >= 1 : sinceVerified >= WINDOW_RECHECK_DAYS;
}

// 店里每周日截止（维护者 2026-12-19 定）：foc_date 存出版社 FOC 日
// （通常周一），实际能预定的最后一天是它之前那个周日（foc_date
// 本身是周日则当天）。已截止判定、升值/讨论度范围全按实际截止日
// 算，已截止的不统计、不欠评（已标想预定的升值评估保留）。
function focDeadline(focDate: string | null): string | null {
  if (!focDate) return null;
  const date = new Date(`${focDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - date.getUTCDay());
  return date.toISOString().slice(0, 10);
}

function daysFrom(today: string, date: string): number {
  return (
    (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) /
    86_400_000
  );
}

// 讨论度口径（写进补书任务说明，服务端不再逐本算欠账）：只给
// 临近决策的书查——未来 14 天内发售，或店里周日实际截止还没到；
// 已截止的不查，当天查过的不重复查。手动增量只查本次新增
// 偏好的书，已有偏好的讨论度更新靠每日窗口检查。
//
// 封面欠账：60 天内发售、变体只列了名没带图（或整本没变体记录）
// 的书。补书任务以前可以不带图写变体，刷新又从不追这笔账，缺图
// 就一直缺（2026-12-20 维护者 反馈「封面有的缺少」：107 本里 54 本
// 有变体缺图、16 本无变体）。现在刷新把欠账清单写进任务说明优先
// 补图（手动限最近发售 8 本、每日 12 本），欠账没清零时手动
// 刷新也照样派任务。60 天外发售的封面多半还没公布，不进欠账，
// 进了窗口自动欠。
const COVER_DEBT_WINDOW_DAYS = 60;
// 查过但来源还没公布图的书不再天天进欠账：一般 7 天后再查，
// 临近发售（≤7 天，图随时可能补公布）2 天后再查。没有这道
// 节流时，欠账永远清不零、每次手动刷新都重派同一批查不到的图，
// 是纯烧 token（2026-12-20 架构审查）。
const COVER_RECHECK_DAYS = 7;
const COVER_RECHECK_NEAR_DAYS = 2;

function coverDebtRows(rows: ReleaseRow[], today: string) {
  return rows
    .filter((row) => {
      const days = daysFrom(today, row.releaseDate);
      if (days < 0 || days > COVER_DEBT_WINDOW_DAYS) return false;
      if (row.coverCheckedAt) {
        const sinceChecked = daysFrom(row.coverCheckedAt, today);
        const cadence =
          days <= 7 ? COVER_RECHECK_NEAR_DAYS : COVER_RECHECK_DAYS;
        if (sinceChecked < cadence) return false;
      }
      return true;
    })
    .map((row) => ({
      row,
      missing: (row.variants ?? [])
        .filter((variant) => !variant.blobKey && !variant.asset)
        .map((variant) => variant.name),
      noVariants: (row.variants ?? []).length === 0,
    }))
    .filter((entry) => entry.noVariants || entry.missing.length > 0)
    .sort((a, b) => a.row.releaseDate.localeCompare(b.row.releaseDate));
}

// 升值空间预测（多维度）快速通道，独立于补书任务：只评已标
// 想预定的书（已截止也保留）+ 店里周日实际截止在未来 14 天内
// 未截止的书（没公布 FOC 的看发售日 14 天内；已截止又没标的
// 不评），其余延后到临近截止时再评，界面显示「待评」。一批派
// 一个后台任务，书单和已有字段（buzz/创作者/备注/变体画师）直接
// 写进任务说明：话题维复用已有 buzz、不重复查社媒，画师/画面/
// 关键性用已有字段判断、缺证据给低分注明，不逐本深搜；逐本写回、
// 增量显示，不攒批。旧全量任务串行逐本研究 70 本 15 分钟写回 0 本，
// 就是被这个通道替代的。
const APPRECIATION_TASK_WINDOW_MS = 15 * 60 * 1000;
const APPRECIATION_BATCH_MAX = 24;

function appreciationScope(
  row: ReleaseRow,
  today: string,
  markedTitleKeys: Set<string>,
): "marked" | "near" | null {
  const days = (date: string) =>
    (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) /
    86_400_000;
  if (markedTitleKeys.has(row.title.trim().toLowerCase())) return "marked";
  const deadline = focDeadline(row.focDate);
  const focSoon =
    deadline !== null && days(deadline) >= 0 && days(deadline) <= 14;
  const releaseSoon =
    row.focDate === null &&
    days(row.releaseDate) >= 0 &&
    days(row.releaseDate) <= 14;
  return focSoon || releaseSoon ? "near" : null;
}

// 欠账口径：不在评估范围不欠；范围内没有多维度拆解（旧口径）或有
// 变体还没单张评估的立即欠；临近窗口内的当天没评过欠；只因想预定
// 入围、离窗口还远的，评估超过 7 天才再欠，免得每天重复派。
function appreciationDue(
  row: ReleaseRow,
  today: string,
  markedTitleKeys: Set<string>,
): boolean {
  const scope = appreciationScope(row, today, markedTitleKeys);
  if (scope === null) return false;
  const days = (date: string) =>
    (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) /
    86_400_000;
  const deadline = focDeadline(row.focDate);
  const focSoon =
    deadline !== null && days(deadline) >= 0 && days(deadline) <= 14;
  const releaseSoon =
    row.focDate === null &&
    days(row.releaseDate) >= 0 &&
    days(row.releaseDate) <= 14;
  const near = focSoon || releaseSoon;
  // 旧口径评估（旧维度键/只有总分/单张小标无版本号）一律欠重评。
  if (
    currentDimensions(
      row.appreciationDimensions,
      row.appreciationCriteriaVersion,
    ) === null
  )
    return true;
  if (
    (row.variants ?? []).some(
      (variant) => currentVariantAppreciation(variant) === null,
    )
  ) {
    return true;
  }
  if (row.appreciationCheckedAt === null) return true;
  if (near) return row.appreciationCheckedAt < today;
  return days(row.appreciationCheckedAt) <= -7;
}

// 欠评书单：已标想预定的排最前（用户真要决策的），其余按 FOC
// 截止日升序（没公布 FOC 的按发售日）。
function appreciationDueRows(
  rows: ReleaseRow[],
  today: string,
  markedTitleKeys: Set<string>,
): ReleaseRow[] {
  return rows
    .filter(
      (row) =>
        row.releaseDate >= today &&
        appreciationDue(row, today, markedTitleKeys),
    )
    .sort((a, b) => {
      const markedA = markedTitleKeys.has(a.title.trim().toLowerCase());
      const markedB = markedTitleKeys.has(b.title.trim().toLowerCase());
      if (markedA !== markedB) return markedA ? -1 : 1;
      const dateA = focDeadline(a.focDate) ?? a.releaseDate;
      const dateB = focDeadline(b.focDate) ?? b.releaseDate;
      return dateA.localeCompare(dateB) || a.title.localeCompare(b.title);
    });
}

type AppreciationStateRow =
  typeof schema.appreciationRefreshState.$inferSelect;

// 进度不用任务逐本汇报：本批书单存状态表，已评 = 本批总数 - 本批里
// 仍欠评的本数（逐本写回后欠评自动减少）。任务写完没调收尾、或
// 超过窗口没动静，都不再算 running，下次刷新可重派。
function computeAppreciationStatus(
  rows: ReleaseRow[],
  markedTitleKeys: Set<string>,
  state: AppreciationStateRow | undefined,
  today: string,
): {
  running: boolean;
  done: number;
  total: number;
  due: number;
  pending_titles: string[];
} {
  const dueRows = appreciationDueRows(rows, today, markedTitleKeys);
  const pendingTitles = state?.pendingTitles ?? [];
  const total = state?.total ?? 0;
  if (pendingTitles.length === 0 || total === 0) {
    return {
      running: false,
      done: 0,
      total: 0,
      due: dueRows.length,
      pending_titles: [],
    };
  }
  const batchKeys = new Set(
    pendingTitles.map((title) => title.trim().toLowerCase()),
  );
  const stillDue = dueRows.filter((row) =>
    batchKeys.has(row.title.trim().toLowerCase()),
  ).length;
  const done = Math.max(0, total - stillDue);
  const withinWindow =
    state?.spawnedAt != null &&
    Date.now() - state.spawnedAt.getTime() < APPRECIATION_TASK_WINDOW_MS;
  return {
    running: withinWindow && done < total,
    done,
    total,
    due: dueRows.length,
    pending_titles: pendingTitles,
  };
}

// preloaded: refreshCalendar 已经查过同一批表（releases/marks/
// 状态），直接传进来，不再重查。评分只看市场，不依赖偏好。
interface AppreciationPreload {
  rows: ReleaseRow[];
  markRows: MarkRow[];
  state: AppreciationStateRow | undefined;
}

async function refreshAppreciation(
  ctx: Ctx,
  dryRun: boolean,
  preloaded?: AppreciationPreload,
): Promise<{
  started: boolean;
  already_running: boolean;
  up_to_date: boolean;
  done: number;
  total: number;
  due: number;
  titles: string[];
}> {
  const db = ctx.db<typeof schema>();
  const today = todayInShanghai();
  const [rows, markRows, stateRows] = preloaded
    ? [
        preloaded.rows,
        preloaded.markRows,
        preloaded.state ? [preloaded.state] : [],
      ]
    : await Promise.all([
        db.select().from(schema.releases),
        db.select().from(schema.variantPreorderMarks),
        db.select().from(schema.appreciationRefreshState),
      ]);
  const markedTitleKeys = new Set(markRows.map((mark) => mark.titleKey));
  const upcoming = rows.filter((row) => row.releaseDate >= today);
  const status = computeAppreciationStatus(
    upcoming,
    markedTitleKeys,
    stateRows[0],
    today,
  );
  const dueRows = appreciationDueRows(upcoming, today, markedTitleKeys);
  if (dryRun) {
    return {
      started: false,
      already_running: status.running,
      up_to_date: dueRows.length === 0,
      done: status.done,
      total: status.total,
      due: dueRows.length,
      titles: dueRows.map((row) => row.title),
    };
  }
  if (status.running) {
    return {
      started: false,
      already_running: true,
      up_to_date: false,
      done: status.done,
      total: status.total,
      due: status.due,
      titles: status.pending_titles,
    };
  }
  if (dueRows.length === 0) {
    // 没欠评了：清掉可能残留的旧批次状态，界面进度归零。
    if ((stateRows[0]?.pendingTitles.length ?? 0) > 0) {
      await db
        .update(schema.appreciationRefreshState)
        .set({ pendingTitles: [], total: 0, finishedAt: new Date() })
        .where(eq(schema.appreciationRefreshState.id, 1));
    }
    return {
      started: false,
      already_running: false,
      up_to_date: true,
      done: 0,
      total: 0,
      due: 0,
      titles: [],
    };
  }
  const batch = dueRows.slice(0, APPRECIATION_BATCH_MAX);
  const titles = batch.map((row) => row.title);
  const result = await ctx.agent.spawnTask(
    appreciationFastMessage(batch, markRows, today),
    {
      expectsAction: "finish_appreciation_refresh",
      dedupeKey: "appreciation-refresh",
    },
  );
  if (!result.ok) {
    throw new Error("升值快速评估任务没派出去，再点一次刷新试试。");
  }
  const spawnedAt = new Date();
  await db
    .insert(schema.appreciationRefreshState)
    .values({
      id: 1,
      pendingTitles: titles,
      total: titles.length,
      spawnedAt,
      finishedAt: null,
    })
    .onConflictDoUpdate({
      target: schema.appreciationRefreshState.id,
      set: {
        pendingTitles: titles,
        total: titles.length,
        spawnedAt,
        finishedAt: null,
      },
    });
  return {
    started: true,
    already_running: false,
    up_to_date: false,
    done: 0,
    total: titles.length,
    due: dueRows.length,
    titles,
  };
}

// 快速评估任务说明：书单 + 已有字段全部内嵌，任务零检索、一次评
// 一批、逐本写回。已标想预定的变体逐张点名，单张小标不能漏。
function appreciationFastMessage(
  batch: ReleaseRow[],
  markRows: (typeof schema.variantPreorderMarks.$inferSelect)[],
  today: string,
): string {
  const markedVariantsByTitle = new Map<string, string[]>();
  for (const mark of markRows) {
    const list = markedVariantsByTitle.get(mark.titleKey) ?? [];
    list.push(mark.variantName);
    markedVariantsByTitle.set(mark.titleKey, list);
  }
  const books = batch.map((row, index) => {
    const marked =
      markedVariantsByTitle.get(row.title.trim().toLowerCase()) ?? [];
    const buzz =
      row.buzzScore === null
        ? "未查"
        : !isCurrentCriteria(row.buzzCriteriaVersion)
          ? "旧口径待重查（旧分作废，不要参考）"
          : `${row.buzzScore}（${row.buzzBasis ?? ""}，查于 ${row.buzzCheckedAt ?? "未知"}）`;
    const variants = (row.variants ?? [])
      .map(
        (variant) =>
          `${variant.name}（${variant.artist ?? "画师未公布"}${variant.kind ? `，${variant.kind}` : ""}${variant.priceCents !== null ? `，$${(variant.priceCents / 100).toFixed(2)}` : ""}${marked.includes(variant.name) ? "，★已标" : ""}）`,
      )
      .join("；");
    return [
      `${index + 1}. ${row.title}（发售 ${row.releaseDate}，FOC ${row.focDate ?? "未公布"}，${row.kind}${row.character ? `，${row.character}` : ""}${row.seriesPreference ? `，系列 ${row.seriesPreference}` : ""}）`,
      `   creators=${row.creators ?? "未公布"} note=${row.note ?? "无"}`,
      `   buzz=${buzz}`,
      `   variants=${variants || "暂无变体数据"}${marked.length > 0 ? ` ★已标想预定：${marked.join("、")}` : ""}`,
    ].join("\n");
  });
  return [
    `为漫画推荐墙（slug: man-hua-tui-jian-qiang）快速评估升值空间预测。今天 ${today}（Asia/Shanghai）。静默完成，不给用户发消息。`,
    "",
    `只评下面 ${batch.length} 本（已标想预定在前 + 店里周日实际截止 14 天内未截止）。数据全在下面：不许上网深搜/查社媒/打开来源页，用已有字段判断，缺证据给低分并在 basis 注明「快速评估，未查到…」。目标几分钟评完。升值潜力和讨论度只看市场本身，不考虑用户偏好：偏好角色/画师/系列不加分，basis 不许拿「是用户偏好」当理由；偏好只决定选书范围、标记展示和评估先后。另可先用 python scripts/appreciation_rules.py 做规则初筛，只作对照，不得照抄默认分或替代带依据的最终分。`,
    "",
    "待评书单：",
    ...books,
    "",
    "计分（五维各 0-20，总分服务端按五维之和落库；激励比例/箔面工艺不计分，basis 不许拿比例当理由；绝不编印量/价格/销量，不承诺升值）：①topic_buzz 话题讨论——用给定 buzz 折算（80+→17-20、60→14、40→10、20→6、0→0-2；未查→0-4 注明），basis 引 buzz 依据；②cover_artist 封面画师——只按市场热度评（变体画师人气/粉丝盘、二级市场表现，只写确知的），是不是用户偏好画师、是不是主封面都不加分；③cover_art 画面本身——据 note 画面描述/变体题材/画师风格判构图/姿态/出圈潜力/名场面复刻，note 没描述画面给 ≤12 并注明「快速评估，未逐张看图」；④key_issue 关键性——只认期号与 note 写明的首登场/起源/大事件/里程碑号（#1/#100…），普通期号 0-4；⑤series_heat 系列/角色热度——热门 15-20、普通连载 7-11、冷门 0-5。每维 basis 一句写具体依据；appreciation_basis 一句写主要驱动。",
    "",
    "单张变体：每张给 appreciation_score 0-100（封面画师 0-40 + 画面 0-35 + 话题 0-25）+ 一句 basis；已标变体必给。没变体数据的书只评整本。",
    "",
    `写入：用 set_appreciation_batch（用 DSH 工具 manhua_wall_action，name 传 action 名、args 传参）批量写回，每评完约 8 本写一批（不要逐本调用）：items 每条 {title 照抄书单、appreciation_dimensions 五维、appreciation_basis、appreciation_checked_at=${today}、variants:[{name, appreciation_score, appreciation_basis}]}。只动升值字段，不会冲封面/价格/归属。某批失败重试一次，还失败跳过继续。全部评完调用 finish_appreciation_refresh 收尾（有跳过的也调）。`,
  ].join("\n");
}

async function refreshCalendar(
  ctx: Ctx,
  source: "manual" | "daily",
): Promise<{
  started: boolean;
  already_running: boolean;
  up_to_date: boolean;
  missing_characters: string[];
  characters: string[];
  missing_artists: string[];
  artists: string[];
  missing_series: string[];
  series: string[];
  pruned: number;
  appreciation_started: boolean;
  appreciation_already_running: boolean;
  appreciation_done: number;
  appreciation_total: number;
  appreciation_due: number;
  secondary_started: boolean;
  secondary_due: number;
  cover_debt: number;
  cover_debt_included: number;
  window_books: number;
  incremental: boolean;
  series_prices_started: boolean;
  series_price_due: string[];
}> {
  const db = ctx.db<typeof schema>();
  // 一次并行查齐后面全部要用的表：偏好核查登记、升值状态、高价
  // 期刊行以前是走到哪查到哪（串行往返），现在首批一起拿。
  const [
    prefs,
    allRows,
    stateRows,
    markRows,
    purchaseRows,
    checkRows,
    appreciationStateRows,
    seriesKeyRows,
  ] = await Promise.all([
    loadPreferences(ctx),
    db.select().from(schema.releases),
    db.select().from(schema.calendarRefreshState),
    db.select().from(schema.variantPreorderMarks),
    db.select().from(schema.variantPurchaseMarks),
    db.select().from(schema.preferenceChecks),
    db.select().from(schema.appreciationRefreshState),
    db.select().from(schema.seriesKeyIssues),
  ]);
  const preferred: { name: string; publisher: "DC" | "Marvel" }[] = [
    ...prefs.dc.map((name) => ({ name, publisher: "DC" as const })),
    ...prefs.marvel.map((name) => ({ name, publisher: "Marvel" as const })),
  ];
  const preferredNames = new Set(preferred.map((entry) => entry.name));
  const preferredArtists = new Set(prefs.artists);
  const preferredSeries = new Set(prefs.series);
  const hasAnyPref =
    preferredNames.size > 0 ||
    preferredArtists.size > 0 ||
    preferredSeries.size > 0;
  const today = todayInShanghai();
  // Prune: released entries, and entries whose every attribution is no
  // longer preferred (no preferences at all = keep everything, the
  // calendar then shows all). An entry attributed to both sides keeps
  // the side still preferred; the removed side is cleared below.
  // A book already in the calendar under a preferred character may also
  // be a preferred artist's interior work without the artist tag (示例英雄
  // entered via 暴狼 while 示例画师 drew it): creators naming a
  // preferred artist counts as that artist's book.
  const creatorsArtist = (row: ReleaseRow): string | null =>
    row.creators
      ? (prefs.artists.find((name) => row.creators?.includes(name)) ?? null)
      : null;
  const stillWanted = (row: ReleaseRow) =>
    !hasAnyPref ||
    (row.character !== null && preferredNames.has(row.character)) ||
    (row.artistPreference !== null &&
      preferredArtists.has(row.artistPreference)) ||
    (row.seriesPreference !== null &&
      preferredSeries.has(row.seriesPreference)) ||
    creatorsArtist(row) !== null;
  const markKeys = new Set(
    markRows.map((mark) => preorderMarkKey(mark.title, mark.variantName)),
  );
  const purchasedTitleKeys = new Set(
    purchaseRows.map((mark) => mark.titleKey),
  );
  const prunable = allRows.filter(
    (row) =>
      !purchasedTitleKeys.has(row.title.trim().toLowerCase()) &&
      ((row.releaseDate < today &&
        !retainedForSecondary(row, markKeys, prefs.artists, today)) ||
        !stillWanted(row)),
  );
  if (prunable.length > 0) {
    await db.delete(schema.releases).where(
      inArray(
        schema.releases.id,
        prunable.map((row) => row.id),
      ),
    );
    ctx.invalidateQueries({ queryKey: ["releases"] });
  }
  const kept = allRows.filter((row) => !prunable.includes(row));
  // Clear a removed side's attribution on dual-attributed survivors so
  // chips/badges never show a preference the user took back; backfill
  // the artist tag on survivors whose creators name a preferred artist
  // but that entered the calendar under a character only.
  if (hasAnyPref) {
    const attributionUpdates: BatchItem<"sqlite">[] = [];
    for (const row of kept) {
      const character =
        row.character !== null && preferredNames.has(row.character)
          ? row.character
          : null;
      const artistPreference =
        row.artistPreference !== null &&
        preferredArtists.has(row.artistPreference)
          ? row.artistPreference
          : creatorsArtist(row);
      const seriesPreference =
        row.seriesPreference !== null &&
        preferredSeries.has(row.seriesPreference)
          ? row.seriesPreference
          : null;
      if (
        character !== row.character ||
        artistPreference !== row.artistPreference ||
        seriesPreference !== row.seriesPreference
      ) {
        attributionUpdates.push(
          db
            .update(schema.releases)
            .set({
              character,
              artistPreference,
              seriesPreference,
              updatedAt: new Date(),
            })
            .where(eq(schema.releases.id, row.id)),
        );
        row.character = character;
        row.artistPreference = artistPreference;
        row.seriesPreference = seriesPreference;
      }
    }
    const [firstUpdate, ...restUpdates] = attributionUpdates;
    if (firstUpdate) await db.batch([firstUpdate, ...restUpdates]);
  }
  const state = stateRows[0];
  const now = Date.now();
  // 三个到期小项互不依赖，并行派发（以前串行 await，刷新按钮要
  // 等三次 spawn 往返）：①升值快速通道（只评已标+FOC 14 天内，
  // 复用首批查好的表）②二级价（已标+偏好画师变体、发售后 7 天
  // 内、今天没查过）③已收藏系列高价期刊每周查价（没数据或核查
  // 超 7 天；24 小时派发闸门，新加系列不等闸门）。任一派失败
  // 不挡补书，下次刷新再派。
  const secondaryDue = secondaryDueList(kept, markRows, prefs.artists, today);
  const seriesPriceDueEntries = seriesKeyPriceDue(
    seriesKeyRows,
    prefs.series,
    today,
  );
  const seriesPriceDue = seriesPriceDueEntries.map((entry) => entry.name);
  const lastPriceSpawn = state?.seriesPriceSpawnedAt?.getTime() ?? 0;
  const seriesPriceShouldSpawn =
    seriesPriceDue.length > 0 &&
    (seriesPriceDueEntries.some((entry) => entry.isNew) ||
      now - lastPriceSpawn > 24 * 3600_000);
  const [appreciation, secondaryStarted, seriesPricesStarted] =
    await Promise.all([
      refreshAppreciation(ctx, false, {
        rows: kept,
        markRows,
        state: appreciationStateRows[0],
      }).catch(() => null),
      (async (): Promise<boolean> => {
        if (secondaryDue.length === 0) return false;
        const result = await ctx.agent
          .spawnTask(secondaryPriceMessage(secondaryDue, today), {
            dedupeKey: "secondary-price-check",
          })
          .catch(() => null);
        return result?.ok === true;
      })(),
      (async (): Promise<boolean> => {
        if (!seriesPriceShouldSpawn) return false;
        const result = await ctx.agent
          .spawnTask(seriesKeyPriceMessage(seriesPriceDue, today), {
            dedupeKey: "series-key-prices",
          })
          .catch(() => null);
        if (result?.ok !== true) return false;
        await db
          .insert(schema.calendarRefreshState)
          .values({ id: 1, seriesPriceSpawnedAt: new Date() })
          .onConflictDoUpdate({
            target: schema.calendarRefreshState.id,
            set: { seriesPriceSpawnedAt: new Date() },
          });
        return true;
      })(),
    ]);
  // 覆盖判断只看未发售的：发售后为二级价保留的书不算「这个偏好
  // 已经有书」，免得挡住新偏好补书。
  const upcomingKept = kept.filter((row) => row.releaseDate >= today);
  const coveredCharacters = new Set(
    upcomingKept.map((row) => row.character).filter((name) => name !== null),
  );
  const coveredArtists = new Set(
    upcomingKept
      .map((row) => row.artistPreference)
      .filter((name) => name !== null),
  );
  const missing = preferred.filter(
    (entry) => !coveredCharacters.has(entry.name),
  );
  const missingNames = missing.map((entry) => entry.name);
  const missingArtists = prefs.artists.filter(
    (name) => !coveredArtists.has(name),
  );
  const coveredSeries = new Set(
    upcomingKept
      .map((row) => row.seriesPreference)
      .filter((name) => name !== null),
  );
  const missingSeries = prefs.series.filter(
    (name) => !coveredSeries.has(name),
  );

  // 封面欠账（60 天内发售缺图的书）：欠账没清零，手动刷新也派
  // 补图任务，不等数据过期。
  const coverDebt = coverDebtRows(upcomingKept, today);

  const pending = state?.pendingCharacters ?? [];
  const pendingArtists = state?.pendingArtists ?? [];
  const pendingSeries = state?.pendingSeries ?? [];
  // 派过还没收尾（finish 会把 lastCheckedAt 推到派发之后）也算在跑：
  // 只补封面的任务 pending 名单为空，光看 pending 会重复派。
  const spawnedUnfinished =
    state?.lastSpawnedAt != null &&
    (state.lastCheckedAt == null ||
      state.lastSpawnedAt.getTime() > state.lastCheckedAt.getTime()) &&
    now - state.lastSpawnedAt.getTime() < CALENDAR_TASK_WINDOW_MS;
  const taskRunning =
    spawnedUnfinished ||
    ((pending.length > 0 ||
      pendingArtists.length > 0 ||
      pendingSeries.length > 0) &&
      state?.lastSpawnedAt != null &&
      now - state.lastSpawnedAt.getTime() < CALENDAR_TASK_WINDOW_MS);

  const incremental = source === "manual";
  const coverDebtIncluded = coverDebt.slice(
    0,
    incremental ? COVER_DEBT_MANUAL_MAX : COVER_DEBT_DAILY_MAX,
  );
  // 每日窗口书单：店里周日实际截止在未来 28 天内，或 14 天内
  // 发售。新增偏好的书还没入历、不在这里（走整偏好查）；已截止
  // 又不临近发售、和窗口外远期书都不进任务说明。手动不带窗口
  // 检查（每日做），手动只补新增偏好+封面欠账+到期小项。
  const windowBooks =
    source === "daily"
      ? upcomingKept
          .filter((row) => windowBookDue(row, today))
          .sort((a, b) =>
            (focDeadline(a.focDate) ?? a.releaseDate).localeCompare(
              focDeadline(b.focDate) ?? b.releaseDate,
            ),
          )
      : [];
  const base = {
    missing_characters: missingNames,
    missing_artists: missingArtists,
    missing_series: missingSeries,
    pruned: prunable.length,
    appreciation_started: appreciation?.started ?? false,
    appreciation_already_running: appreciation?.already_running ?? false,
    appreciation_done: appreciation?.done ?? 0,
    appreciation_total: appreciation?.total ?? 0,
    appreciation_due: appreciation?.due ?? 0,
    secondary_started: secondaryStarted,
    secondary_due: secondaryDue.length,
    cover_debt: coverDebt.length,
    cover_debt_included: coverDebtIncluded.length,
    window_books: windowBooks.length,
    incremental,
    series_prices_started: seriesPricesStarted,
    series_price_due: seriesPriceDue,
  };
  if (!hasAnyPref) {
    return {
      ...base,
      started: false,
      already_running: false,
      up_to_date: true,
      characters: [],
      artists: [],
      series: [],
    };
  }
  // 查谁（全增量，没有全量）：新增/变更偏好——核查登记里没有
  // （没被补书任务查完过），或日历里还没覆盖——手动和每日都查；
  // 每日另带未来 4 周 FOC 窗口内的已有书单逐本核对（新变体/
  // FOC 变化/讨论度/同刊下一期），窗口外远期书不进任务说明。
  // 升值/二级价/系列高价到期项上面已并行派小任务；checkRows 首批已查。
  if (checkRows.length === 0 && state?.lastCheckedAt) {
    // 登记表上线前已查过的偏好：以最近一次补书收尾时间为准一次
    // 性登记，免得上线后第一次手动刷新误判全员新增、全量重查。
    // 之后新加的偏好没有登记，照常增量补；登记前刚加、日历还没
    // 覆盖的靠 missing 判断兜住。
    const seedRows = [
      ...preferred.map((entry) => ({
        groupKey: "character" as const,
        name: entry.name,
        checkedAt: state.lastCheckedAt as Date,
      })),
      ...prefs.artists.map((name) => ({
        groupKey: "artist" as const,
        name,
        checkedAt: state.lastCheckedAt as Date,
      })),
      ...prefs.series.map((name) => ({
        groupKey: "series" as const,
        name,
        checkedAt: state.lastCheckedAt as Date,
      })),
    ];
    const seedStatements = seedRows.map((row) =>
      db.insert(schema.preferenceChecks).values(row).onConflictDoNothing(),
    );
    const [firstSeed, ...restSeeds] = seedStatements;
    if (firstSeed) await db.batch([firstSeed, ...restSeeds]);
    for (const row of seedRows) checkRows.push({ id: 0, ...row });
  }
  const checkedCharacters = new Set(
    checkRows
      .filter((row) => row.groupKey === "character")
      .map((row) => row.name),
  );
  const checkedArtists = new Set(
    checkRows.filter((row) => row.groupKey === "artist").map((row) => row.name),
  );
  const checkedSeries = new Set(
    checkRows.filter((row) => row.groupKey === "series").map((row) => row.name),
  );
  const targets = preferred.filter(
    (entry) =>
      !checkedCharacters.has(entry.name) || missingNames.includes(entry.name),
  );
  const artistTargets = prefs.artists.filter(
    (name) => !checkedArtists.has(name) || missingArtists.includes(name),
  );
  const seriesTargets = prefs.series.filter(
    (name) => !checkedSeries.has(name) || missingSeries.includes(name),
  );

  if (
    targets.length === 0 &&
    artistTargets.length === 0 &&
    seriesTargets.length === 0 &&
    windowBooks.length === 0 &&
    coverDebt.length === 0
  ) {
    return {
      ...base,
      started: false,
      already_running: false,
      up_to_date: true,
      characters: [],
      artists: [],
      series: [],
    };
  }
  const targetNames = targets.map((entry) => entry.name);
  if (
    taskRunning &&
    targetNames.every((name) => pending.includes(name)) &&
    artistTargets.every((name) => pendingArtists.includes(name)) &&
    seriesTargets.every((name) => pendingSeries.includes(name))
  ) {
    return {
      ...base,
      started: false,
      already_running: true,
      up_to_date: false,
      characters: targetNames,
      artists: artistTargets,
      series: seriesTargets,
    };
  }

  const result = await ctx.agent.spawnTask(
    calendarBackfillMessage({
      targets,
      artistTargets,
      seriesTargets,
      windowBooks,
      today,
      coverDebt: coverDebtIncluded,
      coverDebtTotal: coverDebt.length,
      source,
    }),
    {
      expectsAction: "finish_calendar_refresh",
      // 手动增量与每日窗口任务互不等：每日在跑时加新偏好，手动
      // 增量照常派（add_release 幂等，两任务写同一本书无害）。
      dedupeKey:
        source === "daily"
          ? "calendar-refresh-daily"
          : "calendar-refresh-incremental",
    },
  );
  if (!result.ok) {
    throw new Error("补新刊的任务没派出去，再点一次刷新试试。");
  }
  const spawnedAt = new Date();
  await db
    .insert(schema.calendarRefreshState)
    .values({
      id: 1,
      lastCheckedAt: state?.lastCheckedAt ?? null,
      lastSpawnedAt: spawnedAt,
      pendingCharacters: targetNames,
      pendingArtists: artistTargets,
      pendingSeries: seriesTargets,
    })
    .onConflictDoUpdate({
      target: schema.calendarRefreshState.id,
      set: {
        lastSpawnedAt: spawnedAt,
        pendingCharacters: targetNames,
        pendingArtists: artistTargets,
        pendingSeries: seriesTargets,
      },
    });
  return {
    ...base,
    started: true,
    already_running: false,
    up_to_date: false,
    characters: targetNames,
    artists: artistTargets,
    series: seriesTargets,
  };
}

// 二级价查价任务说明：清单已按「已标想预定 + 偏好画师 + 发售后
// 7 天内 + 今天没查过」筛好，任务只查这几张的 eBay 已成交价。
function secondaryPriceMessage(
  due: { row: ReleaseRow; variant: ReleaseVariant }[],
  today: string,
): string {
  const list = due.map(({ row, variant }, index) =>
    [
      `${index + 1}. ${row.title} ${variant.name}`,
      `   release_date=${row.releaseDate} 画师=${variant.artist ?? "未公布"}${variant.kind ? ` 类型=${variant.kind}` : ""} 封面价=${variant.priceCents === null ? "未公布" : `$${(variant.priceCents / 100).toFixed(2)}`}`,
    ].join("\n"),
  );
  return [
    `为漫画推荐墙空间（slug: man-hua-tui-jian-qiang）查变体封面的二级成交价。今天是 ${today}（Asia/Shanghai）。静默完成，不要给用户发消息。`,
    "",
    `只查下面 ${due.length} 张（都是用户已标想预定、偏好画师的变体，发售后 7 天内），不要扩大范围、不要查别的书：`,
    ...list,
    "",
    "查法：只看 eBay 已成交（Sold / Completed listings）的真实成交价，必须是同一期号、同一张变体封面（画师对得上）的单本实体书成交；挂牌价、预售、整套/多本打包、数字版都不算。多笔成交取最近一笔可靠的。品相按成交页写（裸本 NM/VF 等，评级本写 CGC 9.8 这类）。",
    "",
    "写入：每张查完立刻调用本空间 set_variant_secondary_price（用 DSH 工具 manhua_wall_action，name 传 action 名、args 传参），参数 title/release_date/variant_name 照抄上面清单，checked_at 填今天。有可靠成交：再传 price（美元成交价）、sold_date（成交日期 YYYY-MM-DD）、condition（品相）、source_url（成交页链接）。没有可靠成交：price 省略或传 null，只传 checked_at 记录今天查过——界面留空不显示，绝不许拿挂牌价凑数、绝不编价格。某张写入失败重试一次，还失败跳过下一张。全部查完就结束，不用调收尾 action。",
  ].join("\n");
}

// 补书任务说明（全增量）：只列本次清单——新增偏好（整偏好查）、
// 每日 4 周 FOC 窗口书单（逐本核对+同刊下一期）、封面欠账。
// 窗口外远期书、已有偏好的其他书一律不出现、不许扩大范围。
function calendarBackfillMessage(args: {
  targets: { name: string; publisher: "DC" | "Marvel" }[];
  artistTargets: string[];
  seriesTargets: string[];
  windowBooks: ReleaseRow[];
  today: string;
  coverDebt: ReturnType<typeof coverDebtRows>;
  coverDebtTotal: number;
  source: "manual" | "daily";
}): string {
  const {
    targets,
    artistTargets,
    seriesTargets,
    windowBooks,
    today,
    coverDebt,
    coverDebtTotal,
    source,
  } = args;
  const hasNewPrefs =
    targets.length > 0 || artistTargets.length > 0 || seriesTargets.length > 0;
  const list = targets
    .map((entry) => `- ${entry.name}（${entry.publisher}）`)
    .join("\n");
  const artistList = artistTargets.map((name) => `- ${name}`).join("\n");
  const seriesList = seriesTargets.map((name) => `- ${name}`).join("\n");
  const windowList = windowBooks
    .map((row) => {
      const deadline = focDeadline(row.focDate);
      const attribution = [
        row.character ? `character=${row.character}` : null,
        row.artistPreference
          ? `artist_preference=${row.artistPreference}`
          : null,
        row.seriesPreference
          ? `series_preference=${row.seriesPreference}`
          : null,
      ]
        .filter((part) => part !== null)
        .join(" ");
      const variantNames = (row.variants ?? [])
        .map((variant) => variant.name)
        .join("、");
      const buzzState =
        row.buzzScore === null
          ? "未查"
          : !isCurrentCriteria(row.buzzCriteriaVersion)
            ? "旧口径待重查（旧分作废，不要参考）"
            : row.buzzCheckedAt === today
              ? "今天已查"
              : row.buzzCheckedAt
                ? `查于 ${row.buzzCheckedAt}`
                : "已查日期未知";
      return `- ${row.title}（${row.publisherLabel}，发售 ${row.releaseDate}，FOC ${row.focDate ?? "未公布"}，店里截止 ${deadline ?? "未公布"}${attribution ? `，${attribution}` : ""}，已有变体：${variantNames || "无记录"}，讨论度${buzzState}）${row.sourceUrl}`;
    })
    .join("\n");
  const debtList = coverDebt
    .map(
      ({ row, missing, noVariants }) =>
        `- ${row.title}（发售 ${row.releaseDate}）缺图：${
          noVariants
            ? "整本无变体记录，先核对变体清单再逐张补图"
            : missing.join("、")
        } ${row.sourceUrl}`,
    )
    .join("\n");
  return [
    `为漫画推荐墙（slug: man-hua-tui-jian-qiang）「新刊日历」增量补数据。今天 ${today}（Asia/Shanghai）。静默完成，不给用户发消息。`,
    "",
    source === "daily"
      ? "每日增量（无全量重查），只做：①新增偏好整查 ②窗口书单逐本核对 ③封面欠账补图。清单外不要查——窗口书已按核查日期节流（临近截止/发售每天、其余 3 天一次），没列出的就是刚查过。目标 2-4 分钟。"
      : "手动增量（无全量重查），只做：①新增/变更偏好整查 ②封面欠账补图。清单外不要查，已有偏好的变化由每日窗口任务跟进。目标 2-3 分钟。",
    "",
    ...(hasNewPrefs
      ? [
          "① 新增/变更偏好（整查未来约两个月）：",
          ...(targets.length > 0
            ? ["偏好角色（中文名原样用作 character）：", list]
            : []),
          ...(artistTargets.length > 0
            ? ["偏好画师（原样用作 artist_preference）：", artistList]
            : []),
          ...(seriesTargets.length > 0
            ? ["偏好系列（原样用作 series_preference）：", seriesList]
            : []),
          "",
          "查法：角色先列其在连载刊物再逐刊核对（主线+重要衍生刊+特别篇+合订本，逐刊打勾；如蜘蛛侠含 Amazing 与 Midnight Spider-Man，衍生刊 character 一律填偏好角色名「蜘蛛侠」不填「午夜蜘蛛侠」）。画师查未来约两个月内页/主封面/重要变体（Card Stock/激励版算，纯路人小变体不算）。系列查新刊/再印（标题带版次，如 示例系列 #1 (3rd Printing)）/特别篇/合订本，不限出版社。同书命中多个偏好就多归属都填（如 示例画师 画 示例英雄：character+artist_preference）。日历已有条目缺本次归属的，写回补挂；无关条目不要动。某偏好确实没新刊就不写，不编。",
          "",
        ]
      : []),
    ...(windowBooks.length > 0
      ? [
          `② 窗口书单（${windowBooks.length} 本，店里截止 28 天内或 14 天内发售、且到了复查日期；按截止升序）：`,
          windowList,
          "",
          "逐本到来源页核对新公布变体、FOC/发售日变化，有变化写回（新变体带图）；没变化不用写，但书名要进收尾的 verified_titles（服务端据此节流，免得明天重查）。同刊下一期已公布且店里截止在未来 4 周内的整本写入，窗口外的不要写。讨论度：清单里 14 天内发售或实际截止 14 天内未到的、今天没查过的，按下面口径查；已截止/今天已查的跳过。",
          "",
        ]
      : []),
    ...(coverDebt.length > 0
      ? [
          `③ 封面欠账（本次 ${coverDebt.length} 本，欠账共 ${coverDebtTotal} 本，其余下次）：逐本到 LOCG 该书页取缺图变体的 S3 large 封面（不要小缩略图），压到 ≤480px 宽、≤80KB 写回（title/release_date/publisher/source 照现有条目，variants 只传缺图那几张 name 照抄名单 + cover_base64 用 base64（可用本机 Node 读取本地图片、调 createRuntime 的 add_releases，避免把大段 base64 贴进对话），其余字段省略）。来源确实还没公布图（占位/无图）的跳过并把书名进收尾 cover_checked_titles（服务端 7 天内不再派查这本），绝不拿别的封面凑；已公布的必须带图，只列名视为没查完。`,
          debtList,
          "",
        ]
      : []),
    "通用：foc_date 写核实到的出版社 FOC 日（通常周一），店里周日截止由页面换算，不要改成周日；查不到就省略，绝不推算。数据源优先 League of Comic Geeks（用 web_fetch 或本机 curl/urllib 分段读文本；封面取 S3 large 直链），查不到再用出版社 solicitations/零售商列表。已发售的不要写（日历里发售后留着的是查 eBay 二级价的保留书，独立任务管，本任务不碰、不查 eBay）。升值预测不要评（独立快速通道），不要传 appreciation 字段。",
    "",
    "写入：用 add_releases 批量写回（用 DSH 工具 manhua_wall_action，name 传 action 名、args 传参），每查完约 8 本写一批，不要逐本调用。每条：title 带期号、publisher、归属字段（至少一种；窗口书照抄清单归属）、release_date、foc_date（如核实到）、kind、price/creators/note（如有）、source_name、source_url（实际查的页面）、variants（name/artist/price/kind + cover_base64；本地图可用本机 Node createRuntime 读入 base64；只写核实到的，已公布图片的变体必须带图）。同名同发售日幂等更新，照常写。failed 里的条目单独重试一次，还失败跳过。",
    "",
    "讨论度 buzz（只查上面标注范围）：先在漫画墙项目根目录运行 `python scripts/buzz_counter.py \"书名1\" \"书名2\"`（只传本次要查的书），拿近 14 天 Google News 新闻条数、quantity_score_of_50（数量分满分 50）和证据清单。脚本只做数量预检：相关性必须由你复核，脚本 error 或没查到就按未查到写，不编条数；不要再逐本用 web_search 数新闻，也不要为这些书另开一轮社媒深挖。在证据清单上补互动分 0-30（几乎没 0-10，几十评论 15-20，几百+ 25-30）和事件驱动分 0-20（影视/大事件/创作者新闻 10-20，无=0），总分封顶 100；脚本数量分 + 互动 + 事件。buzz_basis 写具体内容+日期，查不到老实写「近两周没查到明显讨论」，buzz_checked_at 填今天。随该书条目一起写回（带上 foc_date 和归属），不要为 buzz 单独发一次调用。",
    "",
    hasNewPrefs
      ? "收尾：调用 finish_calendar_refresh，characters_checked/artists_checked/series_checked 传①查过的名字（没查到书的也传；窗口/欠账书名不要混进来），verified_titles 传②里查过但没变化的书名，cover_checked_titles 传③里查过仍没图的书名（没有就传空数组）。"
      : "收尾：调用 finish_calendar_refresh（characters_checked/artists_checked/series_checked 传空数组），verified_titles 传②里查过但没变化的书名，cover_checked_titles 传③里查过仍没图的书名（没有就传空数组）。",
  ].join("\n");
}

// 已收藏系列高价期刊：upsert 按 series_key + title_key 幂等。
// coverBlobKey/coverAsset 省略保留已存封面；价格字段整组以本次
// 核查为准（查不到可靠成交传 null，旧价不冒充新价）。
interface SeriesKeyIssueInput {
  seriesName: string;
  title: string;
  kind: "首登场" | "关键期号" | "独占变体" | "高价变体";
  note: string | null;
  coverBlobKey?: string | null;
  coverAsset?: string | null;
  priceCents: number | null;
  fmvCents: number | null;
  condition: string | null;
  trendPercent: number | null;
  trendBasis: string | null;
  sourceName: string;
  sourceDate: string | null;
  sourceUrl: string;
  checkedAt: string;
}

async function upsertSeriesKeyIssue(
  ctx: Ctx,
  input: SeriesKeyIssueInput,
): Promise<{ id: number; created: boolean; updated: boolean }> {
  const db = ctx.db<typeof schema>();
  const seriesKey = input.seriesName.trim().toLowerCase();
  const titleKey = input.title.trim().toLowerCase();
  const [existing] = await db
    .select()
    .from(schema.seriesKeyIssues)
    .where(
      and(
        eq(schema.seriesKeyIssues.seriesKey, seriesKey),
        eq(schema.seriesKeyIssues.titleKey, titleKey),
      ),
    )
    .limit(1);
  const values = {
    seriesName: input.seriesName,
    seriesKey,
    title: input.title,
    titleKey,
    kind: input.kind,
    note: input.note,
    coverBlobKey:
      input.coverBlobKey !== undefined
        ? input.coverBlobKey
        : (existing?.coverBlobKey ?? null),
    coverAsset:
      input.coverAsset !== undefined
        ? input.coverAsset
        : (existing?.coverAsset ?? null),
    priceCents: input.priceCents,
    fmvCents: input.fmvCents,
    condition: input.condition,
    trendPercent: input.trendPercent,
    trendBasis: input.trendBasis,
    sourceName: input.sourceName,
    sourceDate: input.sourceDate,
    sourceUrl: input.sourceUrl,
    checkedAt: input.checkedAt,
    updatedAt: new Date(),
  };
  if (existing) {
    await db
      .update(schema.seriesKeyIssues)
      .set(values)
      .where(eq(schema.seriesKeyIssues.id, existing.id));
    return { id: existing.id, created: false, updated: true };
  }
  const inserted = await db
    .insert(schema.seriesKeyIssues)
    .values(values)
    .returning({ id: schema.seriesKeyIssues.id });
  return { id: inserted[0]?.id ?? 0, created: true, updated: false };
}

// add_series_key_issue / 批量版共用的单条写入。
async function writeSeriesKeyIssueItem(
  ctx: Ctx,
  args: SeriesKeyIssueItemArgs,
): Promise<{ id: number; created: boolean; updated: boolean }> {
  assertValidDate(args.checked_at);
  if (args.source_date) assertValidDate(args.source_date);
  let coverBlobKey: string | null | undefined;
  if (args.cover_base64) {
    const cover = decodeImage(args.cover_base64, args.cover_content_type);
    coverBlobKey = `series-keys/${slugify(args.series)}-${slugify(args.title)}.${cover.extension}`;
    await ctx.blobs.put(coverBlobKey, cover.bytes, {
      contentType: cover.contentType,
    });
  }
  return upsertSeriesKeyIssue(ctx, {
    seriesName: args.series,
    title: args.title,
    kind: args.kind,
    note: args.note ? args.note : null,
    coverBlobKey,
    priceCents:
      args.price === undefined || args.price === null
        ? null
        : Math.round(args.price * 100),
    fmvCents:
      args.fmv === undefined || args.fmv === null
        ? null
        : Math.round(args.fmv * 100),
    condition: args.condition ? args.condition : null,
    trendPercent: args.trend_percent ?? null,
    trendBasis: args.trend_basis ? args.trend_basis : null,
    sourceName: args.source_name,
    sourceDate: args.source_date ?? null,
    sourceUrl: args.source_url,
    checkedAt: args.checked_at,
  });
}

// 欠查系列：偏好里有、但高价期刊一条没有（isNew，新加系列，
// 不等 24 小时派发闸门），或最近核查超过 7 天。
function seriesKeyPriceDue(
  rows: (typeof schema.seriesKeyIssues.$inferSelect)[],
  series: string[],
  today: string,
): { name: string; isNew: boolean }[] {
  if (series.length === 0) return [];
  const weekAgoDate = new Date(`${today}T00:00:00Z`);
  weekAgoDate.setUTCDate(weekAgoDate.getUTCDate() - 7);
  const weekAgo = weekAgoDate.toISOString().slice(0, 10);
  const due: { name: string; isNew: boolean }[] = [];
  for (const name of series) {
    const mine = rows.filter(
      (row) => row.seriesKey === name.trim().toLowerCase(),
    );
    if (mine.length === 0) {
      due.push({ name, isNew: true });
      continue;
    }
    const latest = mine.reduce(
      (max, row) => (row.checkedAt > max ? row.checkedAt : max),
      "",
    );
    if (latest <= weekAgo) due.push({ name, isNew: false });
  }
  return due;
}

function seriesKeyPriceMessage(dueSeries: string[], today: string): string {
  return [
    `为漫画推荐墙空间（slug: man-hua-tui-jian-qiang）更新已收藏系列的高价期刊价格。今天是 ${today}（Asia/Shanghai）。静默完成，不要给用户发消息。`,
    "",
    "要查的系列（名字写入时原样用作 series 字段）：",
    ...dueSeries.map((name) => `- ${name}`),
    "",
    "每个系列查它的关键期号/首登场/高价与独占变体（限量独占、激励版、首印变体、原型首登场等），目标每系列 5-12 条真正有市场价的，不要凑数。先按系列调用 list_series_key_issues（传 series=系列名，只拉该系列）看已有条目：已有的更新价格证据，新发现的补新条目；跌出高价范围的旧条目也更新 checked_at 和最新价，不要删。",
    "",
    "数据源：CovrPrice 每周热榜（Bleeding Cool / Comics Heating Up 转载的 Top 10 Hottest Comics，含 high sale 与 raw NM FMV）、eBay 已成交（Sold listings）、PriceCharting 成交记录。只写查到的真实成交/估值：price 传最近可靠成交价（美元），fmv 传来源给的当前估值（如 CovrPrice FMV），condition 传成交品相（裸本 NM/VF、评级 9.8 等），trend_percent/trend_basis 只在来源给了涨跌幅时传并写清时间窗（如「CovrPrice 7 天涨幅，周榜截至 2026-12-06」）。挂牌价不是成交价，绝不拿挂牌价凑数；查不到可靠成交的条目 price/fmv 传 null、note 里说明，绝不编价格、印量或成交记录。source_name/source_url/source_date 写实际查到的页面（周榜 source_date 写该周周日），checked_at 填今天。",
    "",
    "写入：用 add_series_key_issues 批量写回（用 DSH 工具 manhua_wall_action，name 传 action 名、args 传参），一个系列的条目一批写完，不要逐条调用。每条：series、title（带期号和变体名）、kind、note 一句为什么关键、价格字段如上。新条目必须带封面图（≤480px、≤80KB，cover_base64（可用本机 Node createRuntime 读本地图））；已有条目更新价格可省略封面。绝不拿别的封面凑。failed 里的重试一次，还失败跳过。全部查完结束，不用收尾 action。",
  ].join("\n");
}

// 示例系列 种子（2026-12-20 核实）：日历条目 FOC 为出版社 FOC 日
// （周一），店里实际截止为此前周日。#3/#1 三印/#2 二印 FOC
// 2026-12-14（店里 12-13 已截止），#4 FOC 2027-01-25（店里
// 2027-01-24 截止，还能预定）。封面资产为打包图（480px WebP），
// 没拿到图的变体只列名，靠封面欠账刷新补。

// 示例系列 高价期刊种子（2026-12-20 核实）：价格均为来源追踪的
// 真实成交高价 + CovrPrice FMV，涨幅只写来源给了的。周榜口径：
// Bleeding Cool 转载 CovrPrice Top 10，source_date 为该周周日。

async function loadPreferences(ctx: Ctx): Promise<Preferences> {
  const db = ctx.db<typeof schema>();
  const [rows, artistRows, seriesRows, knownRows] = await Promise.all([
    db
      .select()
      .from(schema.characterPreferences)
      .orderBy(asc(schema.characterPreferences.id)),
    db
      .select()
      .from(schema.artistPreferences)
      .orderBy(asc(schema.artistPreferences.id)),
    db
      .select()
      .from(schema.seriesPreferences)
      .orderBy(asc(schema.seriesPreferences.id)),
    db
      .select()
      .from(schema.preferenceNames)
      .orderBy(asc(schema.preferenceNames.id)),
  ]);
  const selected: PreferenceLists = {
    dc: rows.filter((row) => row.publisher === "DC").map((row) => row.name),
    marvel: rows
      .filter((row) => row.publisher === "Marvel")
      .map((row) => row.name),
    artists: artistRows.map((row) => row.name),
    series: seriesRows.map((row) => row.name),
  };
  // known = 登记过的名字 + 当前已选（登记表上线前的已选还没登记，
  // 并进来保证 chip 不丢；下次保存时一并登记）。
  const known: PreferenceLists = { dc: [], marvel: [], artists: [], series: [] };
  for (const row of knownRows) known[row.groupKey].push(row.name);
  for (const group of ["dc", "marvel", "artists", "series"] as const) {
    for (const name of selected[group]) {
      if (!known[group].includes(name)) known[group].push(name);
    }
  }
  return { ...selected, known };
}

async function savePreferences(
  ctx: Ctx,
  input: PreferenceLists,
): Promise<Preferences> {
  const db = ctx.db<typeof schema>();
  const dc = dedupeNames(input.dc);
  const marvel = dedupeNames(input.marvel);
  const artists = dedupeNames(input.artists);
  const series = dedupeNames(input.series);
  const rows = [
    ...dc.map((name) => ({ publisher: "DC" as const, name })),
    ...marvel.map((name) => ({ publisher: "Marvel" as const, name })),
  ];
  // Replace-all: delete then insert in one batch so a partial
  // failure can't leave a half-saved preference set.
  const statements: BatchItem<"sqlite">[] = [
    db.delete(schema.characterPreferences),
    db.delete(schema.artistPreferences),
    db.delete(schema.seriesPreferences),
    ...rows.map((row) => db.insert(schema.characterPreferences).values(row)),
    ...artists.map((name) =>
      db.insert(schema.artistPreferences).values({ name }),
    ),
    ...series.map((name) =>
      db.insert(schema.seriesPreferences).values({ name }),
    ),
    // 选过的名字都登记：以后取消选择 chip 还留着，再点恢复。
    ...(
      [
        ["dc", dc],
        ["marvel", marvel],
        ["artists", artists],
        ["series", series],
      ] as const
    ).flatMap(([groupKey, names]) =>
      names.map((name) =>
        db
          .insert(schema.preferenceNames)
          .values({ groupKey, name })
          .onConflictDoNothing(),
      ),
    ),
  ];
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
  // 取消选择的偏好删掉核查登记：重新加回时按新增处理，增量补书
  // 会整查它，而不是以为查过了只等窗口。
  const selectedChecks = new Set([
    ...dc.map((name) => `character:${name}`),
    ...marvel.map((name) => `character:${name}`),
    ...artists.map((name) => `artist:${name}`),
    ...series.map((name) => `series:${name}`),
  ]);
  const checkRows = await db.select().from(schema.preferenceChecks);
  const staleCheckIds = checkRows
    .filter((row) => !selectedChecks.has(`${row.groupKey}:${row.name}`))
    .map((row) => row.id);
  if (staleCheckIds.length > 0) {
    await db
      .delete(schema.preferenceChecks)
      .where(inArray(schema.preferenceChecks.id, staleCheckIds));
  }
  ctx.invalidateQueries({ queryKeys: [["recommendations"], ["midtown-deals"]] });
  return loadPreferences(ctx);
}

function dedupeNames(names: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of names) {
    const name = raw.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    result.push(name);
  }
  return result;
}

async function upsertRecommendation(
  ctx: Ctx,
  input: UpsertInput,
): Promise<{ id: number; created: boolean; updated: boolean }> {
  const db = ctx.db<typeof schema>();
  const [existing] = await db
    .select()
    .from(schema.recommendations)
    .where(
      sql`${schema.recommendations.date} = ${input.date} AND lower(${schema.recommendations.titleEn}) = lower(${input.titleEn})`,
    )
    .limit(1);

  if (existing) {
    const [updated] = await db
      .update(schema.recommendations)
      .set({
        publisher: input.publisher,
        titleZh: input.titleZh,
        titleEn: input.titleEn,
        creators: input.creators,
        startFrom: input.startFrom,
        synopsis: input.synopsis,
        reason: input.reason,
        // Only touch cover / characters / art style / previews when the
        // caller supplied a non-empty value; never clear the user's
        // status mark on an update.
        ...(input.coverBlobKey !== undefined
          ? { coverBlobKey: input.coverBlobKey }
          : {}),
        ...(input.coverAsset !== undefined
          ? { coverAsset: input.coverAsset }
          : {}),
        ...(input.characters && input.characters.length > 0
          ? { characters: input.characters }
          : {}),
        ...(input.artStyle ? { artStyle: input.artStyle } : {}),
        ...(input.artist ? { artist: input.artist } : {}),
        ...(input.highlightTags && input.highlightTags.length > 0
          ? { highlightTags: input.highlightTags }
          : {}),
        ...(input.previewItems && input.previewItems.length > 0
          ? { previewItems: input.previewItems }
          : {}),
        ...(input.buzzScore !== undefined && input.buzzScore !== null
          ? { buzzScore: input.buzzScore }
          : {}),
        ...(input.buzzBasis ? { buzzBasis: input.buzzBasis } : {}),
        ...(input.buzzCheckedAt
          ? { buzzCheckedAt: input.buzzCheckedAt }
          : {}),
        updatedAt: new Date(),
      })
      .where(eq(schema.recommendations.id, existing.id))
      .returning();
    if (!updated) throw new Error("更新推荐失败，请重试。");
    return { id: updated.id, created: false, updated: true };
  }

  const [inserted] = await db
    .insert(schema.recommendations)
    .values({
      date: input.date,
      publisher: input.publisher,
      titleZh: input.titleZh,
      titleEn: input.titleEn,
      creators: input.creators,
      startFrom: input.startFrom,
      synopsis: input.synopsis,
      reason: input.reason,
      coverBlobKey: input.coverBlobKey ?? null,
      coverAsset: input.coverAsset ?? null,
      characters: input.characters ?? [],
      artStyle: input.artStyle ?? null,
      artist: input.artist ?? null,
      highlightTags: input.highlightTags ?? [],
      previewItems: input.previewItems ?? [],
      buzzScore: input.buzzScore ?? null,
      buzzBasis: input.buzzBasis ?? null,
      buzzCheckedAt: input.buzzCheckedAt ?? null,
      status: "none",
    })
    .returning();
  if (!inserted) throw new Error("添加推荐失败，请重试。");
  return { id: inserted.id, created: true, updated: false };
}

// 讨论度 formula (fixed, transparent; past 14 days only — cumulative
// popularity does not count): dedicated posts/articles/videos/podcasts
// found in the window tier to 50 (0=0, 1=15, 2-3=30, 4-6=40, 7+=50),
// their interaction volume scores 0-30 (barely any 0-10, dozens of
// comments 15-20, hundreds+ 25-30), and an event driver in the window
// (film release/casting, big new issue, creator news) scores 0-20.
// Capped at 100. Old classics with no recent discussion score low on
// purpose.
function computeBuzzScore(
  itemCount: number,
  interactionScore: number,
  eventScore: number,
): number {
  const countScore =
    itemCount <= 0
      ? 0
      : itemCount === 1
        ? 15
        : itemCount <= 3
          ? 30
          : itemCount <= 6
            ? 40
            : 50;
  const clamp = (value: number, max: number) =>
    Math.max(0, Math.min(max, value));
  return Math.min(
    100,
    countScore + clamp(interactionScore, 30) + clamp(eventScore, 20),
  );
}

function buzzLabel(score: number): string {
  if (score >= 80) return "爆热";
  if (score >= 60) return "很热";
  if (score >= 40) return "讨论不少";
  if (score >= 20) return "有点动静";
  return "近两周没什么人聊";
}

// 升值空间预测等级：分数派生，阈值与页面筛选（高及以上 >=60、
// 很高 >=80）一致。
function appreciationLabel(score: number): string {
  if (score >= 80) return "很高";
  if (score >= 60) return "高";
  if (score >= 40) return "中";
  return "低";
}

// 单张变体潜力等级：高/中/低三档，阈值与整本「高」线（60）对齐，
// 中档下限 40。
function variantAppreciationLabel(score: number): string {
  if (score >= 60) return "高";
  if (score >= 40) return "中";
  return "低";
}

// 多维度总分 = 五维之和（各 0-20）；写入时服务端算，调用方传的
// appreciation_score 与维度不一致时以维度为准。
function appreciationDimensionsTotal(
  dimensions: AppreciationDimensions,
): number {
  return (
    dimensions.topicBuzz.score +
    dimensions.coverArtist.score +
    dimensions.coverArt.score +
    dimensions.keyIssue.score +
    dimensions.seriesHeat.score
  );
}

// 评分口径版本（升值/讨论度共用）：v2 = 激励比例不计分；v3 =
// 只看市场本身、不考虑用户偏好（偏好只影响选书、标记和评估先后）。
// 旧版本或版本为空的分数不展示、判欠账重评，避免旧偏好加权分继续
// 误导决策。以后口径再变只升这个常量。
const SCORE_CRITERIA_VERSION = 3;
const APPRECIATION_CRITERIA_VERSION = SCORE_CRITERIA_VERSION;

function isCurrentCriteria(version: number | null | undefined): boolean {
  return (version ?? 0) >= SCORE_CRITERIA_VERSION;
}

function currentDimensions(
  raw: unknown,
  criteriaVersion?: number | null,
): AppreciationDimensions | null {
  if (criteriaVersion !== undefined && !isCurrentCriteria(criteriaVersion)) {
    return null;
  }
  if (raw === null || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const keys = [
    "topicBuzz",
    "coverArtist",
    "coverArt",
    "keyIssue",
    "seriesHeat",
  ] as const;
  for (const key of keys) {
    const dimension = record[key];
    if (
      dimension === null ||
      typeof dimension !== "object" ||
      typeof (dimension as { score?: unknown }).score !== "number" ||
      typeof (dimension as { basis?: unknown }).basis !== "string"
    ) {
      return null;
    }
  }
  return raw as AppreciationDimensions;
}

function currentVariantAppreciation(
  variant: ReleaseVariant,
): NonNullable<ReleaseVariant["appreciation"]> | null {
  const appreciation = variant.appreciation;
  if (
    !appreciation ||
    (appreciation.criteriaVersion ?? 0) < APPRECIATION_CRITERIA_VERSION
  ) {
    return null;
  }
  return appreciation;
}

function assertValidDate(value: string) {
  const [year = 0, month = 0, day = 0] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new Error(`date 不是有效日期：${value}`);
  }
}

function slugify(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return slug || "comic";
}

const IMAGE_TYPES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
};

function decodeImage(
  base64: string,
  declaredType: string | undefined,
): { bytes: Uint8Array; contentType: string; extension: string } {
  let payload = base64.trim();
  let dataUrlType: string | undefined;
  const dataUrl = /^data:([^;,]+);base64,(.*)$/s.exec(payload);
  if (dataUrl) {
    dataUrlType = dataUrl[1];
    payload = dataUrl[2] ?? "";
  }
  const bytes = new Uint8Array(Buffer.from(payload, "base64"));
  if (bytes.length === 0) {
    throw new Error("图片为空，无法保存。");
  }
  if (bytes.length > 10 * 1024 * 1024) {
    throw new Error("图片超过 10MB，请压缩后再传。");
  }
  const sniffed = sniffImageType(bytes);
  const contentType = sniffed ?? dataUrlType ?? declaredType;
  const extension = contentType ? IMAGE_TYPES[contentType] : undefined;
  if (!contentType || !extension) {
    throw new Error("图片只支持 JPEG / PNG / WebP / GIF。");
  }
  return { bytes, contentType, extension };
}

function sniffImageType(bytes: Uint8Array): string | undefined {
  const [b0 = 0, b1 = 0, b2 = 0, b3 = 0] = bytes;
  if (b0 === 0xff && b1 === 0xd8 && b2 === 0xff) return "image/jpeg";
  if (b0 === 0x89 && b1 === 0x50 && b2 === 0x4e && b3 === 0x47)
    return "image/png";
  if (b0 === 0x47 && b1 === 0x49 && b2 === 0x46) return "image/gif";
  if (
    b0 === 0x52 && // R
    b1 === 0x49 && // I
    b2 === 0x46 && // F
    b3 === 0x46 && // F
    bytes[8] === 0x57 && // W
    bytes[9] === 0x45 && // E
    bytes[10] === 0x42 && // B
    bytes[11] === 0x50 // P
  ) {
    return "image/webp";
  }
  return undefined;
}

// Referenced so the row type stays part of the module contract.
export type { RecommendationRow };
