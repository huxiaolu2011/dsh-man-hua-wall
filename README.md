# 漫画推荐墙 · DSH 插件

一个 DeepSeek Harness（DSH）侧栏插件：每日漫画推荐、新刊 FOC 日历、中城折扣、近期热炒、高价期刊、偏好与已收藏，放在同一面墙。数据经同源 `/manhua` API 读写，存在本机 SQLite。

**当前版本：1.24.0** · [更新日志](CHANGELOG.md) · [MIT License](LICENSE)

## 功能

- **推荐墙**：想看 / 看过 / 不感兴趣、详情与内页、分享卡。
- **新刊与收藏**：FOC / 发售日、变体封面；讨论度与升值（标「AI 估」）、来源与查于日期；购买台账、到货阅读、收藏筛选 / 排序 / 批量操作、复制收藏清单。
- **搜索与联想**：五页全局搜索、关键词高亮、↑↓/Enter/Esc、搜索历史；手动添加书名联想（含经典池 60 本）、LOCG 补画师/编剧。
- **偏好与自动化**：角色 / 画师 / 系列偏好；LOCG 封面 / 元数据、中城同步脚本；三条 AI 调度（每日推荐 08:22、每日窗口 09:15、周四周报 14:32，Asia/Shanghai）。
- **界面**：经典报刊印刷 × 美漫分镜主题；自动 / 白天 / 黑夜三态。

## 安装

需要 **Node ≥ 24**、DSH 桌面端。封面 / LOCG 脚本还需要 **Python 3 + Pillow**（`pip install Pillow`），以及可用的本机网络或系统代理；`MANHUA_PYTHON` 可指定 Python 路径。

```bash
git clone https://github.com/huxiaolu2011/dsh-man-hua-wall.git
cd dsh-man-hua-wall
npm ci
npm run build
```

在 DSH 中安装本地 checkout 并重载：

```text
plugin_manager install_bundle target=<clone 后的绝对路径>
```

重载后侧栏出现「漫画推荐墙」。首次启动是**空墙**，不会自动导入任何人的推荐、偏好、收藏或演示数据。

### AI 调度与费用

三条 AI 调度新装默认 **暂停**，不会自动消耗 token。可在页头「更多 → AI 调度与费用」逐条/全部开启；到点新建或唤醒 DSH 会话才计费。满周粗估 **42–91 万 token**（量级估算，不是账单）。封面 / 中城脚本是独立 Host 定时，不调用模型；DSH 不打开时不跑。

## 数据与备份

默认数据目录：`$DSH_HOME/man-hua-wall/`（未设置 `DSH_HOME` 时为 `~/.dsh/man-hua-wall/`）；可用 `MANHUA_WALL_DATA_DIR` 覆盖。主要有 `app.db`（SQLite）、`covers/`、`prompts/`、抓取日志与 `scheduler.json`、`ai-schedules-optin.json`。

这个目录不会被仓库提交。迁移或升级前建议备份整个目录，不要删除已有数据；数据库迁移在启动时自动执行。不要把 `app.db`、cookies、token、带个人偏好的截图或日志提交到公开仓库。

## 更新

```bash
git pull --ff-only
npm ci
npm run build
```

然后重载 / 重新启用插件即可，已有数据保留。

## 开发与测试

```bash
npm ci
npm test        # 构建并跑全部测试
npm run build   # CSS → Host bundle → Client bundle
```

更详细的变更见 [CHANGELOG.md](CHANGELOG.md)，安全披露见 [SECURITY.md](SECURITY.md)。

## 目录

- `index.js` — Host 入口：`/manhua` 路由与 DSH 工具注册
- `client/src/` — Client 界面源码
- `server/src/` — actions、Drizzle schema、SQLite runtime、抓取任务
- `server/scripts/` — LOCG / Midtown Python 抓取器
- `scripts/`、`tests/` — 构建与回归测试

## 已知限制

- 出版社偏好扫描尚未实现（偏好为角色 / 画师 / 系列三组）。
- 其余限制见页面「更多 → 能力说明」。

本项目使用 MIT License。
