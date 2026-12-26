# 漫画推荐墙 · 每周选书情报表（周报）手册

> 插件托管的每周任务：每周四 14:32（Asia/Shanghai），通过 DSH ctx.schedule 的 new_once 复用会话执行。
> 只读现有数据库，不新增网络搜索、不写库、不新增推荐；目的是给 Morty 一份能快速看的「本周还能订什么」。
> **省 token 硬闸（2026-12-26）**：本任务严禁 `web_search` / `web_fetch`；只运行 `weekly-report-candidates.mjs` 这一个数据脚本。复用会话里上周的候选/建议不算数，一律以本轮脚本输出的 `today` / `sunday` / `candidates` 为准；只把本周摘要写进回复，不重复贴历史上下文。最多读 1 次 status。

## 步骤

1. 本手册在插件根目录的 `docs/weekly-report-runbook.md`；按本手册做。
2. 调 `manhua_wall_status` 看本日日期/基础计数（不需要贴完整输出）。
3. 当前会话 cwd 已设为插件根目录，直接运行：
   `node scripts/weekly-report-candidates.mjs`
   它会返回 `today`、`sunday`（本周日）、`candidate_count` 和紧凑的 `candidates[]`：只含 **FOC 实际截止日 = 本周日、且还没截止** 的偏好新刊。字段含讨论度、升值、归属、已标变体和 top_variants。
4. **如果 `candidate_count = 0`**：周报正文就一句「本周无」；可补一句「本周日没有到期的预定批次」。**绝对不要拿下一周的新刊顶上**。结束。
5. 如果候选有货：从 `candidates` 里按 **讨论度 + 升值潜力 + 偏好命中** 挑最多 **3 本**（可能不足 3 本，全部列也行）。只从 `candidates` 里选，不添外面的书；不重查网站、不重评分。
   - 每本一行标题（附 publisher）+「为什么值得看」一句（用候选里的 buzz/appreciation/归属证据，别编）。给 **本周日截止日** 与 **建议变体**（`marked_variants` 优先；否则看 `top_variants` 的 `want_preorder` / `appreciation_score`）。
   - 没有评分的写「未评/讨论度未查」，不要补造数字。用「截止日」时写清周日日期；所有建议注明「仅供参考，不是投资或购买建议」。
   - 另外可加一行：有已经标了的变体 / 提醒去墙上标想预定。若没有可推荐但候选存在，也如实写。
6. 最终回复排版（中文、短）：
   ```
   **漫画推荐墙 · 每周选书**（2026-12-24）

   本周日（12-27）截止的偏好新刊：本周无。

   仅供参考，不是投资或购买建议。
   ```
   或者最多 3 本的两三行列表。不要贴 JSON、不要引用长段讨论度依据。不要调写回 action。
