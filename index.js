/**
 * 漫画推荐墙 — DSH Host half.
 *
 * - Mounts a tiny JSON API + owned cover files under /manhua on DSH's own
 *   web server (same origin, same auth as the GUI; no second port).
 * - Runs the original 原版/portable actions.ts through Drizzle's sqlite-proxy
 *   driver over Node's built-in node:sqlite, so no native module is needed.
 * - Stores user data under $DSH_HOME/man-hua-wall (app.db + covers + prompts).
 * - Registers chat tools so the DSH assistant can inspect the wall, queue a
 *   refresh, or write verified research back through the same actions.
 *
 * The page itself is rendered by ./client.js in DSH's `main` slot.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createRuntime,
  planCoverFetch,
  fetchLocgCovers,
  syncMidtown,
  enrichLocgMetadata,
  startManhuaScheduler,
  loadSchedulerState,
} from "./dist/runtime.mjs";

export const name = "dsh-man-hua-wall";
export const inject = ["webServer"];

const PACKAGE_ROOT = path.dirname(fileURLToPath(import.meta.url));
const ROUTE_PREFIX = "/manhua";
const MAX_BODY_BYTES = 32 * 1024 * 1024;

function resolveDataDir() {
  if (process.env.MANHUA_WALL_DATA_DIR) return path.resolve(process.env.MANHUA_WALL_DATA_DIR);
  const home = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
  return path.join(home, "man-hua-wall");
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function sendText(res, status, text, type = "text/plain; charset=utf-8") {
  const body = Buffer.from(text, "utf8");
  res.writeHead(status, {
    "content-type": type,
    "cache-control": "no-store",
    "content-length": body.length,
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw Object.assign(new Error("请求太大（封面 base64 上限 32MB）"), { status: 413 });
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error("请求体不是合法 JSON"), { status: 400 });
  }
}

function asTool(def) {
  return {
    name: def.name,
    description: def.description,
    parameters: {
      type: "object",
      properties: def.parameters ?? {},
      additionalProperties: false,
    },
    output: {
      schema: { type: "object" },
      render(_args, value) {
        return [{ type: "text", text: JSON.stringify(value, null, 2) }];
      },
    },
    execute: def.execute,
  };
}

function pendingFiles(dataDir) {
  const dir = path.join(dataDir, "prompts", "pending");
  try {
    const now = Date.now();
    return fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort().map((f) => {
      const full = path.join(dir, f);
      const stat = fs.statSync(full);
      return {
        name: f,
        path: full,
        size: stat.size,
        mtime: stat.mtime.toISOString(),
        age_minutes: Math.max(0, Math.floor((now - stat.mtimeMs) / 60000)),
        age_hours: Math.max(0, Math.round((now - stat.mtimeMs) / 360000) / 10),
      };
    });
  } catch {
    return [];
  }
}

/**
 * After a successful finish_* action, remove its queued prompt file(s).
 * Pending files carry "期望回写 action：finish_…"; a finished batch must not
 * keep showing up in manhua_wall_status as an outstanding task. Other pending
 * task types are untouched.
 */
function cleanupFinishedTaskFiles(dataDir, actionName) {
  if (!/^finish_/.test(actionName)) return [];
  const dir = path.join(dataDir, "prompts", "pending");
  const removed = [];
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".md"));
  } catch {
    return removed;
  }
  for (const f of files) {
    try {
      const full = path.join(dir, f);
      const head = fs.readFileSync(full, "utf8").slice(0, 2000);
      const m = head.match(/期望回写 action：\s*([a-z_]+)/);
      if (m && m[1] === actionName) {
        fs.rmSync(full, { force: true });
        removed.push(f);
      }
    } catch {
      /* best-effort cleanup */
    }
  }
  return removed;
}

// 插件托管的三条 AI 调度。底层仍用 DSH 的 Host ctx.schedule（到点 new 一个
// DSH 会话），但注册、更新、卸载清理由插件负责，不再要求手工建 DSH 任务。
// 标题沿用原三条 DSH 原生任务的标题，方便接管旧任务且不产生重复。
const MANAGED_AI_SCHEDULES = [
  {
    title: "漫画推荐墙每日推荐（DC、Marvel 各一本）",
    timing: {
      kind: "rrule",
      rrule:
        "DTSTART;TZID=Asia/Shanghai:20261222T082200\nRRULE:FREQ=DAILY",
    },
    prompt:
      "【漫画推荐墙 · 每日推荐】请执行今天这一期。当前工作目录已设为插件根目录；先读 docs/daily-recommendation-runbook.md 并照做。若 docs/daily-pick-draft-<今天>.md 存在，先核实它。规则：只选已发售的完整故事、不重复已推、DC/Marvel 各一本、按当天种子与角色偏好加权随机（角色偏好不是硬条件），真实封面/内页与来源。只写回今天这两本并给用户一条简短中文推送，不要接新任务、不改代码或配置。",
  },
  {
    title: "漫画推荐墙每日窗口（讨论度 / 升值）",
    timing: {
      kind: "rrule",
      rrule:
        "DTSTART;TZID=Asia/Shanghai:20261222T091500\nRRULE:FREQ=DAILY",
    },
    prompt:
      "【漫画推荐墙 · 每日窗口 / 讨论度 / 升值】请执行今天的窗口刷新。当前工作目录已设为插件根目录；先读 docs/daily-calendar-research-runbook.md 并照做。调 manhua_wall_action 的 refresh_calendar（args.source=\"daily\"），按它派出的 pending_tasks 清单逐个做完（窗口书核对/讨论度、升值快速通道、到期小项），按各 prompt 收尾并给一两行简短结果。不要全库重查，不写推荐墙，不改代码或配置。",
  },
  {
    title: "漫画推荐墙每周选书周报",
    timing: {
      kind: "rrule",
      rrule:
        "DTSTART;TZID=Asia/Shanghai:20261224T143200\nRRULE:FREQ=WEEKLY;BYDAY=TH",
    },
    prompt:
      "【漫画推荐墙 · 每周选书周报】当前工作目录已设为插件根目录；请先读 docs/weekly-report-runbook.md 并照做：运行 node scripts/weekly-report-candidates.mjs，只从本周日实际截止且还没截止的候选中按讨论度 + 升值潜力 + 偏好最多选 3 本（给理由、截止日、建议变体、仅供参考）。如果本周日无截止批就回答「本周无」，绝不拿下一周顶。不要额外联网、不要写库；回复用简短中文周报。",
  },
];

function managedAiScheduleTarget(packageRoot) {
  return {
    // new_once：首次触发新建一个 DSH 会话，以后复用同一个会话。
    // 少重建上下文/系统提示；上下文过长时由 DSH 自己的压缩处理。
    kind: "new_once",
    create: { cwd: packageRoot, agentPreset: "standard" },
  };
}

const AI_SCHEDULE_OPT_IN_FILE = "ai-schedules-optin.json";

function readAiScheduleOptIn(dataDir) {
  try {
    const raw = JSON.parse(
      fs.readFileSync(path.join(dataDir, AI_SCHEDULE_OPT_IN_FILE), "utf8"),
    );
    return raw?.enabled === true;
  } catch {
    return false;
  }
}

function writeAiScheduleOptIn(dataDir, enabled) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, AI_SCHEDULE_OPT_IN_FILE),
      JSON.stringify({ enabled, updatedAt: new Date().toISOString() }, null, 2),
    );
  } catch (error) {
    console.error("[man-hua schedule] 保存 opt-in 状态失败:", error);
  }
}

/** 插件加载时：接管旧同名任务并更新，没有则创建；新装默认暂停，不自动花 token。 */
async function ensureManagedAiSchedules(schedule, log, packageRoot, optIn) {
  const all = await schedule.list({ limit: 500 });
  const items = all?.items ?? [];
  for (const def of MANAGED_AI_SCHEDULES) {
    const matches = items.filter((task) => task.title === def.title);
    if (matches.length > 0) {
      const [primary, ...extras] = matches;
      await schedule.edit({
        id: primary.id,
        action: "update",
        patch: {
          title: def.title,
          prompt: def.prompt,
          timing: def.timing,
          target: managedAiScheduleTarget(packageRoot),
          // 已有 active/paused 状态默认保留（尊重用户在 DSH 任务页的操作）。
          ...(optIn ? { active: true } : {}),
        },
      });
      for (const extra of extras) {
        await schedule.edit({ id: extra.id, action: "delete" });
      }
      log(`插件接管 AI 调度：${def.title} (${primary.id})`);
    } else {
      const created = await schedule.create({
        title: def.title,
        prompt: def.prompt,
        timing: def.timing,
        target: managedAiScheduleTarget(packageRoot),
      });
      let createdId = created?.id ?? created?.task?.id;
      if (!createdId) {
        const after = await schedule.list({ limit: 500 });
        createdId = (after?.items ?? []).find(
          (task) => task.title === def.title,
        )?.id;
      }
      if (createdId && !optIn) {
        await schedule.edit({
          id: createdId,
          action: "update",
          patch: { active: false },
        });
      }
      log(`插件创建 AI 调度：${def.title} (${createdId ?? "id unknown"}${optIn ? "" : "，默认暂停"}）`);
    }
  }
}

/** 插件卸载/停用时：删掉插件托管的 AI 调度，避免离开插件还在跑。 */
async function removeManagedAiSchedules(schedule, log, dataDir) {
  const all = await schedule.list({ limit: 500 });
  const titles = new Set(MANAGED_AI_SCHEDULES.map((def) => def.title));
  const managed = (all?.items ?? []).filter((task) => titles.has(task.title));
  if (managed.length > 0) {
    // 停用时记住用户是否把这三种任务都开着，重启用时恢复这个选择。
    writeAiScheduleOptIn(
      dataDir,
      managed.every((task) => task.status === "active"),
    );
  }
  for (const task of managed) {
    await schedule.edit({ id: task.id, action: "delete" });
    log(`插件停用：移除 AI 调度 ${task.title} (${task.id})`);
  }
}

export function apply(ctx) {
  const dataDir = resolveDataDir();
  const runtimePromise = createRuntime({ packageRoot: PACKAGE_ROOT, dataDir });
  let scheduler = null;
  let scheduleService = null;
  const locgEnrichInFlight = new Set();
  // Surface startup failures in the DSH log immediately.
  runtimePromise.then(
    (rt) => {
      console.log(`[man-hua] 已就绪，数据目录 ${rt.paths.dataDir}，共 ${Object.keys(rt.actions).length} 个 actions`);
      try {
        scheduler = startManhuaScheduler(rt, PACKAGE_ROOT, (...a) => console.log("[man-hua scheduler]", ...a));
        console.log("[man-hua] 后台定时已启动：08:55 封面欠账（上海时间）、美东 00:05 Midtown 同步（随夏令时，仅 DSH 打开时运行）");
      } catch (error) {
        console.error("[man-hua] 启动后台定时失败（非致命）:", error);
      }
    },
    (error) => console.error("[man-hua] 启动失败:", error),
  );

  const getRuntime = () => runtimePromise;

  ctx.effect(() => () => {
    try {
      scheduler?.stop();
    } catch {
      /* already stopped */
    }
    void runtimePromise.then((rt) => rt.close()).catch(() => {});
  });

  // 三条 AI 调度跟随插件生命周期：用 DSH 的 Host ctx.schedule 注册/激活，
  // 卸载时删除。调度动作本身不调用模型；只会在到点新建会话时消耗 token。
  ctx.inject(["schedule"], (inner) => {
    scheduleService = inner.schedule;
    const synced = ensureManagedAiSchedules(
      inner.schedule,
      (...a) => console.log("[man-hua schedule]", ...a),
      PACKAGE_ROOT,
      readAiScheduleOptIn(dataDir),
    ).catch(
      (error) => console.error("[man-hua schedule] 注册/更新 AI 调度失败:", error),
    );
    inner.effect(() => async () => {
      await synced;
      await removeManagedAiSchedules(
        inner.schedule,
        (...a) => console.log("[man-hua schedule]", ...a),
        dataDir,
      ).catch(
        (error) => console.error("[man-hua schedule] 清理 AI 调度失败:", error),
      );
      if (scheduleService === inner.schedule) scheduleService = null;
    });
  });

  ctx.inject(["webServer"], (inner) => {
    inner.effect(() => inner.webServer.register({
      kind: "prefix",
      path: ROUTE_PREFIX,
      handler: async (req, res) => {
        try {
          const url = new URL(req.url || "/", "http://localhost");
          let pathname;
          try {
            pathname = decodeURIComponent(url.pathname);
          } catch {
            return sendText(res, 400, "bad path");
          }
          if (pathname.startsWith(ROUTE_PREFIX)) pathname = pathname.slice(ROUTE_PREFIX.length) || "/";

          const method = (req.method || "GET").toUpperCase();

          if (method === "GET" && pathname === "/api/health") {
            const rt = await getRuntime();
            return sendJson(res, 200, {
              ok: true,
              name,
              version: "1.20.0",
              actions: Object.keys(rt.actions).length,
              dataDir: rt.paths.dataDir,
              dbFile: rt.paths.dbFile,
              pending: pendingFiles(rt.paths.dataDir).length,
            });
          }

          if (method === "GET" && pathname === "/api/actions") {
            const rt = await getRuntime();
            return sendJson(res, 200, rt.listActions());
          }

          const listManagedSchedules = async () => {
            const all = await scheduleService.list({ limit: 500 });
            const titles = new Set(MANAGED_AI_SCHEDULES.map((def) => def.title));
            const tasks = (all?.items ?? [])
              .filter((task) => titles.has(task.title))
              .map((task) => ({
                id: task.id,
                title: task.title,
                status: task.status,
                scheduledAt: task.scheduledAt ?? null,
                updatedAt: task.updatedAt ?? null,
              }));
            return {
              optIn: readAiScheduleOptIn(dataDir),
              allActive: tasks.length > 0 && tasks.every((task) => task.status === "active"),
              tasks,
            };
          };

          if (method === "GET" && pathname === "/api/ai-schedules") {
            if (!scheduleService) {
              return sendJson(res, 503, { error: "调度服务还没就绪，请稍后再试。", tasks: [] });
            }
            return sendJson(res, 200, await listManagedSchedules());
          }

          if (method === "POST" && pathname === "/api/ai-schedules/toggle") {
            if (!scheduleService) {
              return sendJson(res, 503, { error: "调度服务还没就绪，请稍后再试。" });
            }
            const body = await readJsonBody(req);
            const active = body?.active;
            if (typeof active !== "boolean") {
              return sendJson(res, 400, { error: "active 必须是 true 或 false" });
            }
            const all = await scheduleService.list({ limit: 500 });
            const titles = new Set(MANAGED_AI_SCHEDULES.map((def) => def.title));
            const managed = (all?.items ?? []).filter((task) => titles.has(task.title));
            const targets =
              body?.all === true
                ? managed
                : managed.filter((task) => task.id === body?.id);
            if (body?.all !== true && targets.length === 0) {
              return sendJson(res, 404, { error: "没有找到这条漫画墙 AI 调度" });
            }
            for (const task of targets) {
              if ((task.status === "active") === active) continue;
              await scheduleService.edit({
                id: task.id,
                action: "update",
                patch: { active },
              });
            }
            const after = await scheduleService.list({ limit: 500 });
            const afterManaged = (after?.items ?? []).filter((task) => titles.has(task.title));
            writeAiScheduleOptIn(
              dataDir,
              afterManaged.length > 0 &&
                afterManaged.every((task) => task.status === "active"),
            );
            return sendJson(res, 200, await listManagedSchedules());
          }

          if (method === "POST" && pathname === "/api/locg-enrich") {
            const rt = await getRuntime();
            const body = await readJsonBody(req);
            const title = String(body?.title ?? "").trim();
            if (!title) return sendJson(res, 400, { error: "缺少书名" });
            if (locgEnrichInFlight.has(title)) {
              return sendJson(res, 409, { error: "这本的 LOCG 补全正在进行中，请稍等。" });
            }
            locgEnrichInFlight.add(title);
            try {
              const result = await enrichLocgMetadata(
                rt,
                PACKAGE_ROOT,
                { titles: [title], limit: 1 },
                (...a) => console.log("[man-hua metadata]", ...a),
              );
              return sendJson(res, 200, result);
            } finally {
              locgEnrichInFlight.delete(title);
            }
          }

          if (method === "GET" && pathname === "/api/task-history") {
            if (!scheduler) {
              return sendJson(res, 503, {
                error: "后台定时器还没就绪，请稍后再试。",
              });
            }
            const status = scheduler.status();
            return sendJson(res, 200, {
              running: status.running,
              jobs: Object.values(status.jobs ?? {}).map((job) => ({
                id: job.id,
                label: job.label,
                enabled: job.enabled,
                lastStatus: job.lastStatus,
                lastRunAt: job.lastRunAt,
                nextRunAt: job.nextRunAt,
                lastMessage: job.lastMessage,
              })),
              history: (status.history ?? []).slice(-30).reverse(),
              note: status.note,
            });
          }

          const actionMatch = /^\/api\/actions\/([^/]+)$/.exec(pathname);
          if (method === "POST" && actionMatch) {
            const rt = await getRuntime();
            const body = await readJsonBody(req);
            try {
              const result = await rt.runAction(actionMatch[1], body);
              return sendJson(res, 200, result);
            } catch (error) {
              const status = Number(error?.status) || (error?.name === "ZodError" || Array.isArray(error?.issues) ? 400 : 400);
              return sendJson(res, status, { error: String(error?.message || error) });
            }
          }

          if (method === "POST" && pathname === "/api/import") {
            const rt = await getRuntime();
            const body = await readJsonBody(req);
            const list = Array.isArray(body) ? body : [body];
            const out = [];
            for (const item of list) {
              try {
                out.push({ action: item?.action, ok: true, result: await rt.runAction(item?.action, item?.args ?? {}) });
              } catch (error) {
                out.push({ action: item?.action, ok: false, error: String(error?.message || error) });
              }
            }
            return sendJson(res, 200, out);
          }

          if ((method === "GET" || method === "HEAD") && pathname.startsWith("/covers/")) {
            const rt = await getRuntime();
            const key = pathname.slice("/covers/".length);
            const hit = rt.readBlob(key);
            if (!hit) return sendText(res, 404, "cover not found");
            const stat = fs.statSync(hit.file);
            const headers = {
              "content-type": hit.contentType,
              "content-length": stat.size,
              "cache-control": "private, max-age=3600",
              "x-content-type-options": "nosniff",
            };
            res.writeHead(200, headers);
            if (method === "HEAD") return res.end();
            const stream = fs.createReadStream(hit.file);
            stream.on("error", () => res.destroy());
            stream.pipe(res);
            return;
          }

          return sendJson(res, 404, { error: "not found", path: pathname });
        } catch (error) {
          if (res.headersSent) {
            try { res.destroy(); } catch { /* ignore */ }
            return;
          }
          const status = Number(error?.status) || 500;
          console.error("[man-hua] API error:", error);
          return sendJson(res, status, { error: String(error?.message || error) });
        }
      },
    }));
  });

  // ---- Chat tools: let the DSH assistant inspect / update the wall ----
  ctx.inject(["tools"], (inner) => {
    const tools = [
      asTool({
        name: "manhua_wall_status",
        description:
          "漫画推荐墙（DSH 本地插件）的只读体检：推荐/降价/热炒/新刊/高价期刊条数、当前偏好、待处理补书 prompt 文件（带 age_hours）、health 摘要（最老待办 / 每项最近运行 / 下次时间）、封面欠账、后台定时状态（08:55 封面欠账 / 美东零点后 Midtown 同步）以及数据目录。用户问“漫画墙有什么/有没有待办/定时怎么样”时用。",
        parameters: {},
        async execute() {
          const rt = await getRuntime();
          const [wall, deals, hot, releases, keys, prefs] = await Promise.all([
            rt.runAction("list_recommendations", {}),
            rt.runAction("list_midtown_deals", {}),
            rt.runAction("list_hot_comics", {}),
            rt.runAction("list_releases", {}),
            rt.runAction("list_series_key_issues", {}),
            rt.runAction("get_preferences", {}),
          ]);
          let coverDebt = null;
          try {
            const plan = await planCoverFetch(rt, { limit: 1 });
            const releaseRows = releases.items ?? [];
            let missingVariants = 0;
            let missingBooks = 0;
            let mainMissingBooks = 0;
            for (const row of releaseRows) {
              // Cover debt / status stats use the same 60-day forward window as
              // planCoverFetch; past and far-future entries would inflate the
              // number and are not part of this channel's debt.
              const releaseDate = String(row.release_date ?? "");
              if (!releaseDate || releaseDate < plan.today) continue;
              const daysUntil = Math.round(
                (Date.parse(releaseDate + "T00:00:00Z") -
                  Date.parse(plan.today + "T00:00:00Z")) /
                  86400000,
              );
              if (daysUntil > 60) continue;
              const variants = Array.isArray(row.variants) ? row.variants : [];
              let missing = 0;
              for (const variant of variants) {
                if (!variant.cover_url && !variant.cover_asset) missing += 1;
              }
              if (missing > 0) {
                missingBooks += 1;
                missingVariants += missing;
              }
              const main =
                variants.find((variant) =>
                  /^Cover\s+A\b/i.test(String(variant.name ?? "")),
                ) ?? variants[0];
              if (main && !main.cover_url && !main.cover_asset) {
                mainMissingBooks += 1;
              }
            }
            coverDebt = {
              due_books: plan.due_count,
              missing_books: missingBooks,
              main_missing_books: mainMissingBooks,
              missing_variants: missingVariants,
              window_days: 60,
              next_titles: plan.books.map((b) => b.title),
              hint: "自动模式先补主封面（Cover A），due 只是已到重试期的批次；传 titles 可立即补指定书。已盖章但仍缺图的变体 7 天后再试（临期 2 天）。",
            };
          } catch {
            coverDebt = null;
          }
          let schedulerInfo = null;
          try {
            const s = scheduler?.status() ?? loadSchedulerState(rt.paths.dataDir);
            if (s) {
              schedulerInfo = {
                timezone: s.timezone ?? "Asia/Shanghai",
                now: new Date().toISOString(),
                running: s.running ?? [],
                note: s.note ?? "仅 DSH 桌面端运行时触发；当天错过会在下次启动补跑一次；AI 调研任务尚未挂定时。",
                jobs: Object.fromEntries(
                  Object.entries(s.jobs ?? {}).map(([id, j]) => [
                    id,
                    {
                      label: j.label,
                      time: j.time,
                      timezone: j.timezone ?? s.timezone ?? "Asia/Shanghai",
                      ...(j.extraTimes ? { extraTimes: j.extraTimes } : {}),
                      enabled: j.enabled,
                      lastRunDate: j.lastRunDate,
                      lastRunAt: j.lastRunAt,
                      lastStatus: j.lastStatus,
                      lastMessage: j.lastMessage ? String(j.lastMessage).slice(0, 500) : null,
                      nextRunAt: j.nextRunAt,
                    },
                  ]),
                ),
                future_jobs: s.future_jobs ?? [],
              };
            }
          } catch {
            schedulerInfo = null;
          }
          const pendingTasks = pendingFiles(rt.paths.dataDir);
          const oldestPending = pendingTasks.reduce((oldest, task) =>
            !oldest || Date.parse(task.mtime) < Date.parse(oldest.mtime) ? task : oldest,
            null,
          );
          const nowMs = Date.now();
          const health = {
            pending_count: pendingTasks.length,
            oldest_pending_hours: oldestPending
              ? Math.max(0, Math.round((nowMs - Date.parse(oldestPending.mtime)) / 360000) / 10)
              : null,
            oldest_pending_name: oldestPending?.name ?? null,
            jobs: Object.entries(schedulerInfo?.jobs ?? {}).map(([id, j]) => ({
              id,
              label: j.label,
              enabled: j.enabled,
              last_status: j.lastStatus ?? null,
              last_run_at: j.lastRunAt ?? null,
              next_run_at: j.nextRunAt ?? null,
            })),
          };
          return {
            dataDir: rt.paths.dataDir,
            dbFile: rt.paths.dbFile,
            counts: {
              recommendations: wall.stats.total,
              want: wall.stats.want,
              read: wall.stats.read,
              deals: deals.stats.active,
              hot: hot.stats.total,
              releases: releases.items.length,
              releases_visible_window: releases.stats?.visible ?? null,
              key_issues: keys.items?.length ?? null,
            },
            preferences: { dc: prefs.dc, marvel: prefs.marvel, artists: prefs.artists, series: prefs.series },
            pending_tasks: pendingTasks,
            health,
            appreciation: releases.appreciation_status,
            cover_debt: coverDebt,
            scheduler: schedulerInfo,
          };
        },
      }),
      asTool({
        name: "manhua_wall_action",
        description:
          "调用漫画推荐墙的任一数据 action（共 30 个，幂等写入；空值不清旧字段）。用于把查证到的新推荐、日历条目、降价、热炒、高价期刊、星标（想预定 / 已确定购入）、购买台账与到货阅读进度（set_purchase_record）等写回；调用前先看 manhua_wall_status 或读 /manhua/api/actions 的说明。name 是 action 名，args 是它的 JSON 入参。",
        parameters: {
          name: { type: "string", description: "action 名，例如 add_recommendation / add_release / set_status / finish_calendar_refresh" },
          args: { type: "object", description: "action 入参；无参数传 {}" },
        },
        async execute(args = {}) {
          const rt = await getRuntime();
          const actionName = String(args.name || "");
          if (!rt.actions[actionName]) {
            throw new Error(`未知 action: ${actionName}。可用：${Object.keys(rt.actions).join(", ")}`);
          }
          const result = await rt.runAction(actionName, args.args ?? {});
          if (/^finish_/.test(actionName)) {
            const removed = cleanupFinishedTaskFiles(rt.paths.dataDir, actionName);
            if (removed.length > 0) {
              console.log(`[man-hua] ${actionName} 已收尾，清理待办文件 ${removed.length} 个`);
            }
          }
          return result;
        },
      }),
      asTool({
        name: "manhua_wall_refresh",
        description:
          "手动触发漫画推荐墙的增量刷新（refresh_calendar action；页面顶栏已改成只读本地「刷新数据」，AI 调研由每日 09:15 的 DSH 任务自动跑）。它只生成待办，不会立刻更新数据：会列出新增的补书 prompt 文件；随后需要读取这些文件、按联网查证结果调用 manhua_wall_action 写回，最后调用 finish_calendar_refresh。不会编造任何数据。",
        parameters: {},
        async execute() {
          const rt = await getRuntime();
          const before = new Set(pendingFiles(rt.paths.dataDir).map((f) => f.name));
          const result = await rt.runAction("refresh_calendar", {});
          const after = pendingFiles(rt.paths.dataDir);
          const fresh = after.filter((f) => !before.has(f.name));
          return {
            result,
            new_pending: fresh,
            all_pending: after,
            hint: fresh.length
              ? "读取 new_pending 里的文件，联网查证后用 manhua_wall_action 分批写回；全部完成后调用 finish_calendar_refresh。"
              : "本次没有新任务；可稍后再看 appreciation_status 或直接刷新页面。",
          };
        },
      }),
      asTool({
        name: "manhua_wall_read_task",
        description: "读取一个待处理的漫画墙补书 prompt 文件内容（file 来自 manhua_wall_status 的 pending_tasks.name）。",
        parameters: {
          file: { type: "string", description: "pending_tasks 里的文件名（只要文件名，不要路径）" },
        },
        async execute(args = {}) {
          const rt = await getRuntime();
          const base = path.basename(String(args.file || ""));
          if (!/^[a-zA-Z0-9_.-]+\.md$/.test(base)) throw new Error("file 需要是 pending_tasks 里的 .md 文件名");
          const full = path.join(rt.paths.pendingDir, base);
          if (!fs.existsSync(full)) throw new Error(`任务文件不存在: ${base}`);
          const text = fs.readFileSync(full, "utf8");
          return { file: base, path: full, chars: text.length, content: text.slice(0, 60000) };
        },
      }),
      asTool({
        name: "manhua_wall_cover_plan",
        description:
          "只读查看漫画墙的封面欠账计划（默认 60 天内发售、按已标优先 + 缺主封面优先 + 最近发售排序，每批 ≤12 本，7 天重试 / 临期 2 天）。**自动模式先补每本的主封面（只抓 Cover A），下一轮再补 B/C… 变体**；显式 titles 仍返回全部缺口。不联网、不写库。main_only=true 可强制只规划主封面；replace_existing=true 连已有图也重抓。",
        parameters: {
          titles: {
            type: "array",
            items: { type: "string" },
            description: "可选：只规划这些书名，例如 [\"示例书名 #1\"]；不传则按欠账规则自动选。",
          },
          limit: { type: "number", description: "最多规划几本；默认 8，最大 12。" },
          replace_existing: {
            type: "boolean",
            description: "true = 已存在封面的变体也纳入本次（重抓/替换）；默认 false 只补缺图。",
          },
          main_only: {
            type: "boolean",
            description: "true = 只规划主封面 Cover A；默认自动模式也会先补主封面。",
          },
        },
        async execute(args = {}) {
          const rt = await getRuntime();
          const plan = await planCoverFetch(rt, {
            titles: args.titles,
            limit: args.limit,
            replace_existing: args.replace_existing === true,
            main_only: args.main_only === true,
          });
          return {
            today: plan.today,
            due_count: plan.due_count,
            planned_books: plan.books.length,
            planned_variants: plan.variants_due,
            replace_existing: plan.replace_existing,
            main_only: plan.main_only,
            not_found: plan.not_found,
            books: plan.books.map((b) => ({
              title: b.title,
              release_date: b.release_date,
              starred: b.starred,
              main_missing: b.main_missing,
              missing_variants: b.missing_variants,
              target_variants: b.target_variants,
              locg_url: b.locg_url,
            })),
            hint: "确认后调用 manhua_wall_fetch_covers（相同 titles/limit/replace_existing/main_only）。",
          };
        },
      }),
      asTool({
        name: "manhua_wall_fetch_covers",
        description:
          "补 LOCG 封面（长期通道，不靠导出）。用本机 Python 的 urllib 走系统代理读取 LOCG：从发售日新刊页找 /comic/<id>/<slug>，从单刊页枚举 Cover A/B/C… 与 ?variant= id，下载 S3 large 原图，压到 ≤480px 宽 / ≤80KB，再通过 add_release 只写缺的变体封面；不会动想看/看过/想预定或已有画师/价格。**自动模式先补主封面：每本只抓 Cover A（缺主封面的 60 天内书优先），下轮再补其余变体**；可传 titles 指定书（默认补齐该书全部缺口），main_only=true 只抓主封面，replace_existing=true 重抓已有图。每批 ≤12 本；已补过的仍缺图记 7 天/临期 2 天重试。跑完返回 applied/missing/remaining_missing 与工作目录；S3 未公布自动记 missing，不编图。",
        parameters: {
          titles: {
            type: "array",
            items: { type: "string" },
            description: "可选：只抓这些书名，例如 [\"示例书名 #1\",\"Midnight Spider-Man #5\"]；不传按欠账规则。",
          },
          limit: { type: "number", description: "最多抓几本；默认 8，最大 12。" },
          replace_existing: {
            type: "boolean",
            description: "true = 这些书已有的封面也用 LOCG 重抓替换；默认 false 只补缺图。",
          },
          main_only: {
            type: "boolean",
            description: "true = 只抓主封面 Cover A（自动模式本来就会先补主封面）。",
          },
          dry_run: { type: "boolean", description: "true = 只返回计划，不跑 Python、不写库。" },
        },
        async execute(args = {}) {
          const rt = await getRuntime();
          return await fetchLocgCovers(
            rt,
            PACKAGE_ROOT,
            {
              titles: args.titles,
              limit: args.limit,
              replace_existing: args.replace_existing === true,
              main_only: args.main_only === true,
              dry_run: args.dry_run === true,
            },
            (...a) => console.log("[man-hua cover]", ...a),
          );
        },
      }),
      asTool({
        name: "manhua_wall_sync_midtown",
        description:
          "同步 Midtown 今天的真实折扣：抓 Deals of the Day（>10% 才入墙；真实商品链接 https://www.midtowncomics.com/product/<id>、原价/现价/折扣、封面压 ≤480px/≤80KB、到期时间取自页面 TargetDate）与首页大促横幅；只替换占位种子折扣（首页 URL 的 19 条），不打乱其它数据；页面仍是已过期旧批次时拒绝写库并列为待重试。返回 applied、pruned_seed、promo、active_deals、alerts（≥40% 或命中偏好 ≥25% 的候选，仅返回不推送）。用户说「同步中城降价/更新折扣」时用；后台按美东零点后自动跑（00:05 起，旧批次重试 00:35 / 01:05；DSH 打开时）。",
        parameters: {
          dry_run: { type: "boolean", description: "true = 只抓取解析、预览结果，不写库、不清理旧数据。" },
        },
        async execute(args = {}) {
          const rt = await getRuntime();
          return await syncMidtown(
            rt,
            PACKAGE_ROOT,
            { dry_run: args.dry_run === true },
            (...a) => console.log("[man-hua midtown]", ...a),
          );
        },
      }),
      asTool({
        name: "manhua_wall_enrich_locg",
        description:
          "从 LOCG 单刊页补空白的元数据（零模型）：主封面画师、各变体画师、Writer/Artist -> creators。只填 variants[].artist 为空的字段与 creators 为空的行，已有策划值不覆盖；直接更新 releases 行，不会改封面/标记/价格/升值，也不会动 cover_checked_at/verified_at（不经过 add_release 的核查盖章）。默认取最近发售且缺画师/创作者的 ≤8 本；titles 可指定书名（数组或逗号分隔），limit 最多 12；dry_run 只出计划不联网。下一步重评升值前用它补齐画师证据。",
        parameters: {
          titles: {
            type: "array",
            items: { type: "string" },
            description: "可选：只补这些书名，例如 [\"示例书名 #1\",\"示例书名 #2\"]；不传按缺字段自动选。",
          },
          limit: { type: "number", description: "最多补几本；默认 8，最大 12。" },
          dry_run: { type: "boolean", description: "true = 只返回计划，不抓取、不写库。" },
        },
        async execute(args = {}) {
          const rt = await getRuntime();
          return await enrichLocgMetadata(
            rt,
            PACKAGE_ROOT,
            {
              titles: args.titles,
              limit: args.limit,
              dry_run: args.dry_run === true,
            },
            (...a) => console.log("[man-hua metadata]", ...a),
          );
        },
      }),
    ];
    for (const tool of tools) {
      inner.effect(() => inner.tools.register(tool));
    }
  });
}
