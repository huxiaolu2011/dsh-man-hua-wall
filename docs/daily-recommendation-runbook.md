# 漫画推荐墙 · 每日推荐执行手册

> 插件托管的每日任务每天 08:22（Asia/Shanghai），通过 DSH ctx.schedule 的 new_once 复用会话读这份手册。
> 目标：DC、Marvel 各推荐一本**已发售的完整故事**，写回推荐墙，并给用户一条简明的每日推送。静默做完再报结果。
> 分工（Muse 混合方案）：候选加权抽选、新闻数量计数和格式压缩交给脚本；AI 只做候选有效性判断、相关性/画面判断、文案和图片目检。**省 token 的关键是：候选池先不逐本上网，抽中两本才核实。**
> **省 token 硬闸（2026-12-26）**：只核实抽中的两本，禁止为未抽中候选上网。每本定向 `web_search` ≤ 2 次、全轮 `web_search` ≤ 4 次、`web_fetch` ≤ 6 次（封面/内页直链下载不算）；到上限就写「待查/未查到」，不扩书。7 天内已核实的同一字段（封面、简介、作者、讨论度）且无新变体/新日期，沿用带日期的旧证据，不重查；同一个 URL 只 fetch 一次；`buzz_counter.py` 只跑一次，脚本有数不得再 `web_search` 重数。先跑脚本，AI 只补脚本不能判的相关性、画面和文案。已有当日草稿/推荐直接核实上墙，不重选。

## 硬规则（来自 Morty 与 Muse 的初衷）

1. **只选已发售**：`releaseDate <= 今天`；日期未知/未发售/只能预订的不要。候选必须是能马上读的完整故事，优先合订本 / OGN；不要拿连载中的单期凑数。
2. **DC 一本 + Marvel 一本**，各自单独抽；不要用偏好加权冲掉出版社平衡。
3. **不重复**：以 `list_recommendations` 的 `title_en`（大小写不敏感）和已推日期为准；已在推荐墙上的书不再选。
4. **随机 + 角色偏好权重 + 反馈学习**：从合格候选里按当天种子加权随机。`pickDailyReleased` 权重 = 1 + 2 × 命中偏好角色数 + 角色反馈分（`buildCharacterFeedback(recommendations)`：看过 +2、想看 +1、不感兴趣 −1.5，按角色封顶 ±3，最低 0.25）。反馈让「看过/想看」的角色多一点、点过「不感兴趣」的角色少一点，但出版社平衡和硬规则不变。不要为「想要的结果」反复重抽；只有候选经核实不合格才替换并记录原因。
5. **轮换感**：角色、年代、题材、画风尽量别长期单调；经典与冷门交替，不要天天同一角色/同一本。角色偏好只是加权，不是唯一标准。
6. **不编造**：封面、内页、评分、讨论度必须来自真实来源；查不到就留空并写明「待查」，不要猜日期/封面/作者/讨论度。剧透克制，只讲前提。
7. **不改用户标记**：`add_recommendation` 幂等（date + title_en），重复调用保留想看/看过；不要清空已有字段。
8. 不要新建自动化任务、不要改代码或配置；只做今天这一期。

## 每期流程

1. 用系统时间确认今天的 `YYYY-MM-DD`（Asia/Shanghai）。
2. 调 `manhua_wall_status`，再调 `manhua_wall_action`：
   - `name=list_recommendations, args={}`：拿已推清单与现有推荐；`status` 的 `read / want / skip`（不感兴趣）是反馈学习信号。
   - `name=get_preferences, args={}`：角色偏好（`dc` + `marvel`）；画师/系列偏好只作辅助，不做选书硬条件。
3. 若今天的推荐已经存在（`recommendations` 里 `date` 等于今天），**不要重复添加**；直接给这两本做一条简短推送并说明已上墙。
4. 若存在 `docs/daily-pick-draft-<今天>.md`（相对插件根目录），先读它：核实其中两本仍满足上面的硬规则、来源链接可打开、封面/内页文件有效。合格就走第 6 步；不合格才回到第 5 步重选。
5. 没有可用草稿时，先凭已有知识列一个小候选池（DC 3–5 本 + Marvel 3–5 本，只放确信已发售的完整故事）：记 `id/title/title_en/publisher/releaseDate/characters/completeStory:true`。日期不确定的换一个你确信的候选，**不要为未抽中的候选逐本上网核实**，也不要先做一整轮搜索。排除 `list_recommendations` 的 `title_en` 后，从 `dist/runtime.mjs` 导入 `buildCharacterFeedback` 和 `pickDailyReleased`：`characterFeedback = buildCharacterFeedback(recommendations)`；分别 `publisher:"DC"` 和 `publisher:"Marvel"`，`count:1`、`preferCompleteStory:true`、`favoriteCharacters` 取第 2 步、`characterFeedback` 传反馈、`seed` 和 `today` 都用今天、`exclude` 排除已推。**只对抽中的两本上网核实**；若一本不合格，按同出版社的池内顺序核实候补，最多换 2 本并记录原因；不要重搜全池，不要用 `Math.random()` 另起一套重抽。
6. 核实抽中的两本。当前会话 cwd 已设为插件根目录，直接跑 `python scripts/buzz_counter.py "英文名1" "英文名2"` 拿近 14 天 Google News 条数、数量分（最多 50）和证据清单，再由 AI 只补相关性判断、互动分（0–30）和事件分（0–20）；脚本 error 或没查到就写待查/未查到，不编造，也不要另开一轮搜索重数新闻。然后为两本各核实：真实封面、2–3 张真实内页预览（找不到就如实标明只有几张）、简介、推荐理由、适合谁/阅读门槛、从哪一册开始。每项来源写清 URL；不要编造。封面宽 ≤720px / ≤120KB，内页宽 ≤1080px / ≤250KB，优先官方/出版社/可靠书商；不拉伸。只搜这两本已经缺少的证据，不扩其他书。
7. 调 `manhua_wall_action` 的 `add_recommendation` 写回：`date` = 今天、`publisher`、`title_zh`、`title_en`、`creators`、`start_from`、`synopsis`、`reason`、`characters`、`artist`、`cover_base64`、`preview_images`。讨论度只有真正查过近 14 天且写了 `buzz_basis` 才填；没查就不填。`preview_images` 用 `{"base64":"…","content_type":"image/jpeg"}`。
8. 再调一次 `list_recommendations` 确认今天这两本 cover 有图、previews 数量对、想看/看过计数没变。失败可重试一次；仍失败就在推送里说明没写回。
9. 最终回复就是今日推送：中文、简短。格式：标题「漫画推荐墙 · 每日推荐（YYYY-MM-DD）」；DC/Marvel 各一段：书名（中英）、一句话推荐、阅读门槛/从哪开始、1–2 个来源链接。不要贴大段 JSON 或图片 base64。可以写「已上墙」。

## 图片与内容参考标准

- 封面/内页都用真实图：推荐封面宽 ≤720px / ≤120KB，内页宽 ≤1080px / ≤250KB，不要 AI 生图，不拉伸，不拿别期/别卷的封面顶替。
- 文案：中文标题未官方确认写「暂译」；`synopsis` 2–3 句，只讲前提不揭结局；`reason` 2–3 句说明为什么读；`start_from` 给「从哪一本读」。
- 来源留原始页面链接；用户摘要/二手信息不是一手来源时写明。
- 每次搜索克制：先核实两本必需信息，不做全库讨论度、升值、价格等额外任务。

## 脚本与 AI 的边界

- 不耗 AI 的脚本：`pickDailyReleased`（当天种子 + 角色偏好/反馈加权抽取）、`scripts/buzz_counter.py`（近 14 天新闻条数与证据，数量分最多 50）、`scripts/weekly-report-candidates.mjs`（周报紧凑候选）和 `scripts/reminders.mjs`（只读提醒）。
- AI 保留：抽中后的已发售/完整故事核实、讨论相关性/互动/事件判断、封面与内页真实性和目检、简介与推荐理由。AI 不重算脚本已经给出的确定性字段。
- **顺序硬闸（方案 4）**：先完成候选抽选并跑 `buzz_counter.py`，之后才允许对抽中两本做定向搜索；不得先搜索再用脚本重复同一字段。脚本成功的数量分/证据直接作为写回输入。
- **缓存复用（方案 5）**：同一 URL 一轮只 fetch 一次；已有 7 天内证据且无变化（新日期/新变体/新事件）的字段直接沿用并注明查询日期，不重新查；历史证据没有日期就写「未标注日期」，不要当今天的新证据。
