# 漫画推荐墙 · DSH 插件

一个 DeepSeek Harness（DSH）侧栏插件：把每日漫画推荐、新刊 FOC 日历、中城折扣、近期热炒、高价期刊、偏好筛选、变体标记与个人收藏放在同一面墙里。界面是 DSH 的原生 Client 组件，数据经 DSH 的同源 Web 路由读写。

当前版本：**1.23.1**。界面采用「经典报刊印刷 × 现代美漫分镜」风格：旧纸米黄、墨线硬阴影、网点页头、红/黄强调色（黑夜模式为黑底米白+黄）。首次启动是**空墙**：不自动导入任何人的推荐、偏好、收藏或演示种子。新用户会看到 3 步引导（偏好 → AI 调度与费用 → 收藏）。页头首屏只留搜索、五 tab、本周待办；刷新/外观/偏好/AI 调度/导出收进「更多」折叠（无障碍 aria-expanded）。「AI 调度与费用」面板显示三条任务状态、单条开关和全部开关，以及后台脚本任务（封面欠账 / 中城同步）的上次结果、下次运行、失败原因、运行中标记和最近 30 次历史（scheduler.json）。「更多」里新增「能力说明」弹层；已收藏购买台账有渠道统计，手动添加的系列输入有系列名 datalist；scheduler 历史消息已脱敏本机路径/邮箱。空状态（推荐墙/新刊/热炒/中城/已收藏）均有可执行按钮。手动添加收藏时，书名输入支持分档模糊联想（候选源含经典池 60 本；新刊 / 已收藏 / 推荐墙 / 偏好名 / 常见 Absolute 别名；支持中文、英文、拼音全拼/首字母、英文单单词内子序列）。全局搜索与偏好搜索共用同一套匹配口径；全局搜索支持命中高亮、↑↓/Enter/Esc 键盘选择、最近搜索（localStorage）与偏好快捷词，并提示/可展开被强命中隐藏的弱匹配。已收藏支持出版社分区、字母 A–Z / 位置 / 升值 / 讨论度 / 入手价 / 收藏日期排序并记住选择；可按状态/出版社/渠道筛选（筛选时系列自动展开），支持批量改状态/位置/渠道/出售状态、批量移出与导出、快速「已到货/在读/已读完」和复制当前顺序的清单；缓存升到 v5，渲染异常会清本地状态（保留主题）后带时间戳重开。讨论度/升值标为「AI 估」并带查于/评于日期；新刊显示来源与核查日期，中城显示发现日。手动添加只保存你填写的内容，填了 LOCG 编号的收藏卡可「LOCG 补画师/编剧」空白画师/编剧（不补封面）。

## 功能

- **推荐墙** — 推荐记录、想看 / 看过 / 不感兴趣、中文简介、推荐理由、阅读门槛、角色与画风、2–3 张内页、搜索、导出
- **偏好** — 角色、画师、系列三组偏好；搜索、筛选、别名、自定义名
- **新刊日历** — 出版社 FOC 日与店里的周日截止、两周窗口、变体封面库、讨论度与升值字段、已收藏 / 已确定购入 / 想预定三个独立概念
- **中城降价** — Deals of the Day 抓取与到期清理、大促横幅、提醒候选
- **近期热炒 / 高价期刊** — 价格证据、走势与来源
- **购买台账** — 已确定购入后的到货 / 在读 / 已读完阶段、实付与币种（USD/CNY/HKD/JPY/EUR，按币种合计不换汇）、渠道、个人评分、评级机构/分数/证书号、签名人/认证、品相、数量、存放位置、短评
- **分享与合集图** — 推荐详情、新刊详情、收藏详情可生成 canvas 分享卡；日历有已标想预定时可生成「想订合集图」（封面拼图、清单、预计总价），可下载/复制/系统分享
- **手动收藏** — 「已收藏」里「＋ 手动添加」可录漫展/店家/画师限定刊；书名/出版社/发售日必填，可选变体、画师、封面文件、入手价/币种/渠道/日期
- **条件表单** — 购买记录里的评级、签名改为勾选后才展开；取消勾选保存会清除对应整组信息
- **评分口径** — 讨论度、整本升值和单张变体升值按 v3：只看市场，不看用户偏好；旧口径的分数不展示，自动进入待评/待重查
- **自动化** — 插件自己的 Host 定时器管封面欠账、Midtown 脚本；三条 AI 调度（每日推荐 / 每日窗口 / 周四周报）由插件通过 DSH `ctx.schedule` 注册、更新和卸载清理（仍需 DSH 打开；到点新建会话才消耗 AI token）
- **界面** — 五个顶级 tab（推荐墙 / 中城降价 / 近期热炒 / 新刊 / 已收藏）、页头主题三态快捷切换；页脚可展开 AI token 预计用量（按 DSH 自动任务满周粗估，不是实测账单）
- **数据体检** — 封面、预览、来源等缺口检查

插件注册了 30 个幂等 action；工具说明可通过 `/manhua/api/actions` 或 DSH 工具列表查看。

## 安装

要求：**Node ≥ 24，并且 `node` 在 PATH 里**（内置 runbook 的脚本命令使用 `node scripts/...`）；DSH 桌面端。抓取封面 / Midtown 脚本还需要 Python 3 + Pillow（`pip install Pillow`），以及可用的本机网络或系统代理。Python 不在默认命令名时可以用 `MANHUA_PYTHON` 指定可执行文件。

```bash
git clone https://github.com/huxiaolu2011/dsh-man-hua-wall.git
cd dsh-man-hua-wall
npm ci
npm run build
```

然后在 DSH 里把本地 checkout 装成 bundle：

```text
plugin_manager install_bundle target=<clone 后的绝对路径>
```

重载插件后，左侧栏出现「漫画推荐墙」。也可以直接让 DSH 助手使用 `manhua_wall_*` 系列工具写入数据。

### 三条 AI 调度默认暂停

插件装好时会注册三条 AI 调度（每日推荐 08:22、每日窗口 09:15、周四选书周报 14:32，Asia/Shanghai），但**新装默认是 paused，不会自动消耗 token**。

要启用，请到 DSH 的自动化任务页把这三条「漫画推荐墙…」任务逐条恢复/启用。启用后插件在卸载/重载时会记住这个选择（写入数据目录的 `ai-schedules-optin.json`），下次启用插件按上次的三条是否全开恢复。任务仍是插件通过 DSH `ctx.schedule` 管理，使用 `new_once` 复用会话、到点新建/唤醒会话才消耗模型。

> 只装插件、不打开自动化任务，就不会自动跑 AI；封面欠账 / Midtown 这类脚本任务是独立的 Host 定时（不调用模型）。

### 数据放在哪

默认数据目录是 `$DSH_HOME/man-hua-wall/`（未设 `DSH_HOME` 时为 `~/.dsh/man-hua-wall/`）；可以用 `MANHUA_WALL_DATA_DIR` 覆盖。

- `app.db` — SQLite，首次启动自动建表
- `covers/` — 通过 action 写入的封面 blob
- `prompts/pending/` — 待 AI 核实的任务（不会自动发给外部）
- `cover-jobs/`、`midtown-sync/` — 抓取审计日志
- `scheduler.json`、`cover-debt-ledger.json` — Host 定时状态
- `ai-schedules-optin.json` — 三条 AI 调度是否已由用户开启（默认不存在 = 暂停）

**这个目录永远不会被仓库提交。** 迁移时复制整个数据目录即可；建议在改动前自行备份。

### 第一次启动

空墙是正常状态。先到「我的偏好」里添加自己的角色 / 画师 / 系列，或在 DSH 对话里用 `manhua_wall_action` 写入推荐和新刊；页面会从同一个本地数据库读取。没有内置示例账号、追踪脚本或远程初始化数据。

## 更新

```bash
git pull --ff-only
npm ci
npm run build
```

然后在 DSH 里重新启用插件（或重载）。数据库迁移在启动时自动执行，已有数据保留。不要在升级时删除数据目录。

版本记录见 [CHANGELOG.md](CHANGELOG.md)。

## 开发与测试

```bash
npm ci
npm test        # runs build first, then all 5 test files
npm run build   # CSS -> Host bundle -> Client bundle
```

测试不依赖任何种子数据：`backend.test.mjs` 用系统临时目录从空数据库启动；其余测试覆盖 Midtown HTML 解析、日历日期规则、已收藏系列归组、每日推荐权重与反馈。CI 还会在全新的 Ubuntu 上跑 `npm ci` + `npm test`。

数据位置或环境请用隐藏文件/环境变量，不要把 `app.db`、`scheduler.json`、抓取日志、cookies 或 token 提交进仓库；不要提交含个人偏好的截图或运行报告。问题反馈请附最小复现，不要附真实数据库。

安全披露见 [SECURITY.md](SECURITY.md)；参与开发见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 目录

- `index.js` — DSH Host 入口：同源 `/manhua` 路由、工具注册
- `client/src/` — DSH Client 界面源码（无捆绑图片）
- `server/src/` — actions、Drizzle schema、SQLite runtime、抓取任务
- `server/drizzle/` — 数据库迁移
- `server/scripts/` — LOCG / Midtown Python 抓取器
- `scripts/` — CSS / Host / Client 构建与测试入口
- `tests/` — 回归测试与 Midtown 离线夹具

## License

[MIT](LICENSE)
