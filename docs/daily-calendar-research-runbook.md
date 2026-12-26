# 漫画推荐墙 · 每日窗口 / 讨论度 / 升值任务手册

> 插件托管的每日任务：每天 09:15（Asia/Shanghai），通过 DSH ctx.schedule 的 new_once 复用会话执行。它在 Host 08:55 封面任务之后跑。
> 目标：把 `refresh_calendar` 派出的**到期 AI 待办**接完；不做全库重查，不扩大清单。
> 每期开头先跑 **今日提醒**：当前会话 cwd 已设为插件根目录，运行 `node scripts/reminders.mjs`（只读，不做网络搜索；已购到货/阅读、7 天内 FOC 截止、命中偏好的中城折扣）。把它的输出原样放在最终回复最前面。
> 分工（Muse 混合方案）：**能做确定性的先跑脚本，AI 只判相关性、画面/关键性和写证据**。脚本只返回参考/证据，成功失败都要如实记录，不能拿默认分冒充已查证。
> **省 token 硬闸（2026-12-26）**：先跑「脚本先行」里的脚本，脚本成功返回的数量分/证据直接使用，禁止再用 `web_search` 复核同一字段；只有 `error` 或明显矛盾才补查，最多 1 次。全轮 `web_search` ≤ 3 次、`web_fetch` ≤ 3 次（含查漏），到上限就写「未查到/待查」收尾。同一 URL/同一新闻本轮只 fetch 一次；7 天内已查过、无新日期/新事件/新变体的字段沿用旧证据并注明日期，不重查（待办 prompt 若标注今日已查则跳过）。脚本失败如实汇报失败原因，不拿默认分冒充。

## 步骤

1. 先读本手册（插件根目录的 `docs/daily-calendar-research-runbook.md`）；需要状态时用 `manhua_wall_status`。
2. 调 `manhua_wall_status`，看 `health` / `pending_tasks`（有无旧待办）、`appreciation`、`cover_debt`。
3. 调 `manhua_wall_action`：`name="refresh_calendar"`，`args={"source":"daily"}`。
   - 这是每日入口：会删过期/不相关的日历条目、派 **窗口书（未来 4 周 FOC 到期）核对 + 近 14 天讨论度**、**升值快速通道**（`appreciation_started / appreciation_due`）、以及到期的 secondary-price / series-key-prices / 封面欠账任务。返回里的 `window_books`、`appreciation_due`、`secondary_due`、`series_price_due`、`cover_debt_included` 就是本次清单。
   - 不要用 `manhua_wall_refresh` 的默认手动入口（那会传 source=manual，不带窗口书单）。必须用上面这个 action。
   - 若返回 `already_running`/`up_to_date`，仍去看 `pending_tasks`：有到期待办就接着做；没有就一行汇报结束。
4. 再调 `manhua_wall_status` 看 `pending_tasks`（新生成的文件是刚刚这次 refresh 的）。用 `manhua_wall_read_task` 逐个读，按文件里的清单与规则执行。
   - `calendar-refresh-daily-*.md`：只查清单里列出的窗口书（变体、FOC/日期、讨论度等），不要动列表外；写回用 `manhua_wall_action`（`add_releases` / `add_release` 等），最后 `finish_calendar_refresh` 收尾。
   - `appreciation-refresh-*.md`：只评清单里的待评书，按 prompt 的五维口径用 `set_appreciation_batch` 批量写，最后 `finish_appreciation_refresh`。
   - `secondary-price-*.md` / `series-key-prices-*.md`：若这次 refresh 派了，按 prompt 处理完，无需 finish action。
   - 旧 prompt 里若出现 `artifact.invoke_action` / `browser.open` / `$file` 等旧平台措辞：一律用 DSH 工具替代——`manhua_wall_action`、`web_search` / `web_fetch`（或本机 curl/urllib）、图片用 base64（可写本机 Node 脚本用 `createRuntime` 读取本地图调 `*_add*`，避免把大段 base64 放进对话）。新 prompt 已改成 DSH 工具名。
5. 收尾后再看 `manhua_wall_status`（pending 清掉、`health.oldest_pending_hours`）。若失败，写明失败原因，留待明天重试；不要重试超过一次。
6. 最终回复：第一段是 `scripts/reminders.mjs` 的原文（没有到期项会是一行「今天无到期提醒。」），后面最多一行窗口汇总。例如 `今日窗口：核对 0 本，升值评估 0 本，无变化。`。没有长篇推送；不要动推荐墙的每日推荐。
7. 不新建任务、不改代码，不加清单外的书；所有来源/依据必须真实，查不到就写「未查到」。
8. 数据体检：收尾前运行 `node scripts/data-quality.mjs --json`。若 `ok=false` 或有缺口，在最终回复加一行：`数据体检：主封面缺 N / 高价期刊缺图 M / 推荐预览不足 K`（数字取自 JSON）。不要在这次任务里顺手去抓不在清单里的封面；这是给用户的告警。

## 脚本先行（省 token，强制；先于任何 web 搜索）

- **讨论度数量预检**：只对本次清单中标注要查讨论度的书运行；当前会话 cwd 已设为插件根目录：
  `python scripts\buzz_counter.py "书名1" "书名2" ...`
  用输出的 `news_count_14d`、`quantity_score_of_50`、`evidence` 作输入。脚本只数 Google News 近 14 天新闻/文章并检测事件关键词（0 条 0、1 条 15、2–3 条 30、4–6 条 40、7+ 条 50）。**相关性要 AI 复核**，互动分 0–30、事件驱动分 0–20 也由 AI 判断；脚本数量分不是最终讨论度。不要逐本用 `web_search` 重复数新闻，也不要为这些书另开一轮社媒深挖。`error` 非空或没查到就写「未查到/待查」，不猜条数。
- **升值规则初筛**：待评书先整理短 JSON（`title`、`artist`、仅当前 v3 的 `buzz_score`、画面 0–20 的 `art_score`、`key_flags`、`reprint_count`；变体另加 `"variant": true`），写成本地临时文件再运行：
  `python scripts\appreciation_rules.py signals.json`
  规则分只作**初筛/对照**（Muse 2026-12-24 用已收藏样本校准，样本很小），不能代替带依据的最终五维/单张分，也不能把规则默认分写成已查证。最终仍按 v3：只看市场，偏好画师/角色/系列不加分；激励比例/箔面不计分。证据不足就按规则/待办要求写低分并注明，不要为了凑分再深搜。
- **别再让 AI 做确定性工作**：中城抓取/折扣计算是 `midtown_sync.py`（Host 定时），周报候选是 `weekly-report-candidates.mjs`，提醒是 `reminders.mjs`，封面/元数据抓取是对应的 Python/工具。AI 只处理脚本结果里需要判断的剩余部分；不为同一字段再做一轮搜索。
- **只按清单规模做**：脚本只处理待办列出的书名，不扫全库；一轮拿齐脚本输入，再按批写回。
- **缓存复用（方案 5）**：`buzz_checked_at` / `verified_at` / 价格检查日在 7 天内且本次没有新日期、新变体、新事件提示的字段，直接沿用记录并注明查询日期，不再搜索；同一来源链接或同一新闻一轮只读一次。记录缺失或过期才查。
