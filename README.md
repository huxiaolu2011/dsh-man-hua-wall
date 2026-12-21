# 漫画推荐墙 · DSH 插件

一个 DeepSeek Harness（DSH）侧栏插件：把每日漫画推荐、新刊 FOC 日历、中城折扣、近期热炒、高价期刊、偏好筛选、变体标记与个人收藏放在同一面墙里。界面是 DSH 的原生 Client 组件，数据经 DSH 的同源 Web 路由读写。

当前版本：**1.6.0**。首次启动是**空墙**：不自动导入任何人的推荐、偏好、收藏或演示种子。

## 功能

- **推荐墙** — 推荐记录、想看 / 看过 / 不感兴趣、中文简介、推荐理由、阅读门槛、角色与画风、2–3 张内页、搜索、导出
- **偏好** — 角色、画师、系列三组偏好；搜索、筛选、别名、自定义名
- **新刊日历** — 出版社 FOC 日与店里的周日截止、两周窗口、变体封面库、讨论度与升值字段、已收藏 / 已确定购入 / 想预定三个独立概念
- **中城降价** — Deals of the Day 抓取与到期清理、大促横幅、提醒候选
- **近期热炒 / 高价期刊** — 价格证据、走势与来源
- **购买台账** — 已确定购入后的到货 / 在读 / 已读完阶段、实付、渠道、评分、短评
- **自动化** — Host 定时（封面欠账、Midtown）与 DSH 原生调度配合
- **数据体检** — 封面、预览、来源等缺口检查

插件注册了 30 个幂等 action；工具说明可通过 `/manhua/api/actions` 或 DSH 工具列表查看。

## 安装

要求：**Node ≥ 24**；DSH 桌面端。抓取封面 / Midtown 脚本还需要 Python 3 + Pillow，以及可用的本机网络或系统代理。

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

### 数据放在哪

默认数据目录是 `$DSH_HOME/man-hua-wall/`（未设 `DSH_HOME` 时为 `~/.dsh/man-hua-wall/`）；可以用 `MANHUA_WALL_DATA_DIR` 覆盖。

- `app.db` — SQLite，首次启动自动建表
- `covers/` — 通过 action 写入的封面 blob
- `prompts/pending/` — 待 AI 核实的任务（不会自动发给外部）
- `cover-jobs/`、`midtown-sync/` — 抓取审计日志
- `scheduler.json`、`cover-debt-ledger.json` — Host 定时状态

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
