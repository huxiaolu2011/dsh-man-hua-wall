# Changelog

## 1.24.0 — 2026-12-26（本地更新，未发布）

- README 重写精简：功能概览、安装、AI 调度/费用、数据备份、更新、测试与已知限制，去掉 1.23.1 前超长单段和重复细项。
- 版本升到 1.24.0；功能代码未改（仍为 1.23.1 的按钮文案与功能状态）。

## 1.23.1 — 2026-12-26（本地更新，未发布）

- 文案修正：收藏卡按钮「LOCG 一键补全」改名为「LOCG 补画师/编剧」，相关 aria-label、能力说明、手动添加说明同步更新，避免误解为补封面；功能不变。

## 1.23.0 — 2026-12-26（本地更新，未发布）

- 整体换装经典报刊印刷 × 现代美漫分镜：`theme.ts` LIGHT/DARK 与 theme.css 两套色板同步改为旧纸米黄、墨黑描边、美漫红（白天）/报刊黄（黑夜）强调、暖色 chip。
- 新增 `comic-app` 页面网点底、3px 墨线+硬阴影报头、红/黄印刷 tab、粗线 SectionHeading 黄黑条、caption 式本周处理、粗边硬阴影卡片、方角搜索框、主按钮硬阴影/按压位移、选中红黄反白、圆角收敛到 3–5px、移动端减阴影；保留 44px 点击区、focus-visible、forced-colors 与 reduced-motion。
- 本地开发测试台按用户要求完全移除（恢复被改文件、删除 dev-console.tsx/exclude），未进入仓库。

## 1.22.1 — 2026-12-26（本地更新，未发布）

- 修复「更多」折叠与 AI 面板状态不同步：点「收起更多」现在同时 `setAiPanelOpen(false)`；AI 面板渲染条件增加 `headerMoreOpen &&`，折叠后不会再留在页面上。

## 1.22.0 — 2026-12-26（本地更新，未发布）

- 从原项目包恢复 `client/src/classicPool.ts`（60 本，已校验长度 60）；`buildTitleSuggestions` 候选源顺序补经典池：新刊日历 → 已收藏 → 推荐墙 → 经典池 60 本 → 偏好名 → 中英别名；别名含中文/英文名、角色、编剧、画师。
- 能力说明页更新：经典池 60 本列为已支持（书名联想候选）；未实现项只剩出版社偏好扫描（偏好仍为角色/画师/系列三组）。

## 1.21.0 — 2026-12-26（本地更新，未发布）

- 日志脱敏：scheduler 新增 sanitizeSchedulerMessage，任务结果/失败消息与 history 中 Windows/Unix 用户路径换 `<路径>`、邮箱换 `<邮箱>`；载入旧 scheduler.json 也清洗 lastMessage 与 history；runtime 导出该函数并已做直接测试。
- 剩余规范可落地项：购买台账新增「渠道统计」（非零渠道计数 + 未填计数，不换汇）；手动添加的系列输入框接 datalist（偏好系列 + 日历 series_preference 去重，最多 100）。
- 新增「更多 → 能力说明」弹层：列已支持、暂未支持/已知限制（出版社偏好扫描、经典池 60 本、搜索每组前 4、推荐墙无单条来源、进程内任务锁、AI 调度历史在 DSH 侧、缓存自愈清理本地状态等）与数据/隐私说明；支持 Esc/点遮罩/按钮关闭。

## 1.20.0 — 2026-12-26（本地更新，未发布）

- scheduler state 新增可选 history（最近 30 次）；每次 runJob finally 记录 id/标签/开始结束/成功失败/消息；runJob 原有 running Set 防重入保留；status 中已有 running。
- 新增 `GET /manhua/api/task-history`：返回 running、jobs（enabled/lastStatus/lastRunAt/nextRunAt/lastMessage）、history、note。
- AI 调度与费用面板底部新增「后台脚本任务」：显示两任务上次结果/下次时间/失败消息/运行中标记，可刷新状态，可展开最近 8 条历史；明确说明进程内任务锁会跳过重复触发。

## 1.19.0 — 2026-12-26（本地更新，未发布）

- 页头降密度：默认只显示标题统计、搜索、五 tab、本周处理；刷新数据/外观/我的偏好/AI 调度与费用 + 自动任务说明 + 导出按钮收进「更多」折叠（aria-expanded/aria-controls）。
- 空状态可执行按钮：推荐墙空 → 打开偏好/刷新本地数据；新刊空 → 打开偏好/刷新；热炒空 → 刷新/打开偏好；中城空 → 刷新/清除筛选；已收藏原有空状态按钮保留。
- 20/22 可访问性：theme.css 全局非禁用 button/[role=button] cursor:pointer、禁用 button cursor:not-allowed；forced-colors 模式下焦点轮廓改 3px Highlight；原有 2px focus-visible 和 prefers-reduced-motion 保留。现有状态徽章均带文字/图标，不只靠颜色。
- ReleaseCalendar 新增 onOpenPrefs prop；偏好提示改为「更多 → 我的偏好」。

## 1.18.0 — 2026-12-26（本地更新，未发布）

- `rankSearchDetailed` 新增隐藏弱匹配计数与 includeWeak 开关；原 rankSearch 行为不变，加 1 个测试（总 61 checks）。
- 全局搜索结果高亮命中关键词（NFKC/大小写/去标点归一化后映射原文字段）；搜索框支持 ↑↓ 选结果、Enter 打开、Esc 清空，aria-activedescendant 指向当前命中。
- 搜索历史存 `localStorage` 键 `comic-wall-search-history-v1`（最多 8 条，可清空）；空查询时显示最近搜索与当前偏好（角色/画师/系列）快捷词。
- 强命中存在时显示「已隐藏 N 条弱匹配（英文单单词子序列）」，可点「仍然显示更多」；显示弱匹配后可用「只显示强匹配」还原。

## 1.17.0 — 2026-12-26（本地更新，未发布）

- 手动添加明确说明：只保存填写内容，不自动查封面/价格/估值；填 LOCG 编号（纯数字或 /comic/ 链接）后，保存时把 source 指向 LOCG 页面（`source_name=LOCG`, `source_url=.../comic/<id>`）。
- 收藏卡在条目有 `locg_id` 且缺 creators 或变体画师时显示「LOCG 一键补全」按钮；调用 `POST /manhua/api/locg-enrich`（单并发保护），复用 enrichLocgMetadata 只补空白的 variant artist / creators，不补封面、不动价格/升值/标记。
- `locg-metadata.ts` 补支持仅带 `locg_id` 的条目构建 LOCG URL；手动添加无法在保存时自动补的封面仍需上传或另补，查不到会显示无数据。

## 1.16.0 — 2026-12-26（本地更新，未发布）

- 已收藏筛选：状态（全部/待到货/已到手/在读/已评级/有签名/待付/缺封面）、出版社、渠道（预设+自定义+未填计数）；筛选时系列分组自动展开，命中显示「筛选命中 N / 共 M 本」。
- 已收藏批量操作：批量模式勾选、全选当前、取消；批量改到货阅读状态/存放位置/渠道/出售状态（只发填写的字段，其余保留），批量移出，导出选中 JSON。
- FavoriteCard 加下一步快速状态按钮（待到货→已到货→在读→已读完），保存后自动刷新；可选项变更少。
- 复制清单按钮：复制内容顺序跟随当前分区/排序（出版社分区→系列组，或位置分组，或全局排序）。

## 1.15.0 — 2026-12-26（本地更新，未发布）

- 数据可信度：`list_releases` 增加 `verified_at`、`cover_checked_at` 返回；新刊卡显示来源名与核查/封面查于日期，详情来源链接旁显示核查日期（未记录明确标出）。
- 讨论度/升值分数 summary 加「AI 估」标签，说明文案改为“是 AI 估算，不是事实”。
- 中城 DealCard 显示发现日期 `found_date`。热炒卡片原有来源+查于日期保留。

## 1.14.0 — 2026-12-26（本地更新，未发布）

- 新用户空墙时显示 3 步引导（选偏好 / AI 调度与费用 / 去收藏手动添加），可跳过；跳过状态存 localStorage `comic-wall-onboarding-dismissed-v1`。
- 页头新增「AI 调度与费用」面板：显示三条任务状态、下次时间、单条启用/暂停、全部开启/暂停；成本明示（满周约 42–91 万 token，登记 0 token，DSH 关闭不跑）。新增同源 API：`GET /manhua/api/ai-schedules`、`POST /manhua/api/ai-schedules/toggle`。
- Token 估算页脚现在显示真实开启条数，不再固定写“调度暂停”。

## 1.13.0 — 2026-12-26（本地更新，未发布）

- 已收藏排序升级：系列（默认）、字母 A–Z、位置、升值、讨论度、入手价、收藏日期；选择写入 localStorage 键 `comic-wall-collection-sort`。
- 系列 / 字母 A–Z 排序按出版社分区：DC→Marvel→Image→Dark Horse→IDW→BOOM!→Dynamite→Titan→自定义→其他；区头显示张数和系列数。同系列跨出版社的收纳 key 带区前缀，独立展开。
- 位置排序按存放位置分组（未填最后）；升值 / 讨论度 / 入手价 / 收藏日期全局平铺。系列组头补最高升值、最高讨论、批量位置摘要和「展开全部 / 收起」提示。
- 本地缓存前缀升级 `comic-wall-v5:`；插件入口加 ErrorBoundary：渲染异常时清空本地缓存（保留主题模式），带时间戳参数强制重开；15 秒内重复异常显示错误面板防循环。

## 1.12.1 — 2026-12-26（本地更新，未发布）

- 手动书名联想支持键盘 ↑/↓ 循环、Enter 回填、Esc 收起；高亮项与 `aria-activedescendant` 同步，鼠标悬停也会高亮。

## 1.12.0 — 2026-12-26（本地更新，未发布）

- 新增共享 `client/src/search-match.ts`：统一 6 档匹配口径（前缀/精确 → 英文包含 → 中文包含 → 拼音全拼/首字母 → 中英文别名 → 英文单单词内子序列），按档排序，有前缀/包含强命中时隐藏第 6 档弱子序列。
- 修复跨词子序列误联想：`hulk` 不再命中 Red Hood and the Outlaws。新增 34 个角色中英别名/拼音表，`Abs` 可到绝对超人、`sprmn` 到 Superman、`chaoren`/`cr` 到 超人、`superman` 到 超人。
- 全局五页搜索与偏好搜索改用同一套匹配。手动书名联想的来源顺序改为新刊 → 已收藏 → 推荐墙 → 偏好角色/系列 → 别名，点选可带出出版社/系列但不覆盖手填；手动表单新增「系列（可不填）」写入 series_preference。
- 新增 13 条 `tests/search-match.test.mjs` 并接入测试 runner。

## 1.11.0 — 2026-12-26（本地更新，未发布）

- 手动添加收藏的书名输入支持模糊联想：输入 ≥2 个字符时，从新刊日历标题、推荐墙中英标题和常见 Absolute 中英预设别名中匹配；支持前缀/子串/英文首字母/字符顺序模糊匹配（如 `Abs`、`绝超`）。最多显示 8 条，点击一行回填书名。

## 1.10.0 — 2026-12-26（本地更新，未发布）

- 分发修复：三条 AI 调度的 prompt 改为相对路径（当前 cwd=插件根目录），`cwd` 动态用 PACKAGE_ROOT；去掉写死的本机绝对路径。
- 打包修复：`files` 现在带上三份运行 runbook、`scripts/reminders.mjs` / `weekly-report-candidates.mjs` / `data-quality.mjs` / `_runtime-paths.mjs`、`client/src/release-window.ts` 和 CHANGELOG。
- 新装 AI 调度默认 paused：插件首次注册三条任务但不激活；去 DSH 自动化任务页手动启用后，插件卸载/重载会记住选择（dataDir 的 `ai-schedules-optin.json`）。已有全开的用户重载后仍为 active。
- 三个 Node helper 改用动态 dataDir：`MANHUA_WALL_DATA_DIR` → `$DSH_HOME/man-hua-wall` → `~/.dsh/man-hua-wall`，packageRoot 从脚本位置推导。
- README 补充 Node 在 PATH、Python+Pillow 依赖、AI 调度默认暂停与开启方式。

## 1.9.0 — 2026-12-26（本地更新，未发布）

- Cross-tab global search: one header search box over 推荐墙 / 中城降价 / 近期热炒 / 新刊 / 已收藏 (top 4 each); queries fetch their tabs on demand; 推荐墙 hits open the detail.
- Header 「本周处理」 row: 本周截止 / 已标想订 / 预定中 / 待付, clickable to the relevant tab. Added 「复制想订清单」 next to the preorder batch image, and 「导出全部 JSON」 (pulls all five read lists into one download).
- Collection advances: unpaid_price, expected_arrival_date, sale_status (holding/for_sale/sold), sold_price + sold_currency, seller; editable in the purchase-record form and returned by list_releases. Series groups show a rough issue-based 集齐 progress.
- Release metadata: locg_id, edition, cover_status (covered/pending/unpublished) stored, returned; manual collection form can entry them.
- Recommendation highlight_tags (故事好/画得好/点子新): add_recommendation accepts, list returns, recommendation detail shows and 推荐墙 filters by one highlight.
- Migration 0026 adds all the above columns. NOT yet implemented in this round: Midtown price-history sparkline / product-page price check / GN discount area; a complete cover_status editing+display workflow for existing releases.

## 1.8.0 — 2026-12-26（本地更新，未发布）

- Share cards: canvas-generated single-book cards with preview, download, copy
  image and system share for recommendation details, release details and
  collected releases (cover, title, meta, current scores, reason).
- Preorder batch image: calendar generates a shareable collage/list of the
  earliest marked variants (cover collage, variant list, estimated total and
  unpriced note), using the existing `want_preorder` marks.
- Manual collection add: 「已收藏」 has a 「＋ 手动添加」 form (title, publisher,
  release date, variant, artist, purchase price/currency/channel/date, optional
  cover file). Uses `add_release(manual:true)` → `set_variant_purchased` →
  `set_purchase_record`.
- `add_release` accepts optional `manual: true`: preserves past-dated items and
  exempts manual entries from the preference-attribution requirement; normal
  adds are unchanged. Added regression for manual old item + past without flag.
- Purchase form: grading and signature are now opt-in checkboxes. Their inputs
  only render when checked; saving with a box unchecked sends null for the whole
  group and clears stored values (explicit-null backend regression added).
- Added missing share button theme tokens (`--control-border`, `--overlay`) for
  light/dark.

## 1.7.0 — 2026-12-26（本地更新，未发布）

- Purchase ledger gains optional collectible details: grading company / grade /
  certificate number, signer / signature authentication, raw condition grade,
  storage location, quantity, and purchase currency (USD/CNY/HKD/JPY/EUR).
- Additive migration `0024_add_purchase_details.sql` keeps existing ledgers:
  `quantity = 1`, `currency = USD`, other new fields empty.
- `set_purchase_record` validates grading and signature groups as all-or-nothing,
  returns the new fields from `list_releases`, and the collection form/summary
  edits and totals them per currency without conversion.
- Backend regression checks cover defaults, new-field round trip, omission
  preservation, and incomplete grading rejection.
- Score criteria moved to v3 (market-only): release buzz and top-level
  appreciation carry `buzz_criteria_version` / `appreciation_criteria_version`
  and must be stamped as version 3 to be visible; variant appreciation already
  uses a per-variant version. Older or versionless scores are hidden and remain
  in the normal appreciation re-evaluation queue. Adding or updating a release
  without a new score does not make an old score current.
- The appreciation fast-assessment prompt no longer passes or weights preferred
  artists; both scoring prompts state that preferences do not affect scores.
  Migration `0025_add_score_criteria_versions.sql` adds the two nullable columns
  (existing score data is kept but hidden until re-evaluated).
- Adopted the Muse hybrid script/AI split: added `scripts/buzz_counter.py`
  (14-day Google News count, quantity points and evidence only) and
  `scripts/appreciation_rules.py` (deterministic reference scoring; file or
  stdin input). Both are optional helpers and never write to the wall.
- The generated calendar-refresh prompt and runbooks now tell the agent to run
  the count script first instead of asking AI to count news via repeated
  searches. Daily recommendation candidates are only checked after the seeded
  pick; the fast-assessment prompt keeps its existing no-search constraint.
- UI refreshed from the current Muse UI reference (adapted to DSH, not copied):
  「已收藏」 is promoted from a sub-view to the fifth top-level tab; the header
  has a compact three-state appearance button; the header shows the plugin
  version (v1.7.0); the footer has an expandable DSH-specific AI token estimate.
- Token estimate footer (display only, no request/database): daily recommendation
  3–6万 ×7 (21–42) + daily 09:15 window/buzz/appreciation 3–7万 ×7 (21–49) +
  weekly report 0.1–0.3万 = about 42–91万 token/week, about 180–390万/month at
  4.3 weeks; scripts (covers/Midtown/page refresh) 0; manual AI research is
  on-demand and excluded. It explicitly says these are estimates for when the
  currently paused DSH schedules are resumed, not a measured bill.

## 1.6.0

Neutral, empty-first release for GitHub.

- Removed the legacy first-boot seed system: no personal recommendations,
  preferences, reading marks, purchase marks, deal/buzz/key-issue datasets, or
  bundled cover assets are imported or shipped.
- Removed the five legacy `seed_*` actions; the public action surface is now
  30 generic actions.
- Client no longer imports bundled image assets; missing artwork falls back to
  the normal "no cover" UI state.
- Added a neutral backend integration test that boots from an empty temp
  database and covers preferences, recommendations, release variants,
  preorder/purchase marks, the purchase ledger, and restart persistence.
- Added `npm test` (build-first cross-platform runner), GitHub Actions CI,
  Dependabot, contributing and security docs.
- Version is bumped for the breaking removal of seed endpoints.

## Earlier versions

1.5.x and earlier were private development snapshots and are not part of this
repository history.
