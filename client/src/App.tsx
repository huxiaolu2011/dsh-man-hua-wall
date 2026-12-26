import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "./shim";
import {
  api,
  enrichLocgTitle,
  getAiSchedules,
  getTaskHistory,
  toggleAiSchedule,
  type AiSchedulesData,
  type ApiResponse,
  type TaskHistoryData,
} from "./api";
import { THEME_LABELS, useMhwTheme } from "./theme";
import {
  ShareCardButton,
  ShareListButton,
  type ShareCardData,
  type ShareListData,
} from "./shareCard";
import {
  CALENDAR_WINDOW_DAYS,
  daysBetween,
  focDeadline,
  inCalendarWindow as inCalendarWindowOn,
  isPreorderClosed as isPreorderClosedOn,
} from "./release-window";
import { favoriteSeriesOf, groupByFavoriteSeries } from "./favorite-series";
import { CLASSIC_POOL } from "./classicPool";
import {
  PreferenceSheet,
  PREF_META,
  PrefTypeIcon,
  SearchBox,
  matchesSearch,
  selectedFirst,
  type Preferences,
  type PrefGroup,
  type PrefType,
} from "./preferences";
import {
  normalizeSearchText,
  rankSearch,
  rankSearchDetailed,
  searchTierForFields,
} from "./search-match";

const SEARCH_HISTORY_KEY = "comic-wall-search-history-v1";

function readSearchHistory(): string[] {
  try {
    const raw = window.localStorage.getItem(SEARCH_HISTORY_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed
          .filter((value): value is string => typeof value === "string")
          .map((value) => value.trim())
          .filter(Boolean)
          .slice(0, 8)
      : [];
  } catch {
    return [];
  }
}

function saveSearchHistory(values: string[]) {
  try {
    window.localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(values));
  } catch {
    /* storage denied: search still works for this visit */
  }
}

function HighlightSearchText({ text, query }: { text: string; query: string }) {
  const needle = normalizeSearchText(query);
  if (!needle) return <>{text}</>;
  let normalized = "";
  const startMap: number[] = [];
  const endMap: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const piece = normalizeSearchText(text[index] ?? "");
    for (const char of piece) {
      normalized += char;
      startMap.push(index);
      endMap.push(index + 1);
    }
  }
  const ranges: Array<[number, number]> = [];
  let from = 0;
  while (from < normalized.length) {
    const found = normalized.indexOf(needle, from);
    if (found < 0) break;
    ranges.push([
      startMap[found]!,
      endMap[found + needle.length - 1]!,
    ]);
    from = found + needle.length;
  }
  if (ranges.length === 0) return <>{text}</>;
  const nodes: any[] = [];
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start > cursor) nodes.push(text.slice(cursor, start));
    nodes.push(
      <mark
        key={`${start}-${end}`}
        className="rounded bg-[var(--preorder-soft)] px-0.5 text-[var(--text)]"
      >
        {text.slice(start, end)}
      </mark>,
    );
    cursor = end;
  }
  if (cursor < text.length) nodes.push(text.slice(cursor));
  return <>{nodes}</>;
}

type Wall = ApiResponse<typeof api, "list_recommendations">;
type Comic = Wall["items"][number];
type Status = Comic["status"];

// The three preference kinds, told apart everywhere by color + icon:
// 角色 = teal + person, 画师 = violet + pencil, 系列 = magenta + book
// (tokens in theme.css). 系列偏好同时是「已收藏系列」：日历补该系列
// 新刊，点开看高价期刊。
type SortMode = "latest" | "buzz";
type DealsData = ApiResponse<typeof api, "list_midtown_deals">;
type Deal = DealsData["deals"][number];
type HotData = ApiResponse<typeof api, "list_hot_comics">;
type HotComic = HotData["items"][number];

type ReleasesData = ApiResponse<typeof api, "list_releases">;
type Release = ReleasesData["items"][number];
type SeriesKeyData = ApiResponse<typeof api, "list_series_key_issues">;
type SeriesKeyIssue = SeriesKeyData["items"][number];
// 第五个 Tab「已收藏」和「新刊日历」共用 releases 数据：日历只放
// 还能预定的刊，已截止的想订阅书留在收藏里。
type AppTab = "wall" | "deals" | "hot" | "releases" | "favorites";

// AI token 预计消耗：DSH 版量级估算，不是实测账单，也不发请求/写数据库。
// 每日推荐 3–6 万 × 7 = 21–42；每日 09:15 窗口/讨论度/升值 3–7 万 × 7 =
// 21–49；周报 0.1–0.3 万 × 1。合计 42.1–91.3 万/周，约 42–91 万/周；
// 每月按 4.3 周约 180–390 万。中城/封面欠账/页面刷新是脚本或只读，0。
// 三条 DSH 调度当前暂停，恢复后才会按这个量级消耗。
const TOKEN_ESTIMATE_ROWS: {
  task: string;
  frequency: string;
  perRun: string;
  perWeek: string;
}[] = [
  { task: "每日推荐", frequency: "每天 08:22", perRun: "3–6 万", perWeek: "21–42 万" },
  {
    task: "窗口 / 讨论度 / 升值",
    frequency: "每天 09:15",
    perRun: "3–7 万",
    perWeek: "21–49 万",
  },
  { task: "周四选书周报", frequency: "周四 14:32", perRun: "0.1–0.3 万", perWeek: "0.1–0.3 万" },
  { task: "封面 / 中城 / 页面刷新", frequency: "脚本 / 按需", perRun: "0", perWeek: "0" },
  { task: "手动 AI 调研", frequency: "按需", perRun: "0.5–2 万/次", perWeek: "不计入" },
];

function TokenEstimateFooter() {
  const [open, setOpen] = useState(false);
  const schedules = useQuery({
    queryKey: ["ai-schedules"],
    queryFn: getAiSchedules,
    staleTime: 20_000,
    retry: 1,
  });
  const activeCount =
    schedules.data?.tasks.filter((task) => task.status === "active").length ?? null;
  return (
    <footer className="mt-10 border-t border-[var(--line)] pt-1">
      <button
        type="button"
        aria-expanded={open}
        aria-controls="ai-token-estimate"
        aria-label={`AI 预计用量约 42 到 91 万 token 每周，按自动调度满周粗估；当前开启 ${activeCount ?? "读取中"}/3 条。${open ? "收起" : "展开"}每项明细`}
        onClick={() => setOpen((value) => !value)}
        className="flex min-h-11 w-full flex-wrap items-center justify-center gap-x-1.5 text-[13px] text-[var(--dim)] tabular-nums"
      >
        <span>AI 预计用量</span>
        <span className="font-bold whitespace-nowrap text-[var(--text)]">
          约 42–91 万 token/周
        </span>
        <span aria-hidden="true">
          · 当前开启 {activeCount ?? "…"}/3 · 满周估算 {open ? "▾" : "▸"}
        </span>
      </button>
      {open && (
        <div
          id="ai-token-estimate"
          className="mb-2 rounded-xl border border-[var(--line)] bg-[var(--surface)] px-3 py-3"
        >
          <p className="text-sm font-black">每项估算（万 token）</p>
          <div className="mt-2 overflow-x-auto">
            <table
              aria-label="AI token 预计消耗明细：任务、频率、单次估算、周估算"
              className="w-full min-w-[430px] border-collapse text-[13px] tabular-nums"
            >
              <thead>
                <tr className="border-b border-[var(--line)] text-left text-[var(--dim)]">
                  <th scope="col" className="py-1.5 pr-1.5 font-bold">任务</th>
                  <th scope="col" className="px-1.5 py-1.5 font-bold whitespace-nowrap">频率</th>
                  <th scope="col" className="px-1.5 py-1.5 text-right font-bold whitespace-nowrap">单次</th>
                  <th scope="col" className="py-1.5 pl-1.5 text-right font-bold whitespace-nowrap">周估算</th>
                </tr>
              </thead>
              <tbody>
                {TOKEN_ESTIMATE_ROWS.map((row) => (
                  <tr key={row.task} className="border-b border-[var(--line)] last:border-b-0">
                    <td className="py-2 pr-1.5 font-bold">{row.task}</td>
                    <td className="px-1.5 py-2 whitespace-nowrap text-[var(--dim)]">{row.frequency}</td>
                    <td className="px-1.5 py-2 text-right whitespace-nowrap">{row.perRun}</td>
                    <td className="py-2 pl-1.5 text-right whitespace-nowrap">{row.perWeek}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t-2 border-[var(--text)] font-black">
                  <td className="py-2 pr-1.5">合计</td>
                  <td className="px-1.5 py-2" aria-hidden="true">—</td>
                  <td className="px-1.5 py-2 text-right" aria-hidden="true">—</td>
                  <td className="py-2 pl-1.5 text-right whitespace-nowrap">42.1–91.3 万/周</td>
                </tr>
              </tfoot>
            </table>
          </div>
          <p className="mt-2 text-[13px] font-bold tabular-nums">折算每月约 180–390 万 token（按 4.3 周）</p>
          <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--dim)]">
            按三条 DSH 自动调度的满周粗估；当前开启 {activeCount ?? "…"}/3 条（未开启的任务不计费）。讨论度查证、封面目检和推荐文案占大头；脚本化的封面 / 中城 / 页面刷新不耗 AI。手动 AI 调研按需另算，不计入周/月合计。量级估算，不是实测账单。
          </p>
        </div>
      )}
    </footer>
  );
}

function formatAiScheduleTime(iso: string | null): string {
  if (!iso) return "—";
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      timeZone: "Asia/Shanghai",
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function AiSchedulePanel({ compact = false }: { compact?: boolean }) {
  const queryClient = useQueryClient();
  const schedules = useQuery<AiSchedulesData>({
    queryKey: ["ai-schedules"],
    queryFn: getAiSchedules,
    staleTime: 20_000,
    retry: 1,
  });
  const toggle = useMutation({
    mutationFn: toggleAiSchedule,
    onSuccess: (data) => queryClient.setQueryData(["ai-schedules"], data),
  });
  const data = schedules.data;
  const activeCount =
    data?.tasks.filter((task) => task.status === "active").length ?? 0;
  const busy = toggle.isPending;

  if (schedules.isPending) {
    return <p className="text-xs text-[var(--dim)]">正在读取 AI 调度状态…</p>;
  }
  if (schedules.isError) {
    return (
      <div role="alert" className="rounded-lg border border-[var(--line)] p-2 text-xs">
        <p>读不到调度状态：{String((schedules.error as Error)?.message || "未知错误")}</p>
        <button
          type="button"
          onClick={() => void schedules.refetch()}
          className="mt-1 min-h-9 rounded-full border border-[var(--line)] px-3 font-bold"
        >
          重试
        </button>
      </div>
    );
  }
  if (!data) return null;

  return (
    <div className={compact ? "" : "rounded-xl border border-[var(--line)] bg-[var(--surface)] p-3"}>
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm font-black">
          AI 调度 <span className="tabular-nums">{activeCount}/{data.tasks.length}</span> 开启
        </p>
        <button
          type="button"
          disabled={busy || data.tasks.length === 0}
          onClick={() =>
            toggle.mutate({ all: true, active: !data.allActive })
          }
          className="ml-auto min-h-9 rounded-full border border-[var(--line)] px-3 text-xs font-bold disabled:opacity-60"
        >
          {data.allActive ? "全部暂停" : "全部开启"}
        </button>
      </div>
      <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
        满周粗估 42–91 万 token；调度登记本身 0 token，到点新建会话才计费。DSH 不打开时不跑。
      </p>
      <ul className="mt-2 flex flex-col gap-1.5">
        {data.tasks.map((task) => {
          const active = task.status === "active";
          return (
            <li
              key={task.id}
              className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--line)] bg-[var(--bg)] px-2.5 py-2"
            >
              <span className="min-w-0 flex-1 text-xs">
                <span className="block font-bold">{task.title}</span>
                <span className="text-[var(--dim)]">
                  {active ? "已开启" : "已暂停"} · 下次 {formatAiScheduleTime(task.scheduledAt)}
                </span>
              </span>
              <button
                type="button"
                disabled={busy}
                aria-label={`${active ? "暂停" : "启用"} ${task.title}`}
                onClick={() => toggle.mutate({ id: task.id, active: !active })}
                className="min-h-9 shrink-0 rounded-full border border-[var(--line)] px-3 text-xs font-bold disabled:opacity-60"
              >
                {active ? "暂停" : "启用"}
              </button>
            </li>
          );
        })}
      </ul>
      {toggle.isError && (
        <p role="alert" className="mt-1 text-xs font-bold text-[var(--marvel)]">
          没切成功：{String((toggle.error as Error)?.message || "未知错误")}
        </p>
      )}
      <div className="mt-3 border-t border-[var(--line)] pt-2">
        <TaskHistoryPanel />
      </div>
    </div>
  );
}

function TaskHistoryPanel() {
  const query = useQuery<TaskHistoryData>({
    queryKey: ["task-history"],
    queryFn: getTaskHistory,
    staleTime: 15_000,
    retry: 1,
    refetchInterval: 30_000,
  });
  if (query.isPending) {
    return <p className="text-xs text-[var(--dim)]">正在读取后台任务运行历史…</p>;
  }
  if (query.isError) {
    return (
      <p role="alert" className="text-xs font-bold text-[var(--marvel)]">
        读取后台任务状态失败：{String((query.error as Error)?.message || "未知错误")}
      </p>
    );
  }
  const data = query.data;
  if (!data) return null;
  const runningLabels = data.running.map(
    (id) => data.jobs.find((job) => job.id === id)?.label ?? id,
  );
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-xs font-black">后台脚本任务</p>
        <button
          type="button"
          onClick={() => void query.refetch()}
          className="ml-auto min-h-9 rounded-full border border-[var(--line)] px-2.5 text-xs font-bold"
        >
          刷新状态
        </button>
      </div>
      <p className="mt-1 text-[11px] leading-relaxed text-[var(--dim)]">
        同一任务运行中会跳过重复触发（进程内任务锁）。
        {runningLabels.length > 0
          ? ` 运行中：${runningLabels.join("、")}`
          : " 当前没有脚本任务在跑。"}
      </p>
      <ul className="mt-2 flex flex-col gap-1.5">
        {data.jobs.map((job) => {
          const statusText =
            job.lastStatus === "running"
              ? "运行中"
              : job.lastStatus === "ok"
                ? "成功"
                : job.lastStatus === "error"
                  ? "失败"
                  : "尚未运行";
          return (
            <li
              key={job.id}
              className="rounded-lg border border-[var(--line)] bg-[var(--bg)] px-2.5 py-2 text-xs"
            >
              <p className="flex flex-wrap items-baseline gap-x-2">
                <span className="font-bold">{job.label}</span>
                <span
                  className={
                    job.lastStatus === "error"
                      ? "font-bold text-[var(--marvel)]"
                      : "font-bold text-[var(--dim)]"
                  }
                >
                  {statusText}
                </span>
                {!job.enabled && <span className="text-[var(--dim)]">已停用</span>}
              </p>
              <p className="mt-0.5 text-[11px] text-[var(--dim)] tabular-nums">
                上次 {formatAiScheduleTime(job.lastRunAt)} · 下次{" "}
                {formatAiScheduleTime(job.nextRunAt)}
              </p>
              {job.lastMessage && (
                <p
                  className="mt-0.5 break-words text-[11px] leading-relaxed"
                  title={job.lastMessage}
                >
                  {job.lastMessage.length > 240
                    ? `${job.lastMessage.slice(0, 240)}…`
                    : job.lastMessage}
                </p>
              )}
            </li>
          );
        })}
      </ul>
      <details className="mt-2">
        <summary className="min-h-9 cursor-pointer text-xs font-bold">
          最近运行历史（{data.history.length}）
        </summary>
        {data.history.length === 0 ? (
          <p className="mt-1 text-[11px] text-[var(--dim)]">
            重启后还没有运行记录；下一次封面欠账/中城同步会开始记录。
          </p>
        ) : (
          <ul className="mt-1 flex flex-col gap-1 text-[11px]">
            {data.history.slice(0, 8).map((run, index) => (
              <li
                key={`${run.finishedAt}-${run.id}-${index}`}
                className="rounded-md border border-[var(--line)] px-2 py-1"
              >
                <span className="tabular-nums">
                  {formatAiScheduleTime(run.finishedAt)}
                </span>{" "}
                · <span className="font-bold">{run.label}</span> ·{" "}
                <span className={run.status === "error" ? "font-bold text-[var(--marvel)]" : "font-bold"}>
                  {run.status === "ok" ? "成功" : "失败"}
                </span>
                <span className="block break-words text-[var(--dim)]">
                  {run.message.length > 240
                    ? `${run.message.slice(0, 240)}…`
                    : run.message}
                </span>
              </li>
            ))}
          </ul>
        )}
      </details>
    </div>
  );
}

function CapabilitySheet({ onClose }: { onClose: () => void }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 sm:items-center sm:p-6"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="mhw-capability-title"
        onClick={(event) => event.stopPropagation()}
        className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-t-2xl border border-[var(--ink)] bg-[var(--surface)] p-4 sm:rounded-2xl"
      >
        <div className="flex items-center gap-2">
          <h2 id="mhw-capability-title" className="font-display text-lg">
            能力说明与已知限制
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="ml-auto min-h-11 rounded-full border border-[var(--line)] px-3 text-xs font-bold"
          >
            关闭
          </button>
        </div>
        <div className="mt-2 text-sm leading-relaxed">
          <h3 className="font-bold">已支持</h3>
          <ul className="mt-1 list-disc space-y-1 pl-5 text-[13px]">
            <li>新用户 3 步引导；AI 调度成本明示、单条开关、全部开关。</li>
            <li>全局搜索强压弱、命中高亮、↑↓/Enter/Esc、本地搜索历史与偏好快捷词。</li>
            <li>新刊来源与核查日期、中城发现日；讨论度和升值标「AI 估」并带查于/评于日期。</li>
            <li>已收藏状态/出版社/渠道筛选、批量改状态/位置/渠道/出售状态、批量移出/导出、快速到货/在读/读完、复制当前顺序清单。</li>
            <li>手动添加的书名联想候选包含经典池 60 本；手动添加只保存填写内容，有 LOCG 编号时可点「LOCG 补画师/编剧」；只补空白画师和编剧。</li>
            <li>后台脚本任务运行状态、最近 30 次历史与失败原因；任务历史和日志脱敏本机路径/邮箱。</li>
            <li>页头「更多」折叠次要操作；各页空状态有可执行按钮；键盘焦点和 reduced-motion 支持。</li>
          </ul>
          <h3 className="mt-3 font-bold">暂未支持 / 已知限制</h3>
          <ul className="mt-1 list-disc space-y-1 pl-5 text-[13px] text-[var(--dim)]">
            <li>出版社偏好扫描尚未实现（偏好仍是角色/画师/系列三组）。</li>
            <li>LOCG 补画师/编剧不补封面、不会自动重试；需要手动添加时填 LOCG 编号。</li>
            <li>搜索每组最多显示前 4 条，没有「查看全部 N 条」入口。</li>
            <li>推荐墙数据模型没有单条来源字段，仅显示讨论度查证日期。</li>
            <li>后台任务锁是进程内同一任务防重入，不是跨进程文件锁/统一队列；AI 调度历史仍在 DSH 自动化侧。</li>
            <li>AI 调度/后台任务只在 DSH 打开时运行；AI 用量为满周粗估，不是实测账单。</li>
            <li>自愈清本地缓存时会清掉搜索历史、排序等本地状态（保留主题）；收藏/标记/偏好在服务器。</li>
          </ul>
          <h3 className="mt-3 font-bold">数据与隐私</h3>
          <ul className="mt-1 list-disc space-y-1 pl-5 text-[13px] text-[var(--dim)]">
            <li>数据存在 DSH 的插件数据目录（数据库 + 封面），不随公开仓库上传。</li>
            <li>导出 JSON 包含个人收藏/偏好，请自行保管，不要公开发布。</li>
            <li>价格和库存以来源页/商品页为准；分值为 AI 估算，不是投资建议。</li>
          </ul>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="mt-4 min-h-11 w-full rounded-lg border border-[var(--ink)] bg-[var(--accent)] px-4 text-sm font-bold text-[var(--on-accent)]"
        >
          明白了
        </button>
      </div>
    </div>
  );
}

const ONBOARDING_KEY = "comic-wall-onboarding-dismissed-v1";

function dismissOnboarding() {
  try {
    window.localStorage.setItem(ONBOARDING_KEY, "1");
  } catch {
    /* storage denied: skip persists only for this visit */
  }
}

function OnboardingGuide({
  onClose,
  onOpenPreferences,
  onOpenFavorites,
}: {
  onClose: () => void;
  onOpenPreferences: () => void;
  onOpenFavorites: () => void;
}) {
  const [step, setStep] = useState(1);
  const close = () => {
    dismissOnboarding();
    onClose();
  };
  const titles = ["选几本你喜欢的", "AI 推荐要花多少", "从收藏开始用"];
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="mhw-onboarding-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-3"
    >
      <div className="max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-2xl border border-[var(--ink)] bg-[var(--surface)] p-4 shadow-xl">
        <div className="flex items-center gap-2">
          <h2 id="mhw-onboarding-title" className="font-display text-lg">
            第一次用漫画墙
          </h2>
          <span className="text-xs text-[var(--dim)] tabular-nums">第 {step}/3 步</span>
          <button
            type="button"
            onClick={close}
            className="ml-auto min-h-11 rounded-full border border-[var(--line)] px-3 text-xs font-bold"
          >
            跳过引导
          </button>
        </div>
        <p className="mt-1 text-sm font-bold">{titles[step - 1]}</p>
        {step === 1 && (
          <div className="mt-2 text-sm leading-relaxed">
            <p>
              在「我的偏好」里选角色、画师或系列，日历才会按你的兴趣补新刊，推荐也会优先命中。之后随时可以再加或取消。
            </p>
            <button
              type="button"
              onClick={onOpenPreferences}
              className="mt-2 min-h-11 rounded-full border border-[var(--ink)] bg-[var(--chip)] px-4 text-sm font-bold"
            >
              打开我的偏好
            </button>
          </div>
        )}
        {step === 2 && (
          <div className="mt-2 text-sm leading-relaxed">
            <p>每日推荐 / 窗口 / 周报默认暂停。要启用 AI 才需要开，按满周估算约 42–91 万 token；下面可单条或全部开关。</p>
            <div className="mt-2">
              <AiSchedulePanel compact />
            </div>
          </div>
        )}
        {step === 3 && (
          <div className="mt-2 text-sm leading-relaxed">
            <p>
              不用等 AI：进入「已收藏」，点「＋ 手动添加」录入自己的书；书名支持模糊联想，也可以之后补封面、价格和状态。
            </p>
            <button
              type="button"
              onClick={onOpenFavorites}
              className="mt-2 min-h-11 rounded-full border border-[var(--ink)] bg-[var(--chip)] px-4 text-sm font-bold"
            >
              去已收藏 / 手动添加
            </button>
          </div>
        )}
        <div className="mt-4 flex flex-wrap items-center gap-2">
          {step > 1 && (
            <button
              type="button"
              onClick={() => setStep((value) => value - 1)}
              className="min-h-11 rounded-full border border-[var(--line)] px-4 text-sm font-bold"
            >
              上一步
            </button>
          )}
          <button
            type="button"
            onClick={() => (step < 3 ? setStep((value) => value + 1) : close())}
            className="ml-auto min-h-11 rounded-full border border-[var(--ink)] bg-[var(--accent)] px-4 text-sm font-bold text-[var(--on-accent)]"
          >
            {step < 3 ? "下一步" : "开始使用"}
          </button>
        </div>
      </div>
    </div>
  );
}

function CopyPreorderListButton({ items }: { items: ShareListData["items"] }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  return (
    <button
      type="button"
      onClick={async () => {
        const text = [
          "漫画推荐墙 · 想订清单",
          ...items.map(
            (item, index) =>
              `${index + 1}. ${item.title} — ${item.variantName}${item.artist ? `（${item.artist}）` : ""} · ${item.priceText}`,
          ),
        ].join("\n");
        try {
          await navigator.clipboard.writeText(text);
          setState("copied");
        } catch {
          setState("failed");
        }
        window.setTimeout(() => setState("idle"), 3000);
      }}
      aria-label={`复制想订清单，共 ${items.length} 个变体`}
      className="min-h-11 rounded-full border border-[1.5px] border-[var(--control-border)] bg-[var(--chip)] px-4 text-sm font-bold whitespace-nowrap"
    >
      {state === "copied" ? "已复制" : state === "failed" ? "复制失败，再点一次" : "复制想订清单"}
    </button>
  );
}

// --- Last-session cache (stale-while-revalidate) -------------------------
// Every open used to wait on the network before showing anything but a
// skeleton; on a phone that round trip is the whole loading time. The
// last response for each tab is kept in localStorage and painted
// instantly on the next open while a fresh copy loads in the
// background. Cached deals/hot/releases are expiry-filtered on read so
// stale entries never flash back.
// v5: 2026-12-26 本地缓存整包升版，旧标签页/旧结构一次性作废。
const CACHE_PREFIX = "comic-wall-v5:";

function readCache<T>(key: string, sanitize: (raw: unknown) => T | null): T | undefined {
  try {
    const text = window.localStorage.getItem(CACHE_PREFIX + key);
    if (!text) return undefined;
    return sanitize(JSON.parse(text)) ?? undefined;
  } catch {
    return undefined;
  }
}

// Debounced: during a background backfill the data can change many
// times in seconds, and stringifying the whole calendar (58 releases
// with variants) into localStorage on every change janks the main
// thread. Only the last value in a burst is written.
const cacheTimers = new Map<string, number>();
function writeCache(key: string, value: unknown) {
  window.clearTimeout(cacheTimers.get(key));
  cacheTimers.set(
    key,
    window.setTimeout(() => {
      try {
        window.localStorage.setItem(
          CACHE_PREFIX + key,
          JSON.stringify(value),
        );
      } catch {
        // Storage full or denied: the page still works without the cache.
      }
    }, 800),
  );
}

// Manual refresh drops every tab's last-session cache; the fresh
// responses are written back by the effects below as they land.
function clearCache() {
  try {
    for (const key of ["wall", "deals", "hot", "releases"]) {
      window.localStorage.removeItem(CACHE_PREFIX + key);
    }
  } catch {
    // Storage denied: nothing cached to clear.
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function sanitizeWall(raw: unknown): Wall | null {
  if (!isRecord(raw) || !Array.isArray(raw.items)) return null;
  if (!isRecord(raw.stats) || !isRecord(raw.preferences)) return null;
  const prefs = raw.preferences;
  if (!Array.isArray(prefs.dc) || !Array.isArray(prefs.marvel) || !Array.isArray(prefs.artists)) {
    return null;
  }
  // Caches written before series preferences have no series list;
  // caches before the known-names registry have no known (derive it
  // from the selected lists so custom chips don't flash away).
  const series = Array.isArray(prefs.series) ? (prefs.series as string[]) : [];
  const knownRaw = isRecord(prefs.known) ? prefs.known : {};
  const knownList = (key: string, fallback: string[]) =>
    Array.isArray(knownRaw[key]) ? (knownRaw[key] as string[]) : fallback;
  return {
    ...(raw as Wall),
    preferences: {
      ...(prefs as Preferences),
      series,
      known: {
        dc: knownList("dc", prefs.dc as string[]),
        marvel: knownList("marvel", prefs.marvel as string[]),
        artists: knownList("artists", prefs.artists as string[]),
        series: knownList("series", series),
      },
    },
  };
}

function sanitizeDeals(raw: unknown): DealsData | null {
  if (!isRecord(raw) || !Array.isArray(raw.deals)) return null;
  const now = Date.now();
  const deals = (raw.deals as Deal[])
    .filter(
      (deal) => !deal.expires_at || new Date(deal.expires_at).getTime() > now,
    )
    .map((deal) => {
      // Caches written before the 角色/画师 hit split only carry the
      // merged preference_hits (artists prefixed 「画师 」); split them
      // back out so old caches still badge by type.
      const merged = Array.isArray(deal.preference_hits)
        ? deal.preference_hits
        : [];
      return {
        ...deal,
        // Caches written before the 降价↔日历 cross-mark have no match.
        calendar_match: deal.calendar_match
          ? {
              ...deal.calendar_match,
              character: deal.calendar_match.character ?? null,
              artist_preference:
                deal.calendar_match.artist_preference ?? null,
              series_preference:
                deal.calendar_match.series_preference ?? null,
            }
          : null,
        preference_hit: deal.preference_hit ?? false,
        preference_character_hits: Array.isArray(
          deal.preference_character_hits,
        )
          ? deal.preference_character_hits
          : merged.filter((name) => !name.startsWith("画师 ")),
        preference_artist_hits: Array.isArray(deal.preference_artist_hits)
          ? deal.preference_artist_hits
          : merged
              .filter((name) => name.startsWith("画师 "))
              .map((name) => name.slice("画师 ".length)),
        preference_series_hits: Array.isArray(deal.preference_series_hits)
          ? deal.preference_series_hits
          : merged
              .filter((name) => name.startsWith("系列 "))
              .map((name) => name.slice("系列 ".length)),
        preference_hits: merged,
      };
    });
  const promo =
    isRecord(raw.promo) &&
    (!raw.promo.expires_at ||
      new Date(raw.promo.expires_at as string).getTime() > now)
      ? (raw.promo as DealsData["promo"])
      : null;
  return { deals, promo, stats: { active: deals.length } };
}

function sanitizeHot(raw: unknown): HotData | null {
  if (!isRecord(raw) || !Array.isArray(raw.items)) return null;
  const cutoff = Date.now() - 14 * 24 * 60 * 60 * 1000;
  const items = (raw.items as HotComic[])
    .filter(
      (item) => new Date(`${item.checked_at}T00:00:00Z`).getTime() >= cutoff,
    )
    .map((item) => ({
      ...item,
      // Older caches predate the trend arrow; anything malformed = none.
      trend:
        isRecord(item.trend) &&
        (item.trend.direction === "up" ||
          item.trend.direction === "down" ||
          item.trend.direction === "flat") &&
        typeof item.trend.basis === "string"
          ? {
              direction: item.trend.direction,
              percent:
                typeof item.trend.percent === "number"
                  ? item.trend.percent
                  : null,
              basis: item.trend.basis,
            }
          : null,
    }));
  return { items, stats: { total: items.length } };
}

function todayLocal(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

type AppreciationDimensions = NonNullable<Release["appreciation_dimensions"]>;

function sanitizeAppreciationDimensions(
  raw: unknown,
): AppreciationDimensions | null {
  if (!isRecord(raw)) return null;
  const keys = [
    "topic_buzz",
    "cover_artist",
    "cover_art",
    "key_issue",
    "series_heat",
  ] as const;
  for (const key of keys) {
    const dimension = raw[key];
    if (
      !isRecord(dimension) ||
      typeof dimension.score !== "number" ||
      typeof dimension.basis !== "string"
    ) {
      return null;
    }
  }
  return raw as AppreciationDimensions;
}

function sanitizeReleases(raw: unknown): ReleasesData | null {
  if (!isRecord(raw) || !Array.isArray(raw.items)) return null;
  const today = todayLocal();
  const items = (raw.items as Release[])
    // 已发售的一般不闪现；已标想预定的保留 7 天（服务端为二级价
    // 保留已标+偏好画师的书），已确定购入的书永远留着（已收藏）。
    // 缓存先行别把它们闪没，刷新后以服务端清理为准。
    .filter(
      (item) =>
        item.release_date >= today ||
        (daysUntil(item.release_date) >= -7 &&
          Array.isArray(item.variants) &&
          item.variants.some(
            (variant) => variant.want_preorder === true || variant.purchased === true,
          )),
    )
    .map((item) => ({
      ...item,
      // Caches written before the FOC merge have no foc_date; caches
      // before artist-preference calendar entries have no
      // artist_preference (character was always set then).
      foc_date: typeof item.foc_date === "string" ? item.foc_date : null,
      character: typeof item.character === "string" ? item.character : null,
      artist_preference:
        typeof item.artist_preference === "string"
          ? item.artist_preference
          : null,
      series_preference:
        typeof item.series_preference === "string"
          ? item.series_preference
          : null,
      locg_id: typeof item.locg_id === "string" ? item.locg_id : null,
      edition: typeof item.edition === "string" ? item.edition : null,
      cover_status:
        item.cover_status === "covered" ||
        item.cover_status === "pending" ||
        item.cover_status === "unpublished"
          ? item.cover_status
          : null,
      // Caches written before 想预定 stars have no want_preorder.
      variants: Array.isArray(item.variants)
        ? item.variants.map((variant) => ({
            ...variant,
            want_preorder: variant.want_preorder === true,
            purchased: variant.purchased === true,
            // 单张潜力只认新口径（v2：比例不计分）；旧缓存里比例
            // 计过分的小标直接丢，等重评。
            appreciation_score:
              variant.appreciation_criteria_version === 2 &&
              typeof variant.appreciation_score === "number"
                ? variant.appreciation_score
                : null,
            appreciation_label:
              variant.appreciation_criteria_version === 2 &&
              typeof variant.appreciation_label === "string"
                ? variant.appreciation_label
                : null,
            appreciation_basis:
              variant.appreciation_criteria_version === 2 &&
              typeof variant.appreciation_basis === "string"
                ? variant.appreciation_basis
                : null,
            appreciation_criteria_version:
              typeof variant.appreciation_criteria_version === "number"
                ? variant.appreciation_criteria_version
                : null,
            // 二级价：旧缓存没有，归一化为 null 不显示。
            secondary_price:
              typeof variant.secondary_price === "number"
                ? variant.secondary_price
                : null,
            secondary_sold_date:
              typeof variant.secondary_sold_date === "string"
                ? variant.secondary_sold_date
                : null,
            secondary_condition:
              typeof variant.secondary_condition === "string"
                ? variant.secondary_condition
                : null,
            secondary_source_url:
              typeof variant.secondary_source_url === "string"
                ? variant.secondary_source_url
                : null,
            secondary_checked_at:
              typeof variant.secondary_checked_at === "string"
                ? variant.secondary_checked_at
                : null,
          }))
        : [],
      // Caches written before 新刊讨论度 / 中城互标 have neither field.
      buzz_score: typeof item.buzz_score === "number" ? item.buzz_score : null,
      buzz_label: typeof item.buzz_label === "string" ? item.buzz_label : null,
      buzz_basis: typeof item.buzz_basis === "string" ? item.buzz_basis : null,
      buzz_checked_at:
        typeof item.buzz_checked_at === "string" ? item.buzz_checked_at : null,
      // 升值潜力只认新口径五维（话题/画师/画面/关键性/系列热度，
      // 比例不计分）；旧缓存的总分/旧维度直接丢，等重评。
      appreciation_score:
        sanitizeAppreciationDimensions(item.appreciation_dimensions) &&
        typeof item.appreciation_score === "number"
          ? item.appreciation_score
          : null,
      appreciation_label:
        sanitizeAppreciationDimensions(item.appreciation_dimensions) &&
        typeof item.appreciation_label === "string"
          ? item.appreciation_label
          : null,
      appreciation_basis:
        sanitizeAppreciationDimensions(item.appreciation_dimensions) &&
        typeof item.appreciation_basis === "string"
          ? item.appreciation_basis
          : null,
      appreciation_checked_at:
        sanitizeAppreciationDimensions(item.appreciation_dimensions) &&
        typeof item.appreciation_checked_at === "string"
          ? item.appreciation_checked_at
          : null,
      appreciation_dimensions: sanitizeAppreciationDimensions(
        item.appreciation_dimensions,
      ),
      midtown_deal: item.midtown_deal ?? null,
      // Caches written before the fast appreciation channel have no
      // pending flags / progress; unassessed books still show 待评.
      appreciation_pending: item.appreciation_pending === true,
      appreciation_in_batch: item.appreciation_in_batch === true,
      // 同系列缺期提醒：旧缓存没有，归一化为 null。
      previous_marked_issue:
        typeof item.previous_marked_issue === "number"
          ? item.previous_marked_issue
          : null,
      purchase_record: item.purchase_record ?? null,
    }));
  const status = isRecord(raw.appreciation_status)
    ? raw.appreciation_status
    : null;
  return {
    items,
    stats: { total: items.length },
    appreciation_status: {
      running: status?.running === true,
      done: typeof status?.done === "number" ? status.done : 0,
      total: typeof status?.total === "number" ? status.total : 0,
      due: typeof status?.due === "number" ? status.due : 0,
      pending_titles: Array.isArray(status?.pending_titles)
        ? status.pending_titles.filter(
            (title): title is string => typeof title === "string",
          )
        : [],
    },
  };
}

const BUNDLED_COVERS: Record<string, string> = {};
const BUNDLED_PREVIEWS: Record<string, string> = {};
const BUNDLED_DEAL_COVERS: Record<string, string> = {};
const BUNDLED_VARIANT_COVERS: Record<string, string> = {};

// 想预定 star (amber tokens in theme.css): filled when marked, outline
// when not — same shape everywhere a preorder mark appears (variant
// gallery toggle, calendar card badge, detail summary, filter sheet).
function StarIcon({
  filled = false,
  className = "h-4 w-4",
}: {
  filled?: boolean;
  className?: string;
}) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`${className} shrink-0`}
    >
      <path d="M12 3.6l2.6 5.3 5.8.8-4.2 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.6 9.7l5.8-.8Z" />
    </svg>
  );
}

// 「已确定购入」对勾：和 amber 的想预定星标区分，已收藏只认这个。
function CheckIcon({ className = "h-4 w-4" }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`${className} shrink-0`}
    >
      <path d="m4.5 12.5 4.7 4.8L19.5 6.8" />
    </svg>
  );
}

// 升值潜力 trend arrow (green tokens in theme.css).
function TrendIcon({ className = "h-4 w-4" }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`${className} shrink-0`}
    >
      <path d="M3 17l6-6 4 4 8-8" />
      <path d="M15 7h6v6" />
    </svg>
  );
}

// One hit badge shape everywhere: icon + 「偏好角色 · 超人」 on teal,
// 「偏好画师 · 示例画师」 on violet, 「偏好系列 · 示例系列」 on
// magenta. `plain` drops the 偏好
// prefix where the name is a type label, not a preference hit
// (calendar entries when no preference is set).
function PrefBadge({
  type,
  name,
  plain = false,
}: {
  type: PrefType;
  name: string;
  plain?: boolean;
}) {
  const meta = PREF_META[type];
  return (
    <span
      className="inline-flex max-w-full items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-bold text-white"
      style={{ backgroundColor: meta.badge }}
    >
      <PrefTypeIcon type={type} />
      <span className="min-w-0 break-words">
        {plain
          ? type === "character"
            ? "角色"
            : type === "artist"
              ? "画师"
              : "系列"
          : meta.label}{" "}
        ·{" "}
        {name}
      </span>
    </span>
  );
}

// --- Filter sheet -------------------------------------------------------
// Filters used to sprawl across a sideways chip rail on every tab; with
// several preferred characters and artists that rail got crowded and
// fiddly to scroll. Now each tab keeps a few main buttons up top and
// the full multi-select lives in this sheet: groups of chips （角色偏好
// teal / 画师偏好 violet, plus neutral groups like 出版社）, draft state
// inside, 应用 commits, 清除全部 empties the draft. The top 筛选 button
// carries a count badge and a one-tap clear next to it.
interface FilterOption {
  value: string;
  label: string;
}
interface FilterGroup {
  key: string;
  title: string;
  type?: PrefType;
  // Non-preference accent groups (calendar only): 想预定 amber star /
  // 升值潜力 green trend, same chip mechanics as preference groups.
  accent?: "preorder" | "appreciation";
  options: FilterOption[];
  emptyHint?: string;
}
type FilterSelection = Record<string, string[]>;

function filterCount(selection: FilterSelection): number {
  return Object.values(selection).reduce(
    (sum, values) => sum + values.length,
    0,
  );
}

function FilterButton({
  count,
  onOpen,
  onClear,
}: {
  count: number;
  onOpen: () => void;
  onClear: () => void;
}) {
  return (
    <span className="flex shrink-0 items-center gap-1.5">
      <button
        type="button"
        onClick={onOpen}
        aria-haspopup="dialog"
        aria-label={
          count > 0 ? `打开筛选，已选 ${count} 个条件` : "打开筛选"
        }
        className={`flex min-h-11 items-center gap-1.5 rounded-full border border-[var(--ink)] px-3.5 text-[13px] font-bold whitespace-nowrap transition-colors ${
          count > 0
            ? "bg-[var(--accent)] text-[var(--on-accent)]"
            : "bg-[var(--chip)] text-[var(--text)]"
        }`}
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="h-4 w-4 shrink-0"
        >
          <path d="M4 5h16l-6.2 7.2V19l-3.6 2v-8.8L4 5Z" />
        </svg>
        筛选
        {count > 0 && (
          <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-[var(--marvel-badge)] px-1 text-xs font-bold text-white tabular-nums">
            {count}
          </span>
        )}
      </button>
      {count > 0 && (
        <button
          type="button"
          onClick={onClear}
          aria-label="清除全部筛选条件"
          className="min-h-11 shrink-0 rounded-full px-2 text-[13px] font-bold whitespace-nowrap text-[var(--dim)] underline underline-offset-2"
        >
          清除
        </button>
      )}
    </span>
  );
}

function FilterSheet({
  title,
  groups,
  selection,
  onApply,
  onClose,
}: {
  title: string;
  groups: FilterGroup[];
  selection: FilterSelection;
  onApply: (next: FilterSelection) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<FilterSelection>(() =>
    Object.fromEntries(
      Object.entries(selection).map(([key, values]) => [key, [...values]]),
    ),
  );
  const [query, setQuery] = useState("");
  const searching = query.trim().length > 0;
  const draftCount = filterCount(draft);
  // 搜索过滤三组标签：没命中的组整组隐藏，已选的在组内排最前。
  const visibleGroups = groups
    .map((group) => {
      const selected = draft[group.key] ?? [];
      const matched = group.options.filter(
        (option) =>
          matchesSearch(option.label, query) ||
          matchesSearch(option.value, query),
      );
      return {
        ...group,
        options: selectedFirst(matched, (option) =>
          selected.includes(option.value),
        ),
      };
    })
    .filter((group) => !searching || group.options.length > 0);
  const toggle = (groupKey: string, value: string) =>
    setDraft((prev) => {
      const current = prev[groupKey] ?? [];
      return {
        ...prev,
        [groupKey]: current.includes(value)
          ? current.filter((entry) => entry !== value)
          : [...current, value],
      };
    });

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 sm:items-center sm:p-6"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="flex max-h-[92dvh] w-full max-w-lg flex-col rounded-t-2xl border border-[var(--line)] bg-[var(--surface)] text-[var(--text)] sm:rounded-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start gap-3 px-5 pt-5 pb-1">
          <div className="min-w-0">
            <h2 className="font-display text-xl">{title}</h2>
            <p className="mt-1 text-xs text-[var(--dim)]">
              可以多选，选完点「应用筛选」。
              <span
                className="font-bold"
                style={{ color: PREF_META.character.color }}
              >
                青绿是角色
              </span>
              ，
              <span
                className="font-bold"
                style={{ color: PREF_META.artist.color }}
              >
                紫色是画师
              </span>
              {groups.some((group) => group.type === "series") && (
                <>
                  ，
                  <span
                    className="font-bold"
                    style={{ color: PREF_META.series.color }}
                  >
                    品红色是系列
                  </span>
                </>
              )}
              {groups.some((group) => group.accent === "preorder") && (
                <>
                  ，
                  <span
                    className="font-bold"
                    style={{ color: "var(--preorder)" }}
                  >
                    琥珀色是想预定
                  </span>
                </>
              )}
              {groups.some((group) => group.accent === "appreciation") && (
                <>
                  ，
                  <span
                    className="font-bold"
                    style={{ color: "var(--appreciation)" }}
                  >
                    绿色是升值潜力
                  </span>
                </>
              )}
              。
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={`关闭${title}`}
            className="ml-auto flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-[var(--ink)] bg-[var(--chip)] text-lg font-bold"
          >
            ×
          </button>
        </div>

        <div className="px-5 pt-2 pb-1">
          <SearchBox
            value={query}
            onChange={setQuery}
            placeholder="搜索筛选条件，如 超人 / chain"
            ariaLabel="搜索筛选条件"
          />
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-2">
          {searching && visibleGroups.length === 0 && (
            <p className="py-8 text-center text-sm text-[var(--dim)]">
              没有找到「{query.trim()}」，换个名字试试。
            </p>
          )}
          {visibleGroups.map((group) => {
            const meta = group.type
              ? PREF_META[group.type]
              : group.accent
                ? {
                    color: `var(--${group.accent})`,
                    badge: `var(--${group.accent}-badge)`,
                  }
                : null;
            const selected = draft[group.key] ?? [];
            return (
              <section
                key={group.key}
                aria-label={group.title}
                className="mt-5"
              >
                <div className="flex items-center gap-2">
                  {(group.type || group.accent) && meta && (
                    <span
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-white"
                      style={{ backgroundColor: meta.badge }}
                    >
                      {group.type ? (
                        <PrefTypeIcon type={group.type} className="h-5 w-5" />
                      ) : group.accent === "preorder" ? (
                        <StarIcon filled className="h-5 w-5" />
                      ) : (
                        <TrendIcon className="h-5 w-5" />
                      )}
                    </span>
                  )}
                  <h3
                    className="font-display text-lg"
                    style={meta ? { color: meta.color } : undefined}
                  >
                    {group.title}
                  </h3>
                  {selected.length > 0 && (
                    <span className="text-xs text-[var(--dim)] tabular-nums">
                      已选 {selected.length}
                    </span>
                  )}
                  <span
                    aria-hidden="true"
                    className="h-0.5 min-w-4 flex-1 rounded-full opacity-40"
                    style={{
                      backgroundColor: meta ? meta.badge : "var(--line)",
                    }}
                  />
                </div>
                {group.options.length === 0 ? (
                  <p className="mt-2 text-xs text-[var(--dim)]">
                    {group.emptyHint ?? "这里暂时没有可选项。"}
                  </p>
                ) : (
                  <div className="mt-2.5 flex flex-wrap gap-2">
                    {group.options.map((option) => {
                      const active = selected.includes(option.value);
                      return (
                        <button
                          key={option.value}
                          type="button"
                          aria-pressed={active}
                          aria-label={`${active ? "取消筛选" : "筛选"}：${group.title} ${option.label}`}
                          onClick={() => toggle(group.key, option.value)}
                          style={
                            active && meta
                              ? { backgroundColor: meta.badge }
                              : undefined
                          }
                          className={`flex min-h-11 items-center gap-1.5 rounded-full border border-[var(--ink)] px-3.5 text-sm font-bold transition-colors ${
                            active
                              ? meta
                                ? "text-white"
                                : "bg-[var(--accent)] text-[var(--on-accent)]"
                              : "bg-[var(--chip)]"
                          }`}
                        >
                          {(group.type || group.accent) && meta && (
                            <span
                              className="inline-flex"
                              style={
                                active ? undefined : { color: meta.color }
                              }
                            >
                              {group.type ? (
                                <PrefTypeIcon
                                  type={group.type}
                                  className="h-4 w-4"
                                />
                              ) : group.accent === "preorder" ? (
                                <StarIcon filled={active} />
                              ) : (
                                <TrendIcon />
                              )}
                            </span>
                          )}
                          {active ? `✓ ${option.label}` : option.label}
                        </button>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })}
        </div>

        <div className="flex items-center gap-2 border-t border-[var(--line)] px-5 pt-3 pb-safe-offset-4">
          <button
            type="button"
            onClick={() => setDraft({})}
            disabled={draftCount === 0}
            className="min-h-11 shrink-0 rounded-full border border-[var(--ink)] bg-[var(--chip)] px-4 text-sm font-bold whitespace-nowrap disabled:opacity-40"
          >
            清除全部
          </button>
          <button
            type="button"
            onClick={() => {
              onApply(draft);
              onClose();
            }}
            className="min-h-11 flex-1 rounded-full border border-[var(--ink)] bg-[var(--accent)] px-4 text-sm font-bold whitespace-nowrap text-[var(--on-accent)]"
          >
            {draftCount > 0 ? `应用筛选（${draftCount}）` : "应用筛选"}
          </button>
        </div>
      </div>
    </div>
  );
}

const EMPTY_PREFS: Preferences = {
  dc: [],
  marvel: [],
  artists: [],
  series: [],
  known: { dc: [], marvel: [], artists: [], series: [] },
};

// Desktop mouse support for the sideways rows (.h-scroll): touch drags
// natively, but a mouse can't grab-scroll and a wheel only scrolls the
// page. Delegated on document so every row (filter chips, calendar
// chips, character chips, preview strip, variant gallery, fullscreen
// viewers) gets it, including rows mounted later in dialogs. Mouse
// only — touch and pen keep the native gesture untouched.
function useMouseDragScroll() {
  useEffect(() => {
    let drag: {
      el: HTMLElement;
      startX: number;
      startLeft: number;
      active: boolean;
      pointerId: number;
    } | null = null;
    let suppressClickUntil = 0;
    const snapTimers = new WeakMap<HTMLElement, number>();

    const rowOf = (target: EventTarget | null) =>
      target instanceof Element
        ? target.closest<HTMLElement>(".h-scroll")
        : null;

    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType !== "mouse" || event.button !== 0) return;
      const el = rowOf(event.target);
      if (!el || el.scrollWidth <= el.clientWidth) return;
      drag = {
        el,
        startX: event.clientX,
        startLeft: el.scrollLeft,
        active: false,
        pointerId: event.pointerId,
      };
    };
    const onPointerMove = (event: PointerEvent) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      const dx = event.clientX - drag.startX;
      if (!drag.active) {
        // Under the threshold it's still a click on a chip/page.
        if (Math.abs(dx) < 4) return;
        drag.active = true;
        drag.el.classList.add("is-dragging");
        try {
          drag.el.setPointerCapture(event.pointerId);
        } catch {
          // Pointer already gone; document listeners still track it.
        }
      }
      event.preventDefault();
      drag.el.scrollLeft = drag.startLeft - dx;
    };
    const endDrag = (event: PointerEvent) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      if (drag.active) {
        drag.el.classList.remove("is-dragging");
        // The click that follows a drag must not hit the chip/page
        // under the cursor.
        suppressClickUntil = Date.now() + 250;
      }
      drag = null;
    };
    const onClick = (event: MouseEvent) => {
      if (Date.now() < suppressClickUntil && rowOf(event.target)) {
        event.preventDefault();
        event.stopPropagation();
        suppressClickUntil = 0;
      }
    };
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey) return; // pinch-zoom gesture, not a scroll
      const el = rowOf(event.target);
      if (!el) return;
      const max = el.scrollWidth - el.clientWidth;
      if (max <= 0) return;
      // Trackpads already send deltaX for sideways swipes; only convert
      // a vertical wheel, and only while the row can still move that
      // way — at either end the page keeps scrolling as usual.
      if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      const unit =
        event.deltaMode === 1
          ? 16
          : event.deltaMode === 2
            ? el.clientWidth
            : 1;
      const delta = event.deltaY * unit;
      if (delta === 0) return;
      if (
        (delta < 0 && el.scrollLeft <= 0) ||
        (delta > 0 && el.scrollLeft >= max)
      ) {
        return;
      }
      event.preventDefault();
      // Snap-mandatory rows would fight each wheel tick; hold snap off
      // until the wheel goes quiet, then it settles on the nearest page.
      el.classList.add("snap-off");
      window.clearTimeout(snapTimers.get(el));
      snapTimers.set(
        el,
        window.setTimeout(() => el.classList.remove("snap-off"), 160),
      );
      el.scrollLeft = Math.min(max, Math.max(0, el.scrollLeft + delta));
    };

    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("pointermove", onPointerMove);
    document.addEventListener("pointerup", endDrag);
    document.addEventListener("pointercancel", endDrag);
    document.addEventListener("click", onClick, true);
    document.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("pointermove", onPointerMove);
      document.removeEventListener("pointerup", endDrag);
      document.removeEventListener("pointercancel", endDrag);
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("wheel", onWheel);
    };
  }, []);
}

export function App() {
  useMouseDragScroll();
  const theme = useMhwTheme();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<AppTab>("wall");
  const [globalQuery, setGlobalQuery] = useState("");
  const [searchHistory, setSearchHistory] = useState<string[]>(
    readSearchHistory,
  );
  const [showWeakSearch, setShowWeakSearch] = useState(false);
  const [globalActiveIndex, setGlobalActiveIndex] = useState(-1);
  // Tabs stay mounted once visited (hidden, not unmounted): rebuilding
  // the 70-card calendar DOM on every switch was the main tab-switch
  // jank, and unmounting also threw away each tab's filter/view state.
  const [visited, setVisited] = useState<ReadonlySet<string>>(
    () => new Set(["wall"]),
  );
  const openTab = useCallback((next: AppTab) => {
    setVisited((prev) =>
      prev.has(next) ? prev : new Set(prev).add(next),
    );
    setTab(next);
  }, []);
  const openCalendarTab = useCallback(() => openTab("releases"), [openTab]);
  // First screen = one request (wall response carries preferences too),
  // painted instantly from the last session's cache while it refreshes.
  // Deals / hot / releases load only when their tab is first opened.
  const wall = useQuery({
    queryKey: ["recommendations"],
    queryFn: () => api.list_recommendations({}),
    initialData: () => readCache("wall", sanitizeWall),
    initialDataUpdatedAt: 0,
    // Marks are optimistic and new recommendations invalidate this key
    // server-side, so no focus refetch / short stale window is needed;
    // both only made returning to the app feel like a reload.
    refetchOnWindowFocus: false,
    staleTime: 5 * 60_000,
  });
  const deals = useQuery({
    queryKey: ["midtown-deals"],
    refetchOnWindowFocus: false,
    queryFn: () => api.list_midtown_deals({}),
    enabled: tab === "deals" || globalQuery.trim().length > 0,
    initialData: () => readCache("deals", sanitizeDeals),
    initialDataUpdatedAt: 0,
    staleTime: 5 * 60_000,
  });
  const hot = useQuery({
    queryKey: ["hot-comics"],
    refetchOnWindowFocus: false,
    queryFn: () => api.list_hot_comics({}),
    enabled: tab === "hot" || globalQuery.trim().length > 0,
    initialData: () => readCache("hot", sanitizeHot),
    initialDataUpdatedAt: 0,
    staleTime: 5 * 60_000,
  });
  const releases = useQuery({
    queryKey: ["releases"],
    refetchOnWindowFocus: false,
    queryFn: () => api.list_releases({}),
    // 「已收藏」和日历共用同一份数据：已截止预定、从日历移除的书
    // 仍要留在收藏里。
    enabled:
      tab === "releases" ||
      tab === "favorites" ||
      globalQuery.trim().length > 0,
    initialData: () => readCache("releases", sanitizeReleases),
    initialDataUpdatedAt: 0,
    staleTime: 5 * 60_000,
  });
  // 升值评估进度轮询（瘦身）：以前评估中每 12 秒重拉整个日历
  // （100+ 本 + 全部变体 + 封面链接，还要整包写 localStorage）。
  // 现在只轮询轻量 appreciation_status（响应只有几个数字），
  // 已评本数变化或评估结束时才重拉一次日历显示新分数。
  const appreciationRunning =
    releases.data?.appreciation_status.running ?? false;
  const appreciationPoll = useQuery({
    queryKey: ["appreciation-status"],
    queryFn: () => api.appreciation_status({}),
    enabled:
      (tab === "releases" || tab === "favorites") && appreciationRunning,
    refetchInterval: 10_000,
    refetchOnWindowFocus: false,
    staleTime: 0,
  });
  useEffect(() => {
    const polled = appreciationPoll.data;
    const current = releases.data?.appreciation_status;
    if (!polled || !current) return;
    if (polled.done !== current.done || polled.running !== current.running) {
      void queryClient.invalidateQueries({ queryKey: ["releases"] });
    }
  }, [appreciationPoll.data, releases.data, queryClient]);
  // Persist each fresh response for the next open's instant paint.
  useEffect(() => {
    if (wall.data && !wall.isFetching) writeCache("wall", wall.data);
  }, [wall.data, wall.isFetching]);
  useEffect(() => {
    if (deals.data && !deals.isFetching) writeCache("deals", deals.data);
  }, [deals.data, deals.isFetching]);
  useEffect(() => {
    if (hot.data && !hot.isFetching) writeCache("hot", hot.data);
  }, [hot.data, hot.isFetching]);
  useEffect(() => {
    if (releases.data && !releases.isFetching) {
      writeCache("releases", releases.data);
    }
  }, [releases.data, releases.isFetching]);
  // Start the fetch on finger-down so the tab feels instant on release.
  const prefetchDeals = () =>
    void queryClient.prefetchQuery({
      queryKey: ["midtown-deals"],
      queryFn: () => api.list_midtown_deals({}),
      staleTime: 5 * 60_000,
    });
  const prefetchHot = () =>
    void queryClient.prefetchQuery({
      queryKey: ["hot-comics"],
      queryFn: () => api.list_hot_comics({}),
      staleTime: 5 * 60_000,
    });
  const prefetchReleases = () =>
    void queryClient.prefetchQuery({
      queryKey: ["releases"],
      queryFn: () => api.list_releases({}),
      staleTime: 5 * 60_000,
    });
  // 首屏推荐墙画完后空闲预取新刊，让「新刊 / 已收藏」计数首次打开
  // 就有数字。只拉一次、走本地 API，不耗 AI。
  const warmedReleases = useRef(false);
  useEffect(() => {
    if (!wall.data || warmedReleases.current) return;
    const timer = window.setTimeout(() => {
      warmedReleases.current = true;
      void queryClient.prefetchQuery({
        queryKey: ["releases"],
        queryFn: () => api.list_releases({}),
        staleTime: 5 * 60_000,
      });
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [wall.data, queryClient]);
  // Stable retry callbacks so the memoized tab components below don't
  // re-render on every App state change (notices, refresh spinner…).
  const retryDeals = useCallback(() => void deals.refetch(), [deals.refetch]);
  const retryHot = useCallback(() => void hot.refetch(), [hot.refetch]);
  const retryReleases = useCallback(
    () => void releases.refetch(),
    [releases.refetch],
  );
  // Wall filtering: a few main buttons up top （全部 / 只看命中 / 筛选 /
  // 排序）, the multi-select itself in the filter sheet. wallSel groups:
  // publishers / statuses narrow (AND), characters + artists union
  // (books related to any of the picked people).
  const [wallSel, setWallSel] = useState<FilterSelection>({});
  const [wallQuery, setWallQuery] = useState("");
  const wallSearchRef = useRef<HTMLInputElement>(null);
  const [wallPrefOnly, setWallPrefOnly] = useState(false);
  const [wallHighlight, setWallHighlight] = useState<string | null>(null);
  const [wallFilterOpen, setWallFilterOpen] = useState(false);
  const [sortMode, setSortMode] = useState<SortMode>("latest");
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [notice, setNotice] = useState("");
  const [prefError, setPrefError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [refreshNotice, setRefreshNotice] = useState("");
  const [headerMoreOpen, setHeaderMoreOpen] = useState(false);
  const [aiPanelOpen, setAiPanelOpen] = useState(false);
  const [capabilityOpen, setCapabilityOpen] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [guideChecked, setGuideChecked] = useState(false);
  const refreshTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(refreshTimer.current), []);
  // 键盘：/ 聚焦推荐墙搜索，Esc 清空（只在输入框里时）。
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const el = event.target as HTMLElement | null;
      const typing =
        el !== null &&
        (el.tagName === "INPUT" ||
          el.tagName === "TEXTAREA" ||
          el.tagName === "SELECT" ||
          el.isContentEditable);
      if (
        event.key === "/" &&
        tab === "wall" &&
        !typing &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      ) {
        event.preventDefault();
        wallSearchRef.current?.focus();
      } else if (
        event.key === "Escape" &&
        wallQuery &&
        document.activeElement === wallSearchRef.current
      ) {
        setWallQuery("");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tab, wallQuery]);
  // Custom names typed this session, kept visible even if deselected.
  const [customNames, setCustomNames] = useState<Record<PrefGroup, string[]>>({
    dc: [],
    marvel: [],
    artists: [],
    series: [],
  });
  // 已收藏系列高价期刊弹窗：打开的系列名，null = 没开。
  const [keySeries, setKeySeries] = useState<string | null>(null);

  const setStatus = useMutation({
    mutationFn: (args: { id: number; status: Status }) =>
      api.set_status(args),
    onMutate: async (args) => {
      setNotice("");
      await queryClient.cancelQueries({ queryKey: ["recommendations"] });
      const previous = queryClient.getQueryData<Wall>(["recommendations"]);
      if (previous) {
        const items = previous.items.map((item) =>
          item.id === args.id ? { ...item, status: args.status } : item,
        );
        queryClient.setQueryData<Wall>(["recommendations"], {
          ...previous,
          items,
          stats: {
            total: items.length,
            want: items.filter((i) => i.status === "want").length,
            read: items.filter((i) => i.status === "read").length,
            skipped: items.filter((i) => i.status === "skip").length,
          },
        });
      }
      return { previous };
    },
    onError: (_error, _args, context) => {
      if (context?.previous) {
        queryClient.setQueryData(["recommendations"], context.previous);
      }
      setNotice("标记没保存上，再点一次试试。");
    },
  });

  const setPreferences = useMutation({
    mutationFn: (next: Preferences) => api.set_preferences(next),
    onMutate: async (next) => {
      setPrefError("");
      await queryClient.cancelQueries({ queryKey: ["recommendations"] });
      const previous = queryClient.getQueryData<Wall>(["recommendations"]);
      if (previous) {
        queryClient.setQueryData<Wall>(["recommendations"], {
          ...previous,
          preferences: next,
        });
      }
      return { previous };
    },
    onError: (_error, _args, context) => {
      if (context?.previous) {
        queryClient.setQueryData(["recommendations"], context.previous);
      }
      setPrefError("偏好没保存上，再点一次试试。");
    },
    onSuccess: (saved) => {
      const previous = queryClient.getQueryData<Wall>(["recommendations"]);
      if (previous) {
        queryClient.setQueryData<Wall>(["recommendations"], {
          ...previous,
          preferences: saved,
        });
      }
    },
  });

  // 忘掉一个自己加的名字（未选 chip 上的 ×，清打错的名字）。
  const forgetPreferenceName = useMutation({
    mutationFn: (args: { group: PrefGroup; name: string }) =>
      api.forget_preference_name(args),
    onMutate: async (args) => {
      setPrefError("");
      await queryClient.cancelQueries({ queryKey: ["recommendations"] });
      const previous = queryClient.getQueryData<Wall>(["recommendations"]);
      if (previous) {
        const prefs = previous.preferences;
        queryClient.setQueryData<Wall>(["recommendations"], {
          ...previous,
          preferences: {
            ...prefs,
            known: {
              ...prefs.known,
              [args.group]: prefs.known[args.group].filter(
                (entry) => entry !== args.name,
              ),
            },
          },
        });
      }
      return { previous };
    },
    onError: (_error, _args, context) => {
      if (context?.previous) {
        queryClient.setQueryData(["recommendations"], context.previous);
      }
      setPrefError("没删掉，再点一次试试。");
    },
    onSuccess: (saved) => {
      const previous = queryClient.getQueryData<Wall>(["recommendations"]);
      if (previous) {
        queryClient.setQueryData<Wall>(["recommendations"], {
          ...previous,
          preferences: saved,
        });
      }
    },
  });

  const items = wall.data?.items ?? [];
  const stats = wall.data?.stats ?? { total: 0, want: 0, read: 0, skipped: 0 };
  const prefs = wall.data?.preferences ?? EMPTY_PREFS;
  const characterPrefCount = prefs.dc.length + prefs.marvel.length;
  const artistPrefCount = prefs.artists.length;
  const seriesPrefCount = prefs.series.length;
  const prefCount = characterPrefCount + artistPrefCount + seriesPrefCount;
  useEffect(() => {
    if (guideChecked || !wall.data || !releases.data) return;
    setGuideChecked(true);
    let dismissed = false;
    try {
      dismissed = window.localStorage.getItem(ONBOARDING_KEY) === "1";
    } catch {
      /* storage denied: treat as not dismissed for this visit */
    }
    if (dismissed) return;
    const empty =
      wall.data.items.length === 0 && releases.data.items.length === 0;
    if (empty && prefCount === 0) setGuideOpen(true);
  }, [guideChecked, wall.data, releases.data, prefCount]);
  const selected = items.find((item) => item.id === selectedId) ?? null;

  const favoriteCharacters = useMemo(
    () => new Set([...prefs.dc, ...prefs.marvel]),
    [prefs],
  );
  const favoriteArtists = useMemo(() => new Set(prefs.artists), [prefs]);
  const favoriteSeries = useMemo(() => new Set(prefs.series), [prefs]);
  // Calendar badge counts what the user will actually see on open:
  // preferred entries (all entries when no preference set) inside the
  // default two-week FOC window. Closed and released books are no longer
  // in the calendar; starred open ones and unmarked next issues of marked
  // series are still included however far.
  const releasesVisibleCount = releases.data
    ? releases.data.items.filter(
        (item) =>
          (favoriteCharacters.size === 0 &&
          favoriteArtists.size === 0 &&
          favoriteSeries.size === 0
            ? true
            : (item.character !== null &&
                favoriteCharacters.has(item.character)) ||
              (item.artist_preference !== null &&
                favoriteArtists.has(item.artist_preference)) ||
              (item.series_preference !== null &&
                favoriteSeries.has(item.series_preference)) ||
              crossArtistHits(item, favoriteArtists).length > 0) &&
          inCalendarWindow(item, "foc"),
      ).length
    : 0;
  // 「已收藏」= 已确定购入（purchased）、不是想预定星标。
  const favoritesCount = releases.data
    ? releases.data.items.filter((item) => purchasedCount(item) > 0).length
    : 0;
  // Hit names, not just booleans: cards badge each hit by type and
  // name (「偏好角色 · 超人」 / 「偏好画师 · 示例画师」).
  const characterHits = (comic: Comic) =>
    comic.characters.filter((name) => favoriteCharacters.has(name));
  const artistHitName = (comic: Comic) =>
    comic.artist !== null && favoriteArtists.has(comic.artist)
      ? comic.artist
      : null;

  const wallArtists = useMemo(() => {
    const seen: string[] = [];
    for (const item of items) {
      if (item.artist && !seen.includes(item.artist)) seen.push(item.artist);
    }
    return seen;
  }, [items]);

  const latestDate = items[0]?.date;
  const heroItems = useMemo(
    () => items.filter((item) => item.date === latestDate),
    [items, latestDate],
  );
  const archiveItems = useMemo(
    () => items.filter((item) => item.date !== latestDate),
    [items, latestDate],
  );
  const wallFilterCount = filterCount(wallSel);
  const wallQueryText = wallQuery.trim().toLowerCase();
  const wallHasFilter =
    wallPrefOnly ||
    wallHighlight !== null ||
    wallFilterCount > 0 ||
    wallQueryText.length > 0;
  const filteredItems = useMemo(() => {
    const publishers = wallSel.publishers ?? [];
    const statuses = wallSel.statuses ?? [];
    const characters = wallSel.characters ?? [];
    const artists = wallSel.artists ?? [];
    return items.filter((item) => {
      if (wallQueryText.length > 0) {
        const hay = [
          item.title_zh,
          item.title_en,
          item.creators,
          item.characters.join(" "),
          item.artist ?? "",
          item.reason,
          item.synopsis,
          item.start_from,
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(wallQueryText)) return false;
      }
      if (publishers.length > 0 && !publishers.includes(item.publisher)) {
        return false;
      }
      if (statuses.length > 0 && !statuses.includes(item.status)) {
        return false;
      }
      if (
        wallHighlight !== null &&
        !(item.highlight_tags ?? []).includes(wallHighlight)
      ) {
        return false;
      }
      if (
        wallPrefOnly &&
        !item.characters.some((name) => favoriteCharacters.has(name)) &&
        !(item.artist !== null && favoriteArtists.has(item.artist))
      ) {
        return false;
      }
      if (characters.length > 0 || artists.length > 0) {
        const characterHit = item.characters.some((name) =>
          characters.includes(name),
        );
        const artistHit =
          item.artist !== null && artists.includes(item.artist);
        if (!characterHit && !artistHit) return false;
      }
      return true;
    });
  }, [items, wallSel, wallPrefOnly, wallHighlight, favoriteCharacters, favoriteArtists, wallQueryText]);

  const sortedItems = useMemo(() => {
    if (sortMode !== "buzz") return filteredItems;
    // Highest 讨论度 first; comics without buzz data go last.
    return [...filteredItems].sort(
      (a, b) => (b.buzz_score ?? -1) - (a.buzz_score ?? -1),
    );
  }, [filteredItems, sortMode]);

  const globalQueryText = globalQuery.trim().toLowerCase();
  useEffect(() => {
    setShowWeakSearch(false);
    setGlobalActiveIndex(-1);
  }, [globalQueryText]);
  const rememberSearch = (value: string) => {
    const cleaned = value.trim();
    if (!cleaned) return;
    setSearchHistory((previous) => {
      const next = [
        cleaned,
        ...previous.filter((entry) => entry !== cleaned),
      ].slice(0, 8);
      saveSearchHistory(next);
      return next;
    });
  };
  const searchShortcuts = Array.from(
    new Set([
      ...prefs.dc,
      ...prefs.marvel,
      ...prefs.artists,
      ...prefs.series,
    ]),
  ).slice(0, 8);
  const clearSearchHistory = () => {
    setSearchHistory([]);
    saveSearchHistory([]);
  };
  const globalGroups = useMemo(() => {
    if (!globalQueryText) return [];
    const groups: {
      label: string;
      total: number;
      hiddenWeak: number;
      hits: { key: string; label: string; note: string; onPick: () => void }[];
    }[] = [
      {
        label: "推荐墙",
        ...(() => {
          const found = rankSearchDetailed(
            globalQueryText,
            items,
            (item) => [
            item.title_zh,
            item.title_en,
            item.creators,
            item.characters.join(" "),
            item.artist,
            item.reason,
            item.synopsis,
            item.start_from,
            item.publisher,
          ], showWeakSearch);
          return {
            total: found.items.length,
            hiddenWeak: found.hiddenWeak,
            hits: found.items.slice(0, 4).map((item) => ({
              key: `wall-${item.id}`,
              label: item.title_zh,
              note: `${item.publisher} · ${item.title_en}`,
              onPick: () => {
                setSelectedId(item.id);
                openTab("wall");
                setGlobalQuery("");
              },
            })),
          };
        })(),
      },
      {
        label: "中城降价",
        ...(() => {
          const found = rankSearchDetailed(
            globalQueryText,
            deals.data?.deals ?? [],
            (deal) => [
            deal.title,
            deal.publisher_label,
          ], showWeakSearch);
          return {
            total: found.items.length,
            hiddenWeak: found.hiddenWeak,
            hits: found.items.slice(0, 4).map((deal) => ({
              key: `deal-${deal.id}`,
              label: deal.title,
              note: `${deal.publisher_label} · -${deal.discount_percent}%`,
              onPick: () => {
                openTab("deals");
                setGlobalQuery("");
              },
            })),
          };
        })(),
      },
      {
        label: "近期热炒",
        ...(() => {
          const found = rankSearchDetailed(
            globalQueryText,
            hot.data?.items ?? [],
            (comic) => [
            comic.title,
          ], showWeakSearch);
          return {
            total: found.items.length,
            hiddenWeak: found.hiddenWeak,
            hits: found.items.slice(0, 4).map((comic) => ({
              key: `hot-${comic.id}`,
              label: comic.title,
              note: "近期热炒 · 只展示",
              onPick: () => {
                openTab("hot");
                setGlobalQuery("");
              },
            })),
          };
        })(),
      },
      {
        label: "新刊",
        ...(() => {
          const found = rankSearchDetailed(
            globalQueryText,
            releases.data?.items ?? [],
            (item) => [
              item.title,
              item.publisher_label,
              item.character,
              item.series_preference,
              item.artist_preference,
              item.creators,
              item.note,
            ],
            showWeakSearch,
          );
          return {
            total: found.items.length,
            hiddenWeak: found.hiddenWeak,
            hits: found.items.slice(0, 4).map((item) => ({
              key: `release-${item.id}`,
              label: item.title,
              note: `${item.publisher_label} · ${item.release_date}`,
              onPick: () => {
                openTab(purchasedCount(item) > 0 ? "favorites" : "releases");
                setGlobalQuery("");
              },
            })),
          };
        })(),
      },
      {
        label: "已收藏",
        ...(() => {
          const found = rankSearchDetailed(
            globalQueryText,
            (releases.data?.items ?? []).filter((item) => purchasedCount(item) > 0),
            (item) => [
              item.title,
              item.publisher_label,
              item.character,
              item.series_preference,
              item.artist_preference,
              item.creators,
              item.note,
            ],
            showWeakSearch,
          );
          return {
            total: found.items.length,
            hiddenWeak: found.hiddenWeak,
            hits: found.items.slice(0, 4).map((item) => ({
              key: `fav-${item.id}`,
              label: item.title,
              note: `已收藏 · ${purchasedVariants(item).map((variant) => variant.name).join("、")}`,
              onPick: () => {
                openTab("favorites");
                setGlobalQuery("");
              },
            })),
          };
        })(),
      },
    ];
    return groups.filter((group) => group.total > 0);
  }, [
    globalQueryText,
    items,
    deals.data,
    hot.data,
    releases.data,
    openTab,
    showWeakSearch,
  ]);
  const globalHiddenWeak = globalGroups.reduce(
    (sum, group) => sum + group.hiddenWeak,
    0,
  );
  const globalFlatHits = globalGroups.flatMap((group) => group.hits);

  const headerWeekDue = releases.data
    ? releases.data.items.filter((item) => {
        const deadline = focDeadline(item.foc_date);
        return (
          deadline !== null &&
          !isPreorderClosed(item) &&
          daysBetween(todayLocal(), deadline) >= 0 &&
          daysBetween(todayLocal(), deadline) <= daysToSunday()
        );
      }).length
    : null;
  const headerMarked = releases.data
    ? releases.data.items.reduce((sum, item) => sum + preorderCount(item), 0)
    : null;
  const headerOrdered = releases.data
    ? releases.data.items.filter((item) => item.purchase_record?.stage === "ordered").length
    : null;
  const headerUnpaid = releases.data
    ? releases.data.items.filter((item) => (item.purchase_record?.unpaid_price ?? 0) > 0).length
    : null;

  const setStatusMutate = setStatus.mutate;
  const toggleStatus = useCallback(
    (comic: Comic, target: "want" | "read" | "skip") => {
      setStatusMutate({
        id: comic.id,
        status: comic.status === target ? "none" : target,
      });
    },
    [setStatusMutate],
  );

  // 选过的名字登记进 known：取消选择后 chip 还留着，再点恢复，
  // 自己输入的名字不会一点就消失。
  const withKnown = (group: PrefGroup, name: string): Preferences["known"] =>
    prefs.known[group].includes(name)
      ? prefs.known
      : { ...prefs.known, [group]: [...prefs.known[group], name] };

  const togglePreference = (group: PrefGroup, name: string) => {
    const current = prefs[group];
    const nextList = current.includes(name)
      ? current.filter((entry) => entry !== name)
      : [...current, name];
    setPreferences.mutate({
      ...prefs,
      [group]: nextList,
      known: withKnown(group, name),
    });
  };

  const addCustomPreference = (group: PrefGroup, name: string) => {
    setCustomNames((prev) => ({
      ...prev,
      [group]: prev[group].includes(name)
        ? prev[group]
        : [...prev[group], name],
    }));
    if (!prefs[group].includes(name)) {
      setPreferences.mutate({
        ...prefs,
        [group]: [...prefs[group], name],
        known: withKnown(group, name),
      });
    }
  };

  const forgetPreference = (group: PrefGroup, name: string) => {
    setCustomNames((prev) => ({
      ...prev,
      [group]: prev[group].filter((entry) => entry !== name),
    }));
    forgetPreferenceName.mutate({ group, name });
  };

  // DSH 模式：顶栏「刷新」只重读已经保存的数据（作废本地缓存，
  // 重拉当前/后台查询）。它不生成 原版 式待办，也不擅自触发 AI 调研；
  // 每日 08:22 推荐 / 09:15 窗口与升值 / 周四 14:32 周报由已接的
  // DSH 定时任务负责。
  const handleRefresh = async () => {
    if (refreshing || setStatus.isPending || setPreferences.isPending) return;
    setRefreshing(true);
    setRefreshNotice("");
    window.clearTimeout(refreshTimer.current);
    clearCache();
    try {
      await queryClient.invalidateQueries();
      await queryClient.refetchQueries({ type: "active" });
      setRefreshNotice("已重新读取保存的数据 · AI 调研按 DSH 定时任务自动跑");
    } catch {
      setRefreshNotice("重新加载失败，再试一次");
    } finally {
      setRefreshing(false);
      refreshTimer.current = window.setTimeout(() => setRefreshNotice(""), 4000);
    }
  };

  // 导出书单：纯浏览器生成 Markdown（不上传、不写库）。
  const exportWallMarkdown = () => {
    const lines = [
      `# 漫画推荐墙书单 · ${todayLocal()}`,
      "",
      `共 ${items.length} 本推荐（DC ${items.filter((x) => x.publisher === "DC").length} / Marvel ${items.filter((x) => x.publisher === "Marvel").length}）`,
      "",
    ];
    for (const comic of items) {
      lines.push(`## 《${comic.title_zh}》${comic.title_en}`);
      lines.push(`- 推荐日：${comic.date} · ${comic.publisher} · ${comic.creators}`);
      lines.push(`- 我的标记：${({ want: "想看", read: "看过", skip: "不感兴趣", none: "未标记" } as const)[comic.status] ?? "未标记"}`);
      lines.push(`- 角色：${comic.characters.join("、") || "—"} · 画师：${comic.artist ?? "—"}${comic.art_style ? ` · 画风：${comic.art_style}` : ""}`);
      lines.push(`- 推荐理由：${comic.reason}`);
      lines.push(`- 从哪读起：${comic.start_from}`);
      lines.push(`- 简介：${comic.synopsis}`);
      if (comic.buzz_score !== null) lines.push(`- 讨论度：${comic.buzz_score}${comic.buzz_label ? `（${comic.buzz_label}）` : ""}`);
      lines.push("");
    }
    const blob = new Blob([lines.join("\n")], { type: "text/markdown;charset=utf-8" });
    const href = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = href;
    link.download = `manhua-wall-${todayLocal()}.md`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(href);
    setRefreshNotice("已导出书单 Markdown");
    window.clearTimeout(refreshTimer.current);
    refreshTimer.current = window.setTimeout(() => setRefreshNotice(""), 3000);
  };

  // 导出全部数据 JSON：按需现拉五个只读列表，不写库、不调用 AI。
  const exportAllJson = async () => {
    setRefreshNotice("正在整理全部数据…");
    try {
      const [recs, dl, ht, rel, keys] = await Promise.all([
        api.list_recommendations({}),
        api.list_midtown_deals({}),
        api.list_hot_comics({}),
        api.list_releases({}),
        api.list_series_key_issues({}),
      ]);
      const payload = {
        exported_at: new Date().toISOString(),
        recommendations: recs,
        midtown_deals: dl,
        hot_comics: ht,
        releases: rel,
        series_key_issues: keys,
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], {
        type: "application/json;charset=utf-8",
      });
      const href = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = href;
      link.download = `manhua-wall-all-${todayLocal()}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(href);
      setRefreshNotice("已导出全部数据 JSON");
    } catch {
      setRefreshNotice("导出失败：有数据没拉到，再试一次。");
    }
    window.clearTimeout(refreshTimer.current);
    refreshTimer.current = window.setTimeout(() => setRefreshNotice(""), 3000);
  };

  const cardProps = (comic: Comic) => ({
    comic,
    characterHits: characterHits(comic),
    artistHitName: artistHitName(comic),
    onOpen: setSelectedId,
    onToggle: toggleStatus,
  });

  return (
    <div className="comic-app min-h-dvh-safe bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />

      <main className="@container mx-auto w-full max-w-[1120px] px-4 pb-12 sm:px-6 lg:px-8">
        {/* DSH 桌面工作区式页头：标题/统计在左，视图操作在右；不再用
            原版 的手机窄栏 + 四个大胶囊。 */}
        <section
          aria-label="统计"
          className="comic-masthead flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-[var(--line)] pt-3 pb-2"
        >
          <div className="min-w-0">
            <div className="flex items-baseline gap-1.5">
              <h1 className="font-display text-xl leading-none">漫画推荐墙</h1>
              <span
                className="text-[10px] leading-none text-[var(--dim)] tabular-nums"
                title="漫画推荐墙插件版本"
              >
                v1.24.0
              </span>
            </div>
            <p className="mt-1 text-xs whitespace-nowrap text-[var(--dim)] tabular-nums">
              已推荐{" "}
              <span className="font-bold text-[var(--text)]">
                {wall.isPending ? "—" : stats.total}
              </span>
              {" · 想看 "}
              <span className="font-bold text-[var(--text)]">
                {wall.isPending ? "—" : stats.want}
              </span>
              {" · 看过 "}
              <span className="font-bold text-[var(--text)]">
                {wall.isPending ? "—" : stats.read}
              </span>
              {stats.skipped > 0 && (
                <>
                  {" · 不感兴趣 "}
                  <span className="font-bold text-[var(--text)]">
                    {stats.skipped}
                  </span>
                </>
              )}
            </p>
          </div>
          <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              aria-expanded={headerMoreOpen}
              aria-controls="header-more-actions"
              onClick={() => {
                if (headerMoreOpen) {
                  setHeaderMoreOpen(false);
                  setAiPanelOpen(false);
                } else {
                  setHeaderMoreOpen(true);
                }
              }}
              className="flex min-h-11 shrink-0 items-center justify-center rounded-lg border border-[var(--line)] bg-[var(--chip)] px-2.5 text-xs font-bold whitespace-nowrap"
            >
              {headerMoreOpen ? "收起更多" : "更多"}
            </button>
            <div
              id="header-more-actions"
              hidden={!headerMoreOpen}
              className="flex flex-wrap items-center justify-end gap-2"
            >
            <button
              type="button"
              onClick={() => void handleRefresh()}
              disabled={
                refreshing || setStatus.isPending || setPreferences.isPending
              }
              aria-busy={refreshing}
              aria-label="刷新数据：只重新读取已保存的数据，不发起 AI 调研"
              title="只重新读取已保存的数据；AI 调研由 DSH 定时任务执行"
              className="flex min-h-11 shrink-0 items-center justify-center gap-1 rounded-lg border border-[var(--line)] bg-transparent px-2.5 text-xs font-bold whitespace-nowrap disabled:opacity-60"
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
                className={`h-4 w-4 ${refreshing ? "motion-safe:animate-spin" : ""}`}
              >
                <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
                <path d="M21 3v5h-5" />
                <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
                <path d="M8 16H3v5" />
              </svg>
              <span>刷新数据</span>
            </button>
            <button
              type="button"
              onClick={theme.cycle}
              aria-label={`外观：${THEME_LABELS[theme.mode]}；点击切换自动、白天、黑夜`}
              title="切换外观：自动 / 白天 / 黑夜"
              className="flex min-h-11 shrink-0 items-center justify-center rounded-lg border border-[var(--line)] bg-transparent px-2.5 text-xs font-bold whitespace-nowrap"
            >
              外观：{THEME_LABELS[theme.mode]}
            </button>
            <button
              type="button"
              onClick={() => setPrefsOpen(true)}
              aria-label={`打开我的偏好，选喜欢的角色、画师和系列。已选偏好角色 ${characterPrefCount} 个、偏好画师 ${artistPrefCount} 个、偏好系列 ${seriesPrefCount} 个`}
              className="flex min-h-11 shrink-0 items-center gap-1.5 rounded-lg border border-[var(--line)] bg-transparent px-2.5 text-xs font-bold whitespace-nowrap tabular-nums"
            >
              我的偏好
              {prefCount > 0 && (
                <>
                  <span
                    className="inline-flex items-center gap-0.5"
                    style={{ color: PREF_META.character.color }}
                  >
                    <PrefTypeIcon type="character" className="h-4 w-4" />
                    {characterPrefCount}
                  </span>
                  <span
                    className="inline-flex items-center gap-0.5"
                    style={{ color: PREF_META.artist.color }}
                  >
                    <PrefTypeIcon type="artist" className="h-4 w-4" />
                    {artistPrefCount}
                  </span>
                  <span
                    className="inline-flex items-center gap-0.5"
                    style={{ color: PREF_META.series.color }}
                  >
                    <PrefTypeIcon type="series" className="h-4 w-4" />
                    {seriesPrefCount}
                  </span>
                </>
              )}
            </button>
            <button
              type="button"
              onClick={() => setAiPanelOpen((value) => !value)}
              aria-expanded={aiPanelOpen}
              aria-label="打开或收起 AI 调度与费用"
              className="flex min-h-11 shrink-0 items-center justify-center rounded-lg border border-[var(--line)] bg-transparent px-2.5 text-xs font-bold whitespace-nowrap"
            >
              AI 调度与费用
            </button>
            <button
              type="button"
              onClick={() => setCapabilityOpen(true)}
              className="flex min-h-11 shrink-0 items-center justify-center rounded-lg border border-[var(--line)] bg-transparent px-2.5 text-xs font-bold whitespace-nowrap"
            >
              能力说明
            </button>
            </div>
          </div>
        </section>
        {headerMoreOpen && aiPanelOpen && (
          <div className="mt-2">
            <AiSchedulePanel />
          </div>
        )}
        <div
          hidden={!headerMoreOpen}
          className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-2 text-xs leading-relaxed text-[var(--dim)]"
        >
          <p>
            DSH 自动任务（以实际调度为准）：每天 08:22 推荐 · 09:15 窗口/讨论度/升值 · 周四 14:32 周报
          </p>
          <button
            type="button"
            onClick={exportWallMarkdown}
            aria-label="把当前推荐墙书单导出为 Markdown 文件"
            className="ml-auto min-h-9 shrink-0 rounded-lg border border-[var(--line)] px-2 text-xs font-bold whitespace-nowrap text-[var(--text)]"
          >
            导出书单 .md
          </button>
          <button
            type="button"
            onClick={() => void exportAllJson()}
            aria-label="导出全部数据为 JSON 文件"
            className="min-h-9 shrink-0 rounded-lg border border-[var(--line)] px-2 text-xs font-bold whitespace-nowrap text-[var(--text)]"
          >
            导出全部 JSON
          </button>
        </div>

        <div className="mt-2">
          <input
            type="search"
            value={globalQuery}
            onChange={(event) => setGlobalQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown" && globalFlatHits.length > 0) {
                event.preventDefault();
                setGlobalActiveIndex((index) =>
                  index < 0
                    ? 0
                    : Math.min(globalFlatHits.length - 1, index + 1),
                );
              } else if (
                event.key === "ArrowUp" &&
                globalFlatHits.length > 0
              ) {
                event.preventDefault();
                setGlobalActiveIndex((index) =>
                  index <= 0 ? globalFlatHits.length - 1 : index - 1,
                );
              } else if (event.key === "Enter") {
                const pick =
                  globalFlatHits[globalActiveIndex] ?? globalFlatHits[0];
                if (pick) {
                  event.preventDefault();
                  rememberSearch(globalQuery);
                  pick.onPick();
                }
              } else if (event.key === "Escape") {
                setGlobalQuery("");
                setGlobalActiveIndex(-1);
              }
            }}
            placeholder="五页全局搜索：推荐墙 / 中城 / 热炒 / 新刊 / 已收藏"
            aria-label="五页全局搜索"
            aria-controls="global-search-results"
            aria-activedescendant={
              globalActiveIndex >= 0 && globalFlatHits[globalActiveIndex]
                ? `global-search-hit-${globalFlatHits[globalActiveIndex].key}`
                : undefined
            }
            className="min-h-11 w-full rounded-lg border border-[var(--line)] bg-[var(--chip)] px-3 text-sm outline-none focus-visible:border-[var(--text)]"
          />
          {globalQueryText.length === 0 &&
            (searchHistory.length > 0 || searchShortcuts.length > 0) && (
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-[var(--dim)]">
                {searchHistory.length > 0 && (
                  <>
                    <span className="font-bold">最近搜索</span>
                    {searchHistory.map((term) => (
                      <button
                        key={`history-${term}`}
                        type="button"
                        onClick={() => setGlobalQuery(term)}
                        className="min-h-8 rounded-full border border-[var(--line)] bg-[var(--chip)] px-2.5 text-xs font-bold text-[var(--text)]"
                      >
                        {term}
                      </button>
                    ))}
                    <button
                      type="button"
                      onClick={clearSearchHistory}
                      className="min-h-8 underline underline-offset-2"
                    >
                      清除历史
                    </button>
                  </>
                )}
                {searchShortcuts.length > 0 && (
                  <>
                    <span className="ml-1 font-bold">快捷搜索</span>
                    {searchShortcuts.map((term) => (
                      <button
                        key={`shortcut-${term}`}
                        type="button"
                        onClick={() => setGlobalQuery(term)}
                        className="min-h-8 rounded-full border border-dashed border-[var(--line)] bg-[var(--chip)] px-2.5 text-xs font-bold text-[var(--text)]"
                      >
                        {term}
                      </button>
                    ))}
                  </>
                )}
              </div>
            )}
          {globalQueryText.length > 0 && (
            <div
              id="global-search-results"
              role="region"
              aria-label="全局搜索结果"
              className="mt-2 rounded-xl border border-[var(--line)] bg-[var(--surface)] p-3"
            >
              {globalHiddenWeak > 0 && (
                <p
                  role="status"
                  className="mb-2 flex flex-wrap items-center gap-1 text-xs leading-relaxed text-[var(--dim)]"
                >
                  强命中优先，已隐藏 {globalHiddenWeak} 条弱匹配（英文单单词子序列）。
                  <button
                    type="button"
                    onClick={() => setShowWeakSearch(true)}
                    className="min-h-9 rounded-full border border-[var(--line)] bg-[var(--chip)] px-2.5 text-xs font-bold text-[var(--text)]"
                  >
                    仍然显示更多
                  </button>
                </p>
              )}
              {showWeakSearch && (
                <p className="mb-2 flex flex-wrap items-center gap-1 text-xs text-[var(--dim)]">
                  已显示弱匹配。
                  <button
                    type="button"
                    onClick={() => setShowWeakSearch(false)}
                    className="min-h-9 rounded-full border border-[var(--line)] bg-[var(--chip)] px-2.5 text-xs font-bold text-[var(--text)]"
                  >
                    只显示强匹配
                  </button>
                </p>
              )}
              {globalGroups.length === 0 ? (
                <p className="text-sm text-[var(--dim)]">五页里都没有找到「{globalQuery.trim()}」。</p>
              ) : (
                <div className="grid gap-3 sm:grid-cols-2">
                  {globalGroups.map((group) => (
                    <section key={group.label} aria-label={`${group.label}搜索结果 ${group.total} 条`}>
                      <h2 className="text-xs font-black text-[var(--text)]">
                        {group.label}
                        <span className="ml-1 font-normal text-[var(--dim)]">
                          共 {group.total} 条{group.total > group.hits.length ? `（显示前 ${group.hits.length} 条）` : ""}
                        </span>
                      </h2>
                      <div className="mt-1 flex flex-col gap-1">
                        {group.hits.map((hitItem) => {
                          const flatIndex = globalFlatHits.findIndex(
                            (hit) => hit.key === hitItem.key,
                          );
                          const active = flatIndex === globalActiveIndex;
                          return (
                            <button
                              key={hitItem.key}
                              id={`global-search-hit-${hitItem.key}`}
                              type="button"
                              aria-current={active ? "true" : undefined}
                              onMouseEnter={() => setGlobalActiveIndex(flatIndex)}
                              onClick={() => {
                                rememberSearch(globalQuery);
                                hitItem.onPick();
                              }}
                              className={`flex min-h-11 w-full flex-col items-start justify-center rounded-lg border bg-[var(--bg)] px-2.5 py-1 text-left hover:border-[var(--text)] ${
                                active
                                  ? "border-[var(--text)] ring-2 ring-[var(--accent)]"
                                  : "border-[var(--line)]"
                              }`}
                            >
                              <span className="w-full truncate text-sm font-bold">
                                <HighlightSearchText
                                  text={hitItem.label}
                                  query={globalQuery}
                                />
                              </span>
                              <span className="w-full truncate text-xs text-[var(--dim)]">
                                <HighlightSearchText
                                  text={hitItem.note}
                                  query={globalQuery}
                                />
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </section>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        <div
          role="group"
          aria-label={`本周处理：本周截止 ${headerWeekDue ?? "未知"}，已标想订 ${headerMarked ?? "未知"}，预定中 ${headerOrdered ?? "未知"}，待付 ${headerUnpaid ?? "未知"}`}
          className="comic-caption flex flex-wrap items-center gap-x-1.5 gap-y-0.5 pt-2 text-xs text-[var(--dim)] tabular-nums sm:text-[13px]"
        >
          <span className="font-black text-[var(--text)]">本周处理</span>
          <button type="button" onClick={() => openTab("releases")} className="min-h-8 underline underline-offset-2">
            本周截止 {headerWeekDue ?? "—"} 本
          </button>
          <span aria-hidden="true">·</span>
          <button type="button" onClick={() => openTab("releases")} className="min-h-8 underline underline-offset-2">
            已标想订 {headerMarked ?? "—"} 个
          </button>
          <span aria-hidden="true">·</span>
          <button type="button" onClick={() => openTab("favorites")} className="min-h-8 underline underline-offset-2">
            预定中 {headerOrdered ?? "—"}
          </button>
          <span aria-hidden="true">·</span>
          <button type="button" onClick={() => openTab("favorites")} className="min-h-8 underline underline-offset-2">
            待付 {headerUnpaid ?? "—"}
          </button>
        </div>

        {/* 5 top tabs：参考包把「已收藏」放回一级入口；日历和收藏仍共用 releases 数据。 */}
        <div
          role="tablist"
          aria-label="切换推荐墙、中城降价、近期热炒、新刊和已收藏"
          className="mt-1 flex items-stretch border-b border-[var(--line)]"
        >
          <TabButton
            label="推荐墙"
            active={tab === "wall"}
            onClick={() => openTab("wall")}
          />
          <TabButton
            label="中城降价"
            count={deals.data?.stats.active}
            active={tab === "deals"}
            onPointerDown={prefetchDeals}
            onClick={() => openTab("deals")}
          />
          <TabButton
            label="近期热炒"
            count={hot.data?.stats.total}
            active={tab === "hot"}
            onPointerDown={prefetchHot}
            onClick={() => openTab("hot")}
          />
          <TabButton
            label="新刊日历"
            count={releasesVisibleCount}
            active={tab === "releases"}
            onPointerDown={prefetchReleases}
            onClick={() => openTab("releases")}
          />
          <TabButton
            label="已收藏"
            count={favoritesCount}
            active={tab === "favorites"}
            onPointerDown={prefetchReleases}
            onClick={() => openTab("favorites")}
          />
        </div>

        {refreshNotice && (
          <p
            role="status"
            className="fixed bottom-safe-offset-6 left-1/2 z-50 w-max max-w-[calc(100vw-2rem)] -translate-x-1/2 rounded-2xl bg-[var(--accent)] px-4 py-2 text-center text-sm font-bold text-[var(--on-accent)] shadow-lg"
          >
            {refreshNotice}
          </p>
        )}

        {visited.has("releases") && (
          <div hidden={tab !== "releases"}>
            <ReleaseCalendar
              data={releases.data}
              loading={releases.isPending}
              error={releases.data ? null : releases.error}
              onRetry={retryReleases}
              onOpenPrefs={() => setPrefsOpen(true)}
              favoriteCharacters={favoriteCharacters}
              favoriteArtists={favoriteArtists}
              favoriteSeries={favoriteSeries}
            />
          </div>
        )}
        {visited.has("favorites") && (
          <div hidden={tab !== "favorites"}>
            <FavoritesView
              data={releases.data}
              loading={releases.isPending}
              error={releases.data ? null : releases.error}
              onRetry={retryReleases}
              onOpenCalendar={openCalendarTab}
              favoriteArtists={favoriteArtists}
            />
          </div>
        )}
        {visited.has("hot") && (
          <div hidden={tab !== "hot"}>
            <HotComics
              data={hot.data}
              loading={hot.isPending}
              error={hot.data ? null : hot.error}
              onRetry={retryHot}
              series={prefs.series}
              onOpenSeries={setKeySeries}
              onOpenPrefs={() => setPrefsOpen(true)}
            />
          </div>
        )}
        {visited.has("deals") && (
          <div hidden={tab !== "deals"}>
            <MidtownDeals
              data={deals.data}
              loading={deals.isPending}
              error={deals.data ? null : deals.error}
              onRetry={retryDeals}
              favoriteCharacters={favoriteCharacters}
              favoriteArtists={favoriteArtists}
              favoriteSeries={favoriteSeries}
            />
          </div>
        )}
        <div hidden={tab !== "wall"}>
        <div className="flex flex-wrap items-center gap-2 pt-3">
          <div className="relative w-full sm:max-w-md">
            <svg
              aria-hidden="true"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.4"
              strokeLinecap="round"
              className="pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-[var(--dim)]"
            >
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.8-3.8" />
            </svg>
            <input
              ref={wallSearchRef}
              type="search"
              value={wallQuery}
              onChange={(event) => setWallQuery(event.target.value)}
              placeholder="搜索推荐墙：书名 / 角色 / 创作者（按 /）"
              aria-label="搜索推荐墙"
              className="min-h-11 w-full rounded-lg border border-[var(--line)] bg-[var(--chip)] pr-9 pl-9 text-sm outline-none focus-visible:border-[var(--text)]"
            />
            {wallQuery && (
              <button
                type="button"
                onClick={() => setWallQuery("")}
                aria-label="清空推荐墙搜索"
                className="absolute top-1/2 right-1 flex h-11 w-9 -translate-y-1/2 items-center justify-center text-lg font-bold text-[var(--dim)]"
              >
                ×
              </button>
            )}
          </div>
          <span className="text-xs text-[var(--dim)]">
            / 搜索 · Esc 清空
          </span>
        </div>
        {/* Main filter buttons only; the multi-select lives in the
            filter sheet so the top stays uncrowded. */}
        <nav
          aria-label="推荐墙筛选和排序"
          className="flex flex-wrap items-center gap-2 py-2"
        >
          <button
            type="button"
            aria-pressed={!wallHasFilter}
            onClick={() => {
              setWallSel({});
              setWallPrefOnly(false);
              setWallHighlight(null);
              setWallQuery("");
            }}
            className={`min-h-11 shrink-0 rounded-full border border-[var(--ink)] px-3.5 text-[13px] font-bold whitespace-nowrap transition-colors ${
              !wallHasFilter
                ? "bg-[var(--accent)] text-[var(--on-accent)]"
                : "bg-[var(--chip)] text-[var(--text)]"
            }`}
          >
            全部
          </button>
          <button
            type="button"
            aria-pressed={wallPrefOnly}
            aria-label="只看命中偏好角色或偏好画师的书（不是打开偏好设置）"
            onClick={() => setWallPrefOnly((value) => !value)}
            className={`min-h-11 shrink-0 rounded-full border border-[var(--ink)] px-3.5 text-[13px] font-bold whitespace-nowrap transition-colors ${
              wallPrefOnly
                ? "bg-[var(--accent)] text-[var(--on-accent)]"
                : "bg-[var(--chip)] text-[var(--text)]"
            }`}
          >
            只看命中
          </button>
          {(["故事好", "画得好", "点子新"] as const).map((tag) => (
            <button
              key={tag}
              type="button"
              aria-pressed={wallHighlight === tag}
              aria-label={`只看亮点标签：${tag}`}
              onClick={() =>
                setWallHighlight((value) => (value === tag ? null : tag))
              }
              className={`min-h-11 shrink-0 rounded-full border border-[var(--ink)] px-3.5 text-[13px] font-bold whitespace-nowrap transition-colors ${
                wallHighlight === tag
                  ? "bg-[var(--accent)] text-[var(--on-accent)]"
                  : "bg-[var(--chip)] text-[var(--text)]"
              }`}
            >
              {tag}
            </button>
          ))}
          <FilterButton
            count={wallFilterCount}
            onOpen={() => setWallFilterOpen(true)}
            onClear={() => setWallSel({})}
          />
          <span
            role="group"
            aria-label="排序方式"
            className="ml-auto flex shrink-0 overflow-hidden rounded-full border border-[var(--ink)]"
          >
            {(
              [
                { key: "latest", label: "最新" },
                { key: "buzz", label: "讨论度" },
              ] as { key: SortMode; label: string }[]
            ).map(({ key, label }) => (
              <button
                key={key}
                type="button"
                aria-pressed={sortMode === key}
                aria-label={
                  key === "buzz" ? "按讨论度从高到低排序" : "按最新推荐排序"
                }
                onClick={() => setSortMode(key)}
                className={`min-h-11 px-3 text-[13px] font-bold whitespace-nowrap transition-colors ${
                  sortMode === key
                    ? "bg-[var(--accent)] text-[var(--on-accent)]"
                    : "bg-[var(--chip)]"
                }`}
              >
                {label}
              </button>
            ))}
          </span>
        </nav>

        {notice && (
          <p
            role="status"
            className="pointer-events-none fixed bottom-24 left-1/2 z-[80] w-max max-w-[calc(100vw-2rem)] -translate-x-1/2 rounded-2xl bg-[var(--marvel)] px-4 py-2 text-center text-sm font-bold text-white shadow-lg"
          >
            {notice}
          </p>
        )}

        {wall.isPending ? (
          <section aria-label="最新一期">
            <p role="status" className="sr-only">
              正在把封面挂上墙…
            </p>
            <SectionHeading title="最新一期" />
            <div aria-hidden="true" className="grid w-full max-w-[640px] grid-cols-1 gap-3 @xl:grid-cols-2 sm:gap-4">
              {[0, 1].map((slot) => (
                <div key={slot}>
                  <div className="aspect-[480/738] w-full rounded-xl border border-[var(--line)] bg-[var(--surface)] motion-safe:animate-pulse" />
                  <div className="mt-2.5 h-11 w-3/4 rounded-md bg-[var(--surface)] motion-safe:animate-pulse" />
                  <div className="mt-1 h-5 w-1/2 rounded-md bg-[var(--surface)] motion-safe:animate-pulse" />
                  <div className="mt-2.5 flex gap-2">
                    <div className="h-11 flex-1 rounded-full bg-[var(--surface)] motion-safe:animate-pulse" />
                    <div className="h-11 flex-1 rounded-full bg-[var(--surface)] motion-safe:animate-pulse" />
                  </div>
                </div>
              ))}
            </div>
          </section>
        ) : wall.error && items.length === 0 ? (
          <div className="py-16 text-center">
            <p className="text-sm text-[var(--dim)]">墙没加载出来。</p>
            <button
              type="button"
              onClick={() => wall.refetch()}
              className="mt-4 min-h-11 rounded-full border border-[var(--ink)] bg-[var(--chip)] px-5 text-sm font-bold"
            >
              重新加载
            </button>
          </div>
        ) : items.length === 0 ? (
          <div className="py-16 text-center">
            <p className="text-sm text-[var(--dim)]">
              墙上还没有漫画；在对话里说「帮我更新漫画墙」让 DSH 助手补上第一期。
            </p>
            <div className="mt-4 flex flex-wrap justify-center gap-2">
              <button
                type="button"
                onClick={() => setPrefsOpen(true)}
                className="min-h-11 rounded-full border border-[var(--ink)] bg-[var(--chip)] px-5 text-sm font-bold"
              >
                打开我的偏好
              </button>
              <button
                type="button"
                onClick={() => void handleRefresh()}
                className="min-h-11 rounded-full border border-[var(--line)] px-5 text-sm font-bold"
              >
                刷新本地数据
              </button>
            </div>
          </div>
        ) : !wallHasFilter && sortMode === "latest" ? (
          <>
            <section aria-label="最新一期">
              <SectionHeading
                title="最新一期"
                aside={latestDate ? formatDateFull(latestDate) : undefined}
              />
              {/* On a desktop main panel the full 640px width made the two
                  covers ~450px tall and pushed 想看/看过 below the fold.
                  Cap the hero rails at 520px (same 480/738 ratio) so the
                  primary mark buttons stay visible on first paint. */}
              <div className="grid w-full max-w-[640px] grid-cols-1 gap-3 @xl:grid-cols-2 sm:gap-4">
                {heroItems.map((comic) => (
                  <ComicCard key={comic.id} size="hero" {...cardProps(comic)} />
                ))}
              </div>
            </section>

            {archiveItems.length > 0 && (
              <section aria-label="往期推荐" className="mt-8">
                <SectionHeading title="往期" aside={`共 ${archiveItems.length} 部`} />
                <div className="grid grid-cols-2 gap-3 @xl:grid-cols-4 sm:gap-4">
                  {archiveItems.map((comic) => (
                    <ComicCard key={comic.id} size="small" {...cardProps(comic)} />
                  ))}
                </div>
              </section>
            )}
          </>
        ) : sortedItems.length === 0 ? (
          <div className="py-16 text-center">
            <p className="text-sm text-[var(--dim)]">
              {wallPrefOnly && prefCount === 0
                ? "还没选偏好。点上面「我的偏好」，选几个喜欢的角色、画师或系列，他们的书会出现在这里。"
                : "没有符合现在筛选的书。"}
            </p>
            <button
              type="button"
              onClick={() => {
                setWallSel({});
                setWallPrefOnly(false);
                setWallQuery("");
              }}
              className="mt-4 min-h-11 rounded-full border border-[var(--ink)] bg-[var(--chip)] px-5 text-sm font-bold"
            >
              清除筛选，看全部
            </button>
          </div>
        ) : (
          <section aria-label="筛选结果">
            <div className="grid grid-cols-2 gap-3 @xl:grid-cols-3 @4xl:grid-cols-4 sm:gap-4">
              {sortedItems.map((comic) => (
                <ComicCard key={comic.id} size="medium" {...cardProps(comic)} />
              ))}
            </div>
          </section>
        )}
        </div>
        <TokenEstimateFooter />
      </main>

      <BackToTop tab={tab} />

      {selected && (
        <ComicDetail
          comic={selected}
          favoriteCharacters={favoriteCharacters}
          artistLiked={
            selected.artist !== null && favoriteArtists.has(selected.artist)
          }
          onClose={() => setSelectedId(null)}
          onToggle={toggleStatus}
          onToggleArtist={(artist) => togglePreference("artists", artist)}
        />
      )}

      {wallFilterOpen && (
        <FilterSheet
          title="筛选推荐墙"
          groups={[
            {
              key: "publishers",
              title: "出版社",
              options: [
                { value: "DC", label: "DC" },
                { value: "Marvel", label: "Marvel" },
              ],
            },
            {
              key: "statuses",
              title: "我的标记",
              options: [
                { value: "want", label: "想看" },
                { value: "read", label: "看过" },
                { value: "skip", label: "不感兴趣" },
              ],
            },
            {
              key: "characters",
              title: "角色偏好",
              type: "character",
              options: [...favoriteCharacters].map((name) => ({
                value: name,
                label: name,
              })),
              emptyHint:
                "还没选偏好角色。关掉这里，点上面「我的偏好」先选几个。",
            },
            {
              key: "artists",
              title: "画师偏好",
              type: "artist",
              options: [...favoriteArtists].map((name) => ({
                value: name,
                label: name,
              })),
              emptyHint:
                "还没选偏好画师。关掉这里，点上面「我的偏好」先选几个。",
            },
          ]}
          selection={wallSel}
          onApply={setWallSel}
          onClose={() => setWallFilterOpen(false)}
        />
      )}

      {prefsOpen && (
        <PreferenceSheet
          prefs={prefs}
          wallArtists={wallArtists}
          customNames={customNames}
          error={prefError}
          loading={wall.isPending}
          themeMode={theme.mode}
          onThemeChange={theme.setMode}
          onClose={() => setPrefsOpen(false)}
          onToggle={togglePreference}
          onAddCustom={addCustomPreference}
          onForget={forgetPreference}
          onOpenSeries={(name) => {
            setPrefsOpen(false);
            setKeySeries(name);
          }}
        />
      )}

      {guideOpen && (
        <OnboardingGuide
          onClose={() => setGuideOpen(false)}
          onOpenPreferences={() => {
            setGuideOpen(false);
            setPrefsOpen(true);
          }}
          onOpenFavorites={() => {
            dismissOnboarding();
            setGuideOpen(false);
            openTab("favorites");
          }}
        />
      )}

      {capabilityOpen && (
        <CapabilitySheet onClose={() => setCapabilityOpen(false)} />
      )}

      {keySeries !== null && (
        <SeriesKeySheet series={keySeries} onClose={() => setKeySeries(null)} />
      )}
    </div>
  );
}

// Floating back-to-top for the long lists: appears once the user is
// more than one screen down, smooth-scrolls back (instant under
// prefers-reduced-motion). Sits above the shell's bottom bar via
// bottom-safe-offset, under the detail/preference sheets (z-50) so it
// never floats over a modal. The page scrolls inside the SDK root
// element, not the window, so listen in the capture phase and track
// whichever full-height element is actually scrolling (chip rails and
// sheets are excluded by height / dialog checks).
function BackToTop({ tab }: { tab: string }) {
  const [visible, setVisible] = useState(false);
  const scrollerRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    let ticking = false;
    let pending: EventTarget | null = null;
    const pageScroller = (target: EventTarget | null): HTMLElement | null => {
      if (!(target instanceof HTMLElement)) return null;
      if (target === document.documentElement || target === document.body) {
        return null;
      }
      if (target.closest('[role="dialog"]')) return null;
      if (target.clientHeight < window.innerHeight * 0.8) return null;
      if (target.scrollHeight <= target.clientHeight) return null;
      return target;
    };
    const update = () => {
      ticking = false;
      const el = pageScroller(pending) ?? scrollerRef.current;
      pending = null;
      if (el) {
        scrollerRef.current = el;
        setVisible(el.scrollTop > el.clientHeight);
      } else {
        setVisible(window.scrollY > window.innerHeight);
      }
    };
    const onScroll = (event: Event) => {
      pending = event.target;
      if (!ticking) {
        ticking = true;
        window.requestAnimationFrame(update);
      }
    };
    // Re-check on mount / tab switch: the new list may be shorter than
    // the scroll position the old one left behind.
    scrollerRef.current =
      pageScroller(document.querySelector(".hatch-space-root")) ??
      scrollerRef.current;
    update();
    document.addEventListener("scroll", onScroll, {
      capture: true,
      passive: true,
    });
    window.addEventListener("resize", onScroll);
    return () => {
      document.removeEventListener("scroll", onScroll, { capture: true });
      window.removeEventListener("resize", onScroll);
    };
  }, [tab]);
  if (!visible) return null;
  return (
    <button
      type="button"
      aria-label="回到顶部"
      title="回到顶部"
      onClick={() => {
        const behavior = window.matchMedia(
          "(prefers-reduced-motion: reduce)",
        ).matches
          ? "auto"
          : "smooth";
        scrollerRef.current?.scrollTo({ top: 0, behavior });
        window.scrollTo({ top: 0, behavior });
      }}
      className="fixed right-4 bottom-safe-offset-6 z-40 flex h-12 w-12 items-center justify-center rounded-full border border-[var(--ink)] bg-[var(--chip)] text-[var(--text)] shadow-[3px_3px_0_0_var(--shadow)] transition-transform active:translate-x-0.5 active:translate-y-0.5 active:shadow-[1px_1px_0_0_var(--shadow)]"
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="h-6 w-6"
      >
        <path d="M12 19V5" />
        <path d="m5 12 7-7 7 7" />
      </svg>
    </button>
  );
}

function TabButton({
  label,
  count,
  active,
  onClick,
  onPointerDown,
}: {
  label: string;
  count?: number;
  active: boolean;
  onClick: () => void;
  onPointerDown?: () => void;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onPointerDown={onPointerDown}
      onClick={onClick}
      className={`comic-tab -mb-px flex min-h-11 min-w-0 flex-1 items-center justify-center gap-1 border-b-2 px-1 text-[11px] font-semibold whitespace-nowrap transition-colors sm:gap-1.5 sm:px-3 sm:text-[13px] ${
        active
          ? "border-[var(--text)] text-[var(--text)]"
          : "border-transparent text-[var(--dim)] hover:text-[var(--text)]"
      }`}
    >
      {label}
      {count !== undefined && count > 0 && (
        <span
          className={`inline-flex h-4 min-w-4 items-center justify-center rounded px-0.5 text-[10px] tabular-nums sm:h-5 sm:min-w-5 sm:px-1 sm:text-xs ${
            active
              ? "bg-[var(--text)] text-[var(--bg)]"
              : "bg-[var(--bg)] text-[var(--dim)]"
          }`}
        >
          {count}
        </span>
      )}
    </button>
  );
}

function daysUntil(releaseDate: string): number {
  return daysBetween(todayLocal(), releaseDate);
}

function countdownLabel(days: number): string {
  if (days < 0) return "已发售";
  if (days === 0) return "今天发售";
  if (days === 1) return "明天发售";
  return `${days} 天后`;
}

// 预定是否已经关闭：FOC 实际截止日已过，或者书已经发售。
// 日历只放还能预定的刊；已截止/已发售的想订阅书留在「已收藏」，
// 不占日历（数据不删，收藏里仍能看到封面、讨论度与升值空间）。
// 纯日期规则在 release-window.ts，tests/calendar-window.test.mjs 覆盖。
function isPreorderClosed(item: Release): boolean {
  return isPreorderClosedOn(item, todayLocal());
}

function inCalendarWindow(item: Release, view: "foc" | "release"): boolean {
  return inCalendarWindowOn(
    item,
    view,
    todayLocal(),
    preorderCount(item) > 0,
    // 标过上一期、这本下一期还没标：和摘要「下一期未标 N 本，卡片上
    // 有『你标过上一期』」同一口径，默认窗口也必须能看到这两张卡。
    previousIssueLabel(item) !== null,
  );
}

// 今天到本周日还剩几天（今天是周日 = 0）：「本周截止」只算实际
// 截止日落在这个窗口内、且还没截止的书。
function daysToSunday(): number {
  const today = new Date(`${todayLocal()}T00:00:00Z`);
  return (7 - today.getUTCDay()) % 7;
}

// FOC （预定截止） status for one release, tiered by urgency so a glance
// says how pressing it is: critical =今天/明天截止（红）, warn =还剩
// 2-3 天（橙）, soon =还剩 4-7 天（橙色淡底）, open =还能预定但不急，
// dim =已截止/未公布。列表卡和详情共用 FocStatusLabel，颜色一致。
function focStatus(item: Release): {
  label: string;
  tone: "critical" | "warn" | "soon" | "open" | "dim";
} {
  // 发售后为二级价保留的书：状态直接说已发售，不再说已截止预定。
  if (daysUntil(item.release_date) < 0) {
    return { label: "已发售", tone: "dim" };
  }
  const deadline = focDeadline(item.foc_date);
  if (!deadline) return { label: "预定截止未公布", tone: "dim" };
  const days = daysUntil(deadline);
  if (days < 0) return { label: "已截止预定", tone: "dim" };
  if (days === 0) return { label: "今天截止", tone: "critical" };
  if (days === 1) return { label: "明天截止", tone: "critical" };
  return {
    label: `还能预定 · 还剩 ${days} 天`,
    tone: days <= 3 ? "warn" : days <= 7 ? "soon" : "open",
  };
}

function FocStatusLabel({ item }: { item: Release }) {
  const status = focStatus(item);
  if (status.tone === "critical" || status.tone === "warn") {
    return (
      <span
        className="rounded-md px-1.5 py-0.5 text-xs font-bold whitespace-nowrap text-white tabular-nums"
        style={{
          backgroundColor:
            status.tone === "critical"
              ? "var(--foc-critical-badge)"
              : "var(--foc-warn-badge)",
        }}
      >
        {status.label}
      </span>
    );
  }
  if (status.tone === "soon") {
    return (
      <span
        className="rounded-md px-1.5 py-0.5 text-xs font-bold whitespace-nowrap tabular-nums"
        style={{
          backgroundColor: "var(--foc-warn-soft)",
          color: "var(--foc-warn-soft-text)",
        }}
      >
        {status.label}
      </span>
    );
  }
  return (
    <span
      className={
        status.tone === "open"
          ? "font-bold whitespace-nowrap text-[var(--text)] tabular-nums"
          : "whitespace-nowrap text-[var(--dim)]"
      }
    >
      {status.label}
    </span>
  );
}

// 讨论度 detail block shared by the wall detail and the release
// detail: score + label on one line, basis and the past-14-days
//口径 folded underneath.
function BuzzDetails({
  score,
  label,
  basis,
  checkedAt,
  color,
}: {
  score: number;
  label: string;
  basis: string | null;
  checkedAt: string | null;
  color: string;
}) {
  return (
    <details className="mt-4 rounded-xl border border-[var(--line)] bg-[var(--bg)] px-4">
      <summary
        aria-label={`讨论度 ${score}，${label}，点开看依据`}
        className="flex min-h-11 cursor-pointer list-none items-center gap-2 [&::-webkit-details-marker]:hidden"
      >
        <span className="font-display text-base">讨论度</span>
        <span className="font-display text-xl leading-none tabular-nums">
          {score}
        </span>
        <span className="text-sm font-bold">{label}</span>
        <span className="text-xs text-[var(--dim)]">近 14 天</span>
        <span className="rounded-md border border-[var(--line)] px-1.5 py-0.5 text-[11px] font-bold text-[var(--dim)]">
          AI 估
        </span>
        <span className="ml-auto text-xs font-bold text-[var(--dim)]">
          依据 ›
        </span>
      </summary>
      <div className="pb-4">
        <div
          aria-hidden="true"
          className="h-2 overflow-hidden rounded-full border border-[var(--line)] bg-[var(--chip)]"
        >
          <div
            className="h-full"
            style={{ width: `${score}%`, backgroundColor: color }}
          />
        </div>
        {basis && <p className="mt-2 text-sm leading-relaxed">{basis}</p>}
        <p className="mt-1 text-xs text-[var(--dim)] tabular-nums">
          讨论度只看近 14 天论坛/社媒/网站的讨论
          {checkedAt ? `，查于 ${formatDateYMD(checkedAt)}` : ""}
          ，是 AI 估算，不是事实。
        </p>
      </div>
    </details>
  );
}

// 升值潜力五维度：各 0-20，总分 100 = 五维之和。顺序与服务端
// appreciation_dimensions 字段一致。
const APPRECIATION_DIMENSIONS: {
  key: keyof AppreciationDimensions;
  label: string;
  hint: string;
}[] = [
  { key: "topic_buzz", label: "话题讨论", hint: "近 14 天热度/梗/争议" },
  {
    key: "cover_artist",
    label: "封面画师",
    hint: "人气/粉丝盘/偏好画师/二级市场",
  },
  { key: "cover_art", label: "画面本身", hint: "构图/姿态/出圈潜力/名场面" },
  { key: "key_issue", label: "关键性", hint: "首登场/大事件/里程碑号" },
  { key: "series_heat", label: "系列/角色热度", hint: "影视带动/系列势头" },
];

// 升值空间预测 detail block: score + 等级 on one line; folded
// underneath the five-dimension breakdown (bar + score/20 + the
// facts behind each dimension). Legacy rows with only a total show
// the old basis and note the multi-dimension re-assessment is due.
// The disclaimer shows under the block so it is never hidden.
function AppreciationDetails({ item }: { item: Release }) {
  if (item.appreciation_score === null || !item.appreciation_label) {
    return (
      <p className="mt-3 text-xs text-[var(--dim)]">
        {item.appreciation_in_batch
          ? "已生成升值评估待办，在对话里说「帮我更新漫画墙」让 DSH 助手处理。"
          : item.appreciation_pending
            ? "升值潜力待评：已标想预定或 FOC 14 天内未截止的书优先评；每日 09:15 的窗口刷新会安排评估。"
            : "升值潜力待评：只评已标想预定和 FOC 14 天内未截止的书，这本临近截止时再评；标了想预定会优先评。"}
      </p>
    );
  }
  const score = item.appreciation_score;
  const dimensions = item.appreciation_dimensions;
  return (
    <>
      <details className="mt-4 rounded-xl border border-[var(--line)] bg-[var(--bg)] px-4">
        <summary
          aria-label={`升值潜力 ${item.appreciation_label}，${score} 分，点开看${dimensions ? "五维度拆解" : "依据"}`}
          className="flex min-h-11 cursor-pointer list-none items-center gap-2 [&::-webkit-details-marker]:hidden"
        >
          <span
            className="inline-flex"
            style={{ color: "var(--appreciation)" }}
          >
            <TrendIcon className="h-5 w-5" />
          </span>
          <span className="font-display text-base">升值潜力</span>
          <span className="font-display text-xl leading-none tabular-nums">
            {score}
          </span>
          <span className="text-sm font-bold">{item.appreciation_label}</span>
          <span className="rounded-md border border-[var(--line)] px-1.5 py-0.5 text-[11px] font-bold text-[var(--dim)]">
            AI 估
          </span>
          <span className="ml-auto text-xs font-bold text-[var(--dim)]">
            {dimensions ? "五维度拆解 ›" : "依据 ›"}
          </span>
        </summary>
        <div className="pb-4">
          <div
            aria-hidden="true"
            className="h-2 overflow-hidden rounded-full border border-[var(--line)] bg-[var(--chip)]"
          >
            <div
              className="h-full"
              style={{
                width: `${score}%`,
                backgroundColor: "var(--appreciation-badge)",
              }}
            />
          </div>
          {item.appreciation_basis && (
            <p className="mt-2 text-sm leading-relaxed">
              {item.appreciation_basis}
            </p>
          )}
          {dimensions ? (
            <ul className="mt-3 flex flex-col gap-2.5">
              {APPRECIATION_DIMENSIONS.map(({ key, label, hint }) => {
                const dimension = dimensions[key];
                return (
                  <li key={key}>
                    <p className="flex flex-wrap items-baseline gap-x-1.5 text-sm">
                      <span className="font-bold">{label}</span>
                      <span className="text-xs text-[var(--dim)]">{hint}</span>
                      <span className="ml-auto font-bold tabular-nums">
                        {dimension.score}
                        <span className="text-xs font-normal text-[var(--dim)]">
                          {" "}
                          / 20
                        </span>
                      </span>
                    </p>
                    <div
                      aria-hidden="true"
                      className="mt-1 h-1.5 overflow-hidden rounded-full border border-[var(--line)] bg-[var(--chip)]"
                    >
                      <div
                        className="h-full"
                        style={{
                          width: `${(dimension.score / 20) * 100}%`,
                          backgroundColor: "var(--appreciation-badge)",
                          opacity: dimension.score >= 12 ? 1 : 0.45,
                        }}
                      />
                    </div>
                    <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
                      {dimension.basis}
                    </p>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="mt-2 text-xs text-[var(--dim)]">
              五维度拆解待重评，每日 09:15 的窗口刷新会补。
            </p>
          )}
          <p className="mt-2 text-xs text-[var(--dim)] tabular-nums">
            五维度各 20 分：话题讨论、封面画师、画面本身、关键性、系列/角色热度；激励比例不计分，只作信息展示
            {item.appreciation_checked_at
              ? `，评于 ${formatDateYMD(item.appreciation_checked_at)}`
              : ""}
            ，是 AI 估算，不是事实。变体画廊里每张封面另有单张潜力。
          </p>
        </div>
      </details>
      <p className="mt-1.5 text-xs text-[var(--dim)]">
        仅供参考，不是投资建议，漫画升值不确定性高。
      </p>
    </>
  );
}

const ReleaseCalendar = memo(function ReleaseCalendar({
  data,
  loading,
  error,
  onRetry,
  favoriteCharacters,
  favoriteArtists,
  favoriteSeries,
  onOpenPrefs,
}: {
  data: ReleasesData | undefined;
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  favoriteCharacters: Set<string>;
  favoriteArtists: Set<string>;
  favoriteSeries: Set<string>;
  onOpenPrefs: () => void;
}) {
  // Multi-select filter in a sheet (characters teal, artists violet,
  // series magenta,
  // 想预定 amber, 升值潜力 green); up top only the view toggle, the
  // two sort toggles, and 筛选.
  const [calSel, setCalSel] = useState<FilterSelection>({});
  const [calFilterOpen, setCalFilterOpen] = useState(false);
  // 同一本新刊两个时间点：发售到店日 + FOC 预定截止日，一个日历两种看法。
  const [view, setView] = useState<"release" | "foc">("foc");
  // 排序：date = 按预定截止/发售分组；buzz / appreciation = 整表按
  // 讨论度 / 升值潜力从高到低，没查到的沉底。再点一次回到分组。
  const [calSort, setCalSort] = useState<"date" | "buzz" | "appreciation">(
    "date",
  );
  const [selectedId, setSelectedId] = useState<number | null>(null);
  // 花费预计明细展开（本周小结下方一行，点开对账）。
  const [spendOpen, setSpendOpen] = useState(false);
  // 日历摘要默认只露三个核心数字；口径、系列提醒与花费收进「更多」。
  const [summaryOpen, setSummaryOpen] = useState(false);
  // 两周窗口外（更远截止/发售、截止未公布未标；已截止的不在日历）
  // 的书默认收起，底部「显示更远的 N 本」展开；筛选时不受窗口限制。
  const [showFar, setShowFar] = useState(false);
  // Incremental rendering: the calendar grew to 70 books, and mounting
  // every card (cover decode included) on tab switch / filter change
  // is what made it feel slow. Render the first page, grow as the
  // sentinel near the bottom scrolls into view (or via the button).
  // The limit resets whenever view/sort/filter changes the list.
  const [limitState, setLimitState] = useState({ key: "", limit: 24 });
  const limitKey = `${view}|${calSort}|${showFar}|${JSON.stringify(calSel)}`;
  const renderLimit = limitState.key === limitKey ? limitState.limit : 24;
  const showMore = useCallback(() => {
    setLimitState((prev) => ({
      key: limitKey,
      limit: (prev.key === limitKey ? prev.limit : 24) + 24,
    }));
  }, [limitKey]);
  const allItems = data?.items ?? [];
  const selected = allItems.find((item) => item.id === selectedId) ?? null;
  const hasPrefs =
    favoriteCharacters.size > 0 ||
    favoriteArtists.size > 0 ||
    favoriteSeries.size > 0;
  // 日历只放还能预定的刊：已截止预定（FOC 实际截止日已过）或已发售
  // 的一律不进日历，即使标了想预定、加了筛选、点了「显示更远」也不
  // 回来。已截止的想预定只保留星标，不占日历，也不算「已收藏」。
  const openItems = allItems.filter((item) => !isPreorderClosed(item));
  // 已截止的想预定书：只用于底部数量说明。
  const closedMarkedCount = allItems.filter(
    (item) => preorderCount(item) > 0 && isPreorderClosed(item),
  ).length;
  // The calendar follows the user's preferences: with preferences set,
  // only entries attributed to a preferred character, artist or series
  // show (multi-attributed entries match any side).
  const visible = hasPrefs
    ? openItems.filter(
        (item) =>
          (item.character !== null &&
            favoriteCharacters.has(item.character)) ||
          (item.artist_preference !== null &&
            favoriteArtists.has(item.artist_preference)) ||
          (item.series_preference !== null &&
            favoriteSeries.has(item.series_preference)) ||
          // 同画师跨刊：没挂画师归属、但变体是偏好画师画的也显示，
          // 卡片上标「也画了这本的 Cover Y」。
          crossArtistHits(item, favoriteArtists).length > 0,
      )
    : openItems;
  // Filter options come from the preference lists, not from the
  // entries: a preferred artist whose books entered under a character
  // (示例画师 via 示例英雄) must still show up as an option. With no
  // preferences set, fall back to whoever is on the calendar.
  const characterOptions =
    favoriteCharacters.size > 0
      ? [...favoriteCharacters]
      : [
          ...new Set(
            visible
              .map((item) => item.character)
              .filter((name): name is string => name !== null),
          ),
        ];
  const artistOptions =
    favoriteArtists.size > 0
      ? [...favoriteArtists]
      : [
          ...new Set(
            visible
              .map((item) => item.artist_preference)
              .filter((name): name is string => name !== null),
          ),
        ];
  const seriesOptions =
    favoriteSeries.size > 0
      ? [...favoriteSeries]
      : [
          ...new Set(
            visible
              .map((item) => item.series_preference)
              .filter((name): name is string => name !== null),
          ),
        ];
  // 本周小结（日历顶部一行）：按偏好可见范围实时算，不随筛选面板的
  // 选择变。店里每周日截止：本周截止 = 实际截止日（foc_date 前那个
  // 周日）在今天到本周日之间、还没截止的本数，已截止的不统计；
  // 标了 = 日历里还能预定的想预定变体总数（已截止的收进已收藏，不
  // 计）；潜力高 = 升值潜力高及以上（>=60）的本数。
  const sundayInDays = daysToSunday();
  const weekFocCount = visible.filter((item) => {
    const deadline = focDeadline(item.foc_date);
    if (!deadline) return false;
    const days = daysUntil(deadline);
    return days >= 0 && days <= sundayInDays;
  }).length;
  const markedTotal = visible.reduce(
    (sum, item) => sum + preorderCount(item),
    0,
  );
  const highPotentialCount = visible.filter((item) => {
    return item.appreciation_score !== null && item.appreciation_score >= 60;
  }).length;
  // 同系列缺期提醒：标过上一期、这本还没标、且还没截止预定
  // （截止未公布的也算，提前提醒）的下一期本数，进本周小结。
  const nextIssueUnmarkedCount = visible.filter((item) => {
    if (item.previous_marked_issue === null || preorderCount(item) > 0) {
      return false;
    }
    if (daysUntil(item.release_date) < 0) return false;
    const deadline = focDeadline(item.foc_date);
    return deadline === null || daysUntil(deadline) >= 0;
  }).length;
  // 升值快速评估进度（独立通道，只评已标想预定 + FOC 14 天内未截止）：
  // running 显示已评 X/共 Y；欠评没在跑提示点刷新；其余未评的是
  // 还没到窗口，临近截止时再评。
  const appreciationStatus = data?.appreciation_status;
  const appreciationDueCount = visible.filter(
    (item) => item.appreciation_pending,
  ).length;
  // 日历里只剩还能预定的书；没评且不在批次里的算「临近截止时再评」。
  const appreciationDeferredCount = visible.filter((item) => {
    return item.appreciation_score === null && !item.appreciation_pending;
  }).length;
  // 花费预计（借鉴 LOCG）：已标想预定变体的价格和，与小结同口径
  // （偏好可见范围，不随筛选变；已截止预定的不在日历，也不参与
  // 预计花费）。按店里周日实际截止日算：本周 = 截止日在今天到本周
  // 日之间（与本周截止同口径）；本月 = 截止日在本自然月内。截止
  // 未公布的不计。没定价的不计入金额，单独标注个数（本周∪本月范
  // 围内）。金额按分累加避免浮点误差，明细逐条列出可对账。
  const thisMonth = todayLocal().slice(0, 7);
  const spendEntries = visible
    .flatMap((item) =>
      markedVariants(item).map((variant) => {
        const deadline = focDeadline(item.foc_date);
        const days = deadline ? daysUntil(deadline) : null;
        return {
          key: `${item.id}:${variant.name}`,
          title: item.title,
          variantName: variant.name,
          artist: variant.artist,
          priceCents:
            variant.price === null
              ? null
              : Math.round(variant.price * 100),
          focDate: deadline,
          inWeek: days !== null && days >= 0 && days <= sundayInDays,
          inMonth:
            deadline !== null &&
            days !== null &&
            days >= 0 &&
            deadline.slice(0, 7) === thisMonth,
        };
      }),
    )
    .sort(
      (a, b) =>
        (a.focDate ?? "9999").localeCompare(b.focDate ?? "9999") ||
        a.title.localeCompare(b.title),
    );
  const spendWeekCents = spendEntries
    .filter((entry) => entry.inWeek)
    .reduce((sum, entry) => sum + (entry.priceCents ?? 0), 0);
  const spendMonthCents = spendEntries
    .filter((entry) => entry.inMonth)
    .reduce((sum, entry) => sum + (entry.priceCents ?? 0), 0);
  const spendUnpricedCount = spendEntries.filter(
    (entry) =>
      (entry.inWeek || entry.inMonth) && entry.priceCents === null,
  ).length;
  const preorderShareList = preorderShareListData(
    visible.flatMap((item) =>
      markedVariants(item).map((variant) => ({ item, variant })),
    ),
  );
  const calFilterCount = filterCount(calSel);
  // Filter semantics: characters + artists + series union (any pick),
  // 只看想预定 and 升值潜力 narrow on top of that (AND). Appreciation
  // options are thresholds — picking both keeps the lower one （高及以上）.
  const preorderOnly = (calSel.preorder ?? []).includes("want");
  const appreciationSel = calSel.appreciation ?? [];
  const appreciationMin = appreciationSel.includes("high")
    ? 60
    : appreciationSel.includes("very-high")
      ? 80
      : null;
  const prefSelCount =
    (calSel.characters ?? []).length +
    (calSel.artists ?? []).length +
    (calSel.series ?? []).length;
  const filtered = visible.filter((item) => {
    if (
      prefSelCount > 0 &&
      !(
        (item.character !== null &&
          (calSel.characters ?? []).includes(item.character)) ||
        (item.artist_preference !== null &&
          (calSel.artists ?? []).includes(item.artist_preference)) ||
        // 筛选偏好画师时，跨刊命中的书（变体是该画师画的）也算。
        crossArtistHits(item, new Set(calSel.artists ?? [])).length > 0 ||
        (item.series_preference !== null &&
          (calSel.series ?? []).includes(item.series_preference))
      )
    ) {
      return false;
    }
    if (preorderOnly && preorderCount(item) === 0) return false;
    if (
      appreciationMin !== null &&
      (item.appreciation_score === null ||
        item.appreciation_score < appreciationMin)
    ) {
      return false;
    }
    return true;
  });

  // 两周窗口：默认只展示窗口内 + 已标想预定的 + 标过系列的下一期
  // 未标（卡片带「你标过上一期」）；筛选时查全部（不受窗口限制，
  // 状态行会提示）；展开后同样看全部。
  const filtering = calFilterCount > 0;
  const inWindow = filtered.filter((item) => inCalendarWindow(item, view));
  const hiddenFarCount = filtered.length - inWindow.length;
  const pool = filtering || showFar ? filtered : inWindow;

  // 分组按两周窗口切：7 天内 / 8–14 天内 / 14 天后（默认只有已标
  // 的会出现在这里），截止未公布沉底。已截止预定的书不在池子里：
  // 它们已收进「已收藏」，不再出现在日历。
  const groups: { label: string; items: Release[] }[] =
    view === "release"
      ? [
          { label: "7 天内发售", items: [] },
          { label: "8–14 天内发售", items: [] },
          { label: "14 天后发售", items: [] },
        ]
      : [
          { label: "7 天内截止", items: [] },
          { label: "8–14 天内截止", items: [] },
          { label: "14 天后截止", items: [] },
          { label: "预定截止未公布", items: [] },
        ];
  if (view === "release") {
    const byRelease = [...pool].sort((a, b) =>
      a.release_date.localeCompare(b.release_date),
    );
    for (const item of byRelease) {
      const days = daysUntil(item.release_date);
      if (days <= 7) groups[0]?.items.push(item);
      else if (days <= CALENDAR_WINDOW_DAYS) groups[1]?.items.push(item);
      else groups[2]?.items.push(item);
    }
  } else {
    const byFoc = [...pool].sort((a, b) =>
      (focDeadline(a.foc_date) ?? "9999").localeCompare(
        focDeadline(b.foc_date) ?? "9999",
      ),
    );
    for (const item of byFoc) {
      const deadline = focDeadline(item.foc_date);
      if (!deadline) groups[3]?.items.push(item);
      else {
        const days = daysUntil(deadline);
        if (days <= 7) groups[0]?.items.push(item);
        else if (days <= CALENDAR_WINDOW_DAYS) groups[1]?.items.push(item);
        else groups[2]?.items.push(item);
      }
    }
  }

  const scoreOf = (item: Release) =>
    calSort === "appreciation" ? item.appreciation_score : item.buzz_score;
  const scoreSorted = [...pool].sort(
    (a, b) =>
      (scoreOf(b) ?? -1) - (scoreOf(a) ?? -1) ||
      a.release_date.localeCompare(b.release_date),
  );

  // Apply the render budget across groups in display order; headings
  // still show each group's full count.
  let budget = renderLimit;
  const shownGroups = groups.map((group) => {
    const shown = group.items.slice(0, Math.max(0, budget));
    budget -= shown.length;
    return { ...group, shown };
  });
  const shownSorted = scoreSorted.slice(0, renderLimit);
  const shownCount =
    calSort !== "date"
      ? shownSorted.length
      : shownGroups.reduce((sum, group) => sum + group.shown.length, 0);
  const remainingCount = pool.length - shownCount;
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || remainingCount <= 0) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) showMore();
      },
      { rootMargin: "600px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [remainingCount, showMore]);

  return (
    <section aria-label="新刊日历" className="pt-2">
      {!hasPrefs && !loading && (
        <p className="pt-1 text-xs text-[var(--dim)]">
          还没选偏好，先显示全部。日历按偏好角色、偏好画师和偏好系列补书，点「更多」→「我的偏好」选几个。
        </p>
      )}

      {loading ? (
        <ListSkeleton label="正在看接下来有什么新刊…" />
      ) : error ? (
        <div className="py-16 text-center">
          <p className="text-sm text-[var(--dim)]">新刊日历没加载出来。</p>
          <button
            type="button"
            onClick={onRetry}
            className="mt-4 min-h-11 rounded-full border border-[var(--ink)] bg-[var(--chip)] px-5 text-sm font-bold"
          >
            重新加载
          </button>
        </div>
      ) : visible.length === 0 ? (
        <div className="py-16 text-center">
          <p className="text-sm text-[var(--dim)]">
            {allItems.length === 0
              ? "日历上还没有新刊。每日 09:15 的窗口刷新会自动补；也可在对话里说「帮我更新漫画墙」让 DSH 助手查证写回。"
              : hasPrefs
                ? closedMarkedCount > 0
                  ? `日历里暂时没有还能预定的偏好新刊；另有 ${closedMarkedCount} 本已截止预定的“想预定”不再显示在日历。每日 09:15 的窗口刷新会自动检查新刊。`
                  : "你偏好的角色和画师近期没有还能预定的新刊（已截止预定的不再显示）。每日 09:15 的窗口刷新会自动补；也可在对话里说「帮我更新漫画墙」让 DSH 助手查证写回。"
                : `日历里暂时没有还能预定的新刊（已截止预定的不再显示）。${closedMarkedCount > 0 ? `另有 ${closedMarkedCount} 本已截止预定的“想预定”不占日历。` : ""}每日 09:15 的窗口刷新会自动补新刊。`}
          </p>
          <div className="mt-4 flex flex-wrap justify-center gap-2">
            <button
              type="button"
              onClick={onOpenPrefs}
              className="min-h-11 rounded-full border border-[var(--ink)] bg-[var(--chip)] px-5 text-sm font-bold"
            >
              打开我的偏好
            </button>
            <button
              type="button"
              onClick={onRetry}
              className="min-h-11 rounded-full border border-[var(--line)] px-5 text-sm font-bold"
            >
              刷新本地数据
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="mt-2 rounded-lg border border-[var(--line)] bg-[var(--surface)] px-3">
          <div className="flex items-center gap-2 py-1">
            <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-xs whitespace-nowrap text-[var(--dim)] tabular-nums sm:text-[13px]">
              <span>
                本周截止{" "}
                <span
                  className="font-display text-sm"
                  style={{
                    color:
                      weekFocCount > 0
                        ? "var(--foc-warn-soft-text)"
                        : "var(--text)",
                  }}
                >
                  {weekFocCount}
                </span>
              </span>
              <span aria-hidden="true">·</span>
              <span>
                已标{" "}
                <span
                  className="font-display text-sm"
                  style={{
                    color:
                      markedTotal > 0
                        ? "var(--preorder-soft-text)"
                        : "var(--text)",
                  }}
                >
                  {markedTotal}
                </span>
              </span>
              <span aria-hidden="true">·</span>
              <span>
                潜力高{" "}
                <span
                  className="font-display text-sm"
                  style={{
                    color:
                      highPotentialCount > 0
                        ? "var(--appreciation-soft-text)"
                        : "var(--text)",
                  }}
                >
                  {highPotentialCount}
                </span>
              </span>
            </p>
            <button
              type="button"
              aria-expanded={summaryOpen}
              aria-label={
                summaryOpen
                  ? "收起日历摘要、系列提醒与预计花费"
                  : "展开日历摘要：系列提醒、升值说明与预计花费"
              }
              onClick={() => setSummaryOpen((v) => !v)}
              className="ml-auto flex min-h-11 shrink-0 items-center gap-0.5 px-1 text-xs font-bold text-[var(--dim)]"
            >
              {summaryOpen ? "收起" : "更多"}
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.4"
                strokeLinecap="round"
                strokeLinejoin="round"
                className={`h-3.5 w-3.5 transition-transform ${summaryOpen ? "rotate-180" : ""}`}
              >
                <path d="m6 9 6 6 6-6" />
              </svg>
            </button>
          </div>
          {summaryOpen && (
          <div className="border-t border-[var(--line)]">
          {nextIssueUnmarkedCount > 0 && (
            <p className="border-t border-[var(--line)] py-2 text-xs text-[var(--dim)] tabular-nums sm:text-[13px]">
              你标过的系列，下一期未标{" "}
              <span
                className="font-display text-sm"
                style={{ color: "var(--preorder-soft-text)" }}
              >
                {nextIssueUnmarkedCount}
              </span>{" "}
              本，卡片上有「你标过上一期」，别漏期
            </p>
          )}
          {appreciationStatus?.running ? (
            <p className="border-t border-[var(--line)] py-2 text-xs text-[var(--dim)] tabular-nums sm:text-[13px]">
              升值评估待办已生成 · 已评{" "}
              <span
                className="font-display text-sm"
                style={{ color: "var(--appreciation-soft-text)" }}
              >
                {appreciationStatus.done}/{appreciationStatus.total}
              </span>{" "}
              本，等待 DSH 助手处理
            </p>
          ) : appreciationDueCount > 0 ? (
            <p className="border-t border-[var(--line)] py-2 text-xs text-[var(--dim)] tabular-nums sm:text-[13px]">
              升值潜力待评 {appreciationDueCount}{" "}
              本（已标想预定 + FOC 14 天内未截止），每日 09:15 的窗口刷新会安排评估
            </p>
          ) : appreciationDeferredCount > 0 ? (
            <p className="border-t border-[var(--line)] py-2 text-xs text-[var(--dim)] tabular-nums sm:text-[13px]">
              升值潜力只评已标想预定和 FOC 14 天内未截止的，其余{" "}
              {appreciationDeferredCount} 本临近截止时再评
            </p>
          ) : null}
          {markedTotal === 0 ? (
            <p className="border-t border-[var(--line)] py-2 text-xs text-[var(--dim)] sm:text-[13px]">
              标了想预定的变体后，这里会按价格算预计花费。
            </p>
          ) : (
            <>
              <button
                type="button"
                aria-expanded={spendOpen}
                aria-label={`预计花费：本周 ${formatUsd(spendWeekCents)}，本月 ${formatUsd(spendMonthCents)}${spendUnpricedCount > 0 ? `，${spendUnpricedCount} 个未定价不计入` : ""}。${spendOpen ? "收起" : "查看"}明细`}
                onClick={() => setSpendOpen(!spendOpen)}
                className="flex min-h-11 w-full flex-wrap items-center gap-x-1.5 border-t border-[var(--line)] py-2 text-left text-xs whitespace-nowrap text-[var(--dim)] tabular-nums sm:text-[13px]"
              >
                <span>预计花费</span>
                <span>
                  本周{" "}
                  <span
                    className="font-display text-sm"
                    style={{ color: "var(--preorder-soft-text)" }}
                  >
                    {formatUsd(spendWeekCents)}
                  </span>
                </span>
                <span aria-hidden="true">·</span>
                <span>
                  本月{" "}
                  <span
                    className="font-display text-sm"
                    style={{ color: "var(--preorder-soft-text)" }}
                  >
                    {formatUsd(spendMonthCents)}
                  </span>
                </span>
                {spendUnpricedCount > 0 && (
                  <span>（{spendUnpricedCount} 个未定价）</span>
                )}
                <span
                  className="ml-auto inline-flex items-center gap-0.5 font-bold"
                  style={{ color: "var(--preorder-soft-text)" }}
                >
                  明细
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className={`h-3.5 w-3.5 transition-transform ${spendOpen ? "rotate-180" : ""}`}
                  >
                    <path d="m6 9 6 6 6-6" />
                  </svg>
                </span>
              </button>
              {spendOpen && (
                <div className="border-t border-[var(--line)] pb-2">
                  <ul className="divide-y divide-[var(--line)]">
                    {spendEntries.map((entry) => (
                      <li
                        key={entry.key}
                        className="flex items-start justify-between gap-3 py-2"
                      >
                        <div className="min-w-0">
                          <p className="truncate text-[13px] font-bold">
                            {entry.title}
                          </p>
                          <p className="mt-0.5 text-xs text-[var(--dim)]">
                            {entry.variantName}
                            {entry.artist ? `（${entry.artist}）` : ""} ·{" "}
                            {entry.focDate
                              ? `截止 ${formatDate(entry.focDate)}`
                              : "截止未公布"}
                          </p>
                        </div>
                        <div className="flex shrink-0 flex-col items-end gap-1">
                          <span className="text-[13px] font-bold tabular-nums">
                            {entry.priceCents === null
                              ? "未定价"
                              : formatUsd(entry.priceCents)}
                          </span>
                          <span className="flex gap-1">
                            {entry.inWeek && (
                              <span
                                className="rounded-md px-1.5 py-0.5 text-[11px] font-bold whitespace-nowrap"
                                style={{
                                  backgroundColor: "var(--preorder-soft)",
                                  color: "var(--preorder-soft-text)",
                                }}
                              >
                                本周
                              </span>
                            )}
                            {entry.inMonth && (
                              <span className="rounded-md border border-[var(--line)] px-1.5 py-0.5 text-[11px] font-bold whitespace-nowrap text-[var(--dim)]">
                                本月
                              </span>
                            )}
                            {!entry.focDate && (
                              <span className="rounded-md border border-[var(--line)] px-1.5 py-0.5 text-[11px] font-bold whitespace-nowrap text-[var(--dim)]">
                                截止未公布
                              </span>
                            )}
                          </span>
                        </div>
                      </li>
                    ))}
                  </ul>
                  <p className="pt-1.5 text-xs text-[var(--dim)] tabular-nums">
                    本周合计 {formatUsd(spendWeekCents)} · 本月合计{" "}
                    {formatUsd(spendMonthCents)}
                    {spendUnpricedCount > 0
                      ? `，${spendUnpricedCount} 个未定价不计入`
                      : ""}
                    。店里每周日截止，截止未公布的不算预计。
                  </p>
                </div>
              )}
            </>
          )}
          </div>
          )}
          </div>
          {preorderShareList && (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <ShareListButton
                data={preorderShareList}
                label={`生成想订合集图（${preorderShareList.items.length} 个）`}
              />
              <CopyPreorderListButton items={preorderShareList.items} />
            </div>
          )}
          {closedMarkedCount > 0 && (
            <p className="flex w-full items-center pt-2 text-xs leading-relaxed text-[var(--dim)] tabular-nums">
              另有{" "}
              <span
                className="font-display mx-1 text-sm"
                style={{ color: "var(--preorder-soft-text)" }}
              >
                {closedMarkedCount}
              </span>{" "}
              本已截止预定的“想预定”星标不再占日历；已确定购入的刊会留在「已收藏」。
            </p>
          )}
          <div
            role="group"
            aria-label="日历看法"
            className="flex gap-2 pt-2"
          >
            {(
              [
                ["foc", "按预定截止"],
                ["release", "按发售"],
              ] as const
            ).map(([key, label]) => {
              const active = view === key;
              return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setView(key)}
                  className={`min-h-11 flex-1 rounded-full border border-[var(--ink)] px-3.5 text-[13px] font-bold whitespace-nowrap transition-colors ${
                    active
                      ? "bg-[var(--accent)] text-[var(--on-accent)]"
                      : "bg-[var(--chip)] text-[var(--text)]"
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </div>
          <div
            role="group"
            aria-label="日历排序和筛选"
            className="flex items-center gap-2 pt-2"
          >
            {(
              [
                ["buzz", "按讨论度"],
                ["appreciation", "按升值潜力"],
              ] as const
            ).map(([key, label]) => {
              const active = calSort === key;
              return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={active}
                  aria-label={`${label}从高到低排序`}
                  onClick={() => setCalSort(active ? "date" : key)}
                  className={`flex min-h-11 shrink-0 items-center gap-1.5 rounded-full border border-[var(--ink)] px-3.5 text-[13px] font-bold whitespace-nowrap transition-colors ${
                    active
                      ? "bg-[var(--accent)] text-[var(--on-accent)]"
                      : "bg-[var(--chip)] text-[var(--text)]"
                  }`}
                >
                  {key === "appreciation" && (
                    <span
                      className="inline-flex"
                      style={
                        active
                          ? undefined
                          : { color: "var(--appreciation)" }
                      }
                    >
                      <TrendIcon />
                    </span>
                  )}
                  {label}
                </button>
              );
            })}
            <span className="ml-auto">
              <FilterButton
                count={calFilterCount}
                onOpen={() => setCalFilterOpen(true)}
                onClear={() => setCalSel({})}
              />
            </span>
          </div>
          {view === "foc" && (
            <p className="pt-1.5 text-xs text-[var(--dim)]">
              店里每周日截止预定，过了只能等发售日到店碰运气。
            </p>
          )}
          {!filtering && hiddenFarCount > 0 && (
            <button
              type="button"
              aria-expanded={showFar}
              aria-label={
                showFar
                  ? "收起更远的新刊，只看两周内"
                  : `显示更远的 ${hiddenFarCount} 本新刊`
              }
              onClick={() => setShowFar(!showFar)}
              className="flex min-h-11 w-full items-center pt-1.5 text-left text-xs text-[var(--dim)] tabular-nums"
            >
              {showFar
                ? `已展开全部（含更远的 ${hiddenFarCount} 本），点这里收起只看默认窗口（两周内 + 已标/下一期）。`
                : view === "foc"
                  ? `默认只看未来 14 天内截止 + 你标的想预定 + 你标过系列的下一期，更远的 ${hiddenFarCount} 本收在底部，点这里展开。`
                  : `默认只看未来 14 天内发售 + 你标的想预定 + 你标过系列的下一期，更远的 ${hiddenFarCount} 本收在底部，点这里展开。`}
            </button>
          )}
          {calFilterCount > 0 && (
            <p role="status" className="pt-1.5 text-xs text-[var(--dim)]">
              只看：
              {[
                ...(preorderOnly ? ["想预定"] : []),
                ...(calSel.characters ?? []),
                ...(calSel.artists ?? []),
                ...(calSel.series ?? []),
                ...(appreciationMin === 80
                  ? ["升值潜力很高"]
                  : appreciationMin === 60
                    ? ["升值潜力高及以上"]
                    : []),
              ].join("、")}
              （共 {filtered.length} 本，筛选时显示全部时间，不受两周窗口限制）
            </p>
          )}

          {pool.length === 0 ? (
            <div className="py-16 text-center">
              <p className="text-sm text-[var(--dim)]">
                {filtered.length > 0
                  ? view === "foc"
                    ? `未来 14 天内没有截止的新刊，更远的 ${hiddenFarCount} 本已收起，点下面展开。`
                    : `未来 14 天内没有发售的新刊，更远的 ${hiddenFarCount} 本已收起，点下面展开。`
                  : preorderOnly &&
                      visible.every((item) => preorderCount(item) === 0)
                    ? "还没标想预定的变体。点开一本书，在封面画廊里点星标。"
                    : appreciationMin !== null &&
                        visible.every(
                          (item) => item.appreciation_score === null,
                        )
                       ? "升值潜力待评：只评已标想预定和 FOC 14 天内未截止的书；每日 09:15 的窗口刷新会安排评估。"
                      : "没有符合现在筛选的新刊。"}
              </p>
              {filtered.length === 0 && (
                <button
                  type="button"
                  onClick={() => setCalSel({})}
                  className="mt-4 min-h-11 rounded-full border border-[var(--ink)] bg-[var(--chip)] px-5 text-sm font-bold"
                >
                  清除筛选，看全部
                </button>
              )}
            </div>
          ) : calSort !== "date" ? (
            <div className="mt-4 first:mt-2">
              <SectionHeading
                title={calSort === "buzz" ? "按讨论度" : "按升值潜力"}
                aside={
                  calSort === "buzz" ? "近 14 天 · 高到低" : "潜力分 · 高到低"
                }
              />
              {pool.every((item) => scoreOf(item) === null) && (
                <p className="pb-3 text-xs text-[var(--dim)]">
                  {calSort === "buzz"
                       ? "讨论度还没查；每日 09:15 的窗口刷新会补；也可在对话里说「帮我更新漫画墙」让 DSH 助手补查。"
                       : "升值潜力待评：只评已标想预定和 FOC 14 天内未截止的书；每日 09:15 的窗口刷新会安排评估。"}
                </p>
              )}
              {calSort === "appreciation" &&
                pool.some((item) => item.appreciation_score !== null) && (
                  <p className="pb-3 text-xs text-[var(--dim)]">
                    仅供参考，不是投资建议，漫画升值不确定性高。
                  </p>
                )}
              <div className="flex flex-col gap-3">
                {shownSorted.map((item) => (
                  <ReleaseCard
                    key={item.id}
                    item={item}
                    view={view}
                    favoriteArtists={favoriteArtists}
                    onOpen={setSelectedId}
                  />
                ))}
              </div>
            </div>
          ) : (
            shownGroups
              .filter((group) => group.shown.length > 0)
              .map((group) => (
                <div key={group.label} className="mt-4 first:mt-2">
                  <SectionHeading
                    title={group.label}
                    aside={`${group.items.length} 本`}
                  />
                  <div className="flex flex-col gap-3">
                    {group.shown.map((item) => (
                      <ReleaseCard
                        key={item.id}
                        item={item}
                        view={view}
                        favoriteArtists={favoriteArtists}
                        onOpen={setSelectedId}
                      />
                    ))}
                  </div>
                </div>
              ))
          )}
          {remainingCount > 0 && (
            <div ref={sentinelRef} className="pt-4 pb-2 text-center">
              <button
                type="button"
                onClick={showMore}
                aria-label={`显示更多新刊，还剩 ${remainingCount} 本`}
                className="min-h-11 rounded-full border border-[var(--ink)] bg-[var(--chip)] px-5 text-sm font-bold"
              >
                显示更多（还剩 {remainingCount} 本）
              </button>
            </div>
          )}
          {!filtering && hiddenFarCount > 0 && (
            <div className="pt-4 pb-2 text-center">
              <button
                type="button"
                aria-expanded={showFar}
                onClick={() => setShowFar(!showFar)}
                aria-label={
                  showFar
                    ? "收起更远的新刊，只看两周内"
                    : `显示更远的 ${hiddenFarCount} 本新刊`
                }
                className="min-h-11 rounded-full border border-[var(--ink)] bg-[var(--chip)] px-5 text-sm font-bold tabular-nums"
              >
                {showFar
                  ? "收起，只看两周内"
                  : `显示更远的 ${hiddenFarCount} 本`}
              </button>
            </div>
          )}
        </>
      )}

      {calFilterOpen && (
        <FilterSheet
          title="筛选新刊日历"
          groups={[
            {
              key: "preorder",
              title: "想预定",
              accent: "preorder",
              options: [{ value: "want", label: "只看想预定" }],
            },
            {
              key: "characters",
              title: "角色偏好",
              type: "character",
              options: characterOptions.map((name) => ({
                value: name,
                label: name,
              })),
              emptyHint: "还没选偏好角色。关掉这里，点上面「我的偏好」先选几个。",
            },
            {
              key: "artists",
              title: "画师偏好",
              type: "artist",
              options: artistOptions.map((name) => ({
                value: name,
                label: name,
              })),
              emptyHint: "还没选偏好画师。关掉这里，点上面「我的偏好」先选几个。",
            },
            {
              key: "series",
              title: "系列偏好",
              type: "series",
              options: seriesOptions.map((name) => ({
                value: name,
                label: name,
              })),
              emptyHint:
                "还没收藏系列。关掉这里，点上面「我的偏好」在系列偏好里加一个（如 示例系列）。",
            },
            {
              key: "appreciation",
              title: "升值潜力",
              accent: "appreciation",
              options: [
                { value: "high", label: "高及以上" },
                { value: "very-high", label: "很高" },
              ],
            },
          ]}
          selection={calSel}
          onApply={setCalSel}
          onClose={() => setCalFilterOpen(false)}
        />
      )}

      {selected && (
        <ReleaseDetail
          item={selected}
          favoriteArtists={favoriteArtists}
          onClose={() => setSelectedId(null)}
        />
      )}
    </section>
  );
});

// 「已收藏」= 已确定购入的刊（只认 purchased 标记，不看想预定
// want_preorder）。移出收藏只清 purchased，不影响想预定星标。
const FAVORITE_SORTS = [
  { key: "series", label: "系列" },
  { key: "alpha", label: "字母 A–Z" },
  { key: "location", label: "位置" },
  { key: "appreciation", label: "升值" },
  { key: "buzz", label: "讨论度" },
  { key: "price", label: "入手价" },
  { key: "date", label: "收藏日期" },
] as const;
type FavoriteSort = (typeof FAVORITE_SORTS)[number]["key"];
const FAVORITE_SORT_STORAGE_KEY = "comic-wall-collection-sort";
const FAVORITE_STATUS_FILTERS = [
  { key: "all", label: "全部" },
  { key: "ordered", label: "待到货" },
  { key: "in_hand", label: "已到手" },
  { key: "reading", label: "在读" },
  { key: "graded", label: "已评级" },
  { key: "signed", label: "有签名" },
  { key: "unpaid", label: "待付" },
  { key: "missing_cover", label: "缺封面" },
] as const;
type FavoriteStatusFilter = (typeof FAVORITE_STATUS_FILTERS)[number]["key"];
const FAVORITE_PUBLISHER_ZONE_ORDER = [
  "DC", "Marvel", "Image", "Dark Horse", "IDW", "BOOM!", "Dynamite", "Titan",
] as const;
const FAVORITE_NAME_COLLATOR = new Intl.Collator("zh-CN-u-co-pinyin", {
  numeric: true,
  sensitivity: "base",
});

function readStoredFavoriteSort(): FavoriteSort {
  try {
    const value = window.localStorage.getItem(FAVORITE_SORT_STORAGE_KEY);
    if (FAVORITE_SORTS.some((sort) => sort.key === value)) {
      return value as FavoriteSort;
    }
  } catch {
    // Storage denied: use the default sort.
  }
  return "series";
}

function favoriteSortableName(name: string): string {
  return name.replace(/^\s*(?:the|a|an)\s+/i, "").trim();
}

function favoritePublisherZone(item: Release): string {
  const raw = (item.publisher_label ?? item.publisher ?? "").trim();
  const lower = raw.toLowerCase();
  if (!raw) return "其他";
  if (lower === "dc" || lower === "dc comics") return "DC";
  if (lower === "marvel" || lower === "marvel comics" || raw === "漫威") return "Marvel";
  if (lower.startsWith("image")) return "Image";
  if (lower.startsWith("dark horse")) return "Dark Horse";
  if (lower.startsWith("idw")) return "IDW";
  if (lower.startsWith("boom")) return "BOOM!";
  if (lower.startsWith("dynamite")) return "Dynamite";
  if (lower.startsWith("titan")) return "Titan";
  if (lower === "other") return "其他";
  return raw;
}

const PURCHASE_STAGES = [
  { key: "ordered", label: "待到货" },
  { key: "arrived", label: "已到货" },
  { key: "reading", label: "在读" },
  { key: "read", label: "已读完" },
] as const;
type PurchaseStage = (typeof PURCHASE_STAGES)[number]["key"];
const PURCHASE_STAGE_LABEL: Record<PurchaseStage, string> = Object.fromEntries(
  PURCHASE_STAGES.map((stage) => [stage.key, stage.label]),
) as Record<PurchaseStage, string>;
const PURCHASE_CURRENCIES = ["USD", "CNY", "HKD", "JPY", "EUR"] as const;
type PurchaseCurrency = (typeof PURCHASE_CURRENCIES)[number];
const PURCHASE_CURRENCY_LABEL: Record<PurchaseCurrency, string> = {
  USD: "USD 美元 $",
  CNY: "CNY 人民币 ¥",
  HKD: "HKD 港币 HK$",
  JPY: "JPY 日元 JP¥",
  EUR: "EUR 欧元 €",
};
const PURCHASE_GRADING_COMPANIES = ["CGC", "CBCS", "PGX"] as const;
type PurchaseGradingCompany = (typeof PURCHASE_GRADING_COMPANIES)[number];
const PURCHASE_SIGNATURE_AUTHS = ["SS", "COA", "未认证"] as const;
type PurchaseSignatureAuth = (typeof PURCHASE_SIGNATURE_AUTHS)[number];
const PURCHASE_CONDITION_GRADES = [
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
] as const;
type PurchaseConditionGrade = (typeof PURCHASE_CONDITION_GRADES)[number];
const PURCHASE_CONDITION_LABEL: Record<PurchaseConditionGrade, string> = {
  NM: "近全新",
  "NM-": "",
  "VF/NM": "",
  VF: "很好",
  "VF-": "",
  "FN/VF": "",
  FN: "好",
  "FN-": "",
  VG: "一般",
  GD: "较差",
  FR: "差",
  PR: "很差",
};
// 漫画墙预设清单：来自 docs/漫画墙预设选项与逻辑名称.md。
// 这些是输入联想，不是强制枚举；用户仍可手填自己的出版社 / 变体 / 渠道。
const PUBLISHER_PRESETS = [
  "DC", "Marvel", "Image", "Dark Horse", "IDW", "BOOM!", "Dynamite", "Titan",
] as const;
const VARIANT_NAME_PRESETS = [
  "主封面", "Cover A", "Cover B", "Cover C", "Cover D",
  "卡纸变体", "激励版", "店家独占", "漫展限定", "画师限定",
] as const;
const PURCHASE_CHANNEL_PRESETS = [
  "PandaComics", "SharkComics", "闲鱼卖家", "Midtown Comics", "eBay",
  "淘宝", "线下店", "群友转让", "其他",
] as const;

// 系列默认收纳时只露出一张封面；不显示标题、变体、价格等完整卡片。
function CollapsedSeriesCover({
  item,
  count,
  onExpand,
}: {
  item: Release;
  count: number;
  onExpand: () => void;
}) {
  const marked = purchasedVariants(item);
  const markedCover =
    marked.find((variant) => variantCoverSrc(variant) !== null) ??
    marked[0] ??
    null;
  const coverSrc = markedCover
    ? variantCoverSrc(markedCover)
    : releaseCoverSrc(item);
  const [coverFailed, onCoverError] = useImageFailed(coverSrc);
  return (
    <button
      type="button"
      onClick={onExpand}
      aria-label={`展开系列，查看 ${count} 本；当前封面《${item.title}》`}
      className={`block w-24 shrink-0 overflow-hidden rounded-lg bg-[var(--bg)] ${
        coverSrc && !coverFailed
          ? "border border-[var(--ink)] shadow-[3px_3px_0_0_var(--shadow)]"
          : "border border-dashed border-[var(--line)]"
      }`}
    >
      <span className="block aspect-[480/738] w-full">
        {coverSrc && !coverFailed ? (
          <img
            src={coverSrc}
            alt={`《${item.title}》封面`}
            loading="lazy"
            decoding="async"
            onError={onCoverError}
            className="h-full w-full object-cover object-center"
          />
        ) : (
          <span className="flex h-full w-full items-center justify-center p-2 text-center text-xs font-bold text-[var(--dim)]">
            暂无封面
          </span>
        )}
      </span>
    </button>
  );
}

const FavoriteCard = memo(function FavoriteCard({
  item,
  removing,
  onOpen,
  onRemove,
  selectable = false,
  selected = false,
  onSelect,
}: {
  item: Release;
  removing: boolean;
  onOpen: (id: number) => void;
  onRemove: () => void;
  selectable?: boolean;
  selected?: boolean;
  onSelect?: () => void;
}) {
  const queryClient = useQueryClient();
  const [quickError, setQuickError] = useState("");
  const currentStage = item.purchase_record?.stage ?? "ordered";
  const nextStage: PurchaseStage | null =
    currentStage === "ordered"
      ? "arrived"
      : currentStage === "arrived"
        ? "reading"
        : currentStage === "reading"
          ? "read"
          : null;
  const quickStage = useMutation({
    mutationFn: (stage: PurchaseStage) =>
      api.set_purchase_record({
        title: item.title,
        release_date: item.release_date,
        stage,
      }),
    onSuccess: async () => {
      setQuickError("");
      await queryClient.invalidateQueries({ queryKey: ["releases"] });
    },
    onError: () => setQuickError("状态没保存上，再试一次。"),
  });
  const [locgBusy, setLocgBusy] = useState(false);
  const [locgNotice, setLocgNotice] = useState("");
  const needsLocgMeta =
    Boolean(item.locg_id) &&
    (!(item.creators ?? "").trim() ||
      item.variants.some((variant) => !(variant.artist ?? "").trim()));
  const runLocgEnrich = async () => {
    setLocgBusy(true);
    setLocgNotice("");
    try {
      const result = await enrichLocgTitle(item.title);
      setLocgNotice(result.message || "LOCG 补全已完成。");
      await queryClient.invalidateQueries({ queryKey: ["releases"] });
    } catch (error) {
      setLocgNotice(
        `LOCG 补全失败：${String((error as Error)?.message ?? error)}`,
      );
    } finally {
      setLocgBusy(false);
    }
  };
  const marked = purchasedVariants(item);
  // 只展示你确定购入的那张封面（可能是 Cover B/C 变体），不拿主封面
  // 顶替；多张确定购入了也只用一张（优先有图的那张）。没图的标记显示
  // 「暂无封面」，不借别的封面。
  const markedCover =
    marked.find((variant) => variantCoverSrc(variant) !== null) ??
    marked[0] ??
    null;
  const coverSrc = markedCover
    ? variantCoverSrc(markedCover)
    : releaseCoverSrc(item);
  const [coverFailed, onCoverError] = useImageFailed(coverSrc);
  const deadline = focDeadline(item.foc_date);
  return (
    <article
      aria-label={`已收藏：《${item.title}》`}
      className="rounded-xl border border-[var(--line)] bg-[var(--surface)] p-3"
    >
      {selectable && (
        <label className="mb-2 flex min-h-9 items-center gap-2 text-xs font-bold">
          <input
            type="checkbox"
            checked={selected}
            onChange={() => onSelect?.()}
            aria-label={`批量选择《${item.title}》`}
            className="h-4 w-4"
          />
          {selected ? "已选入批量操作" : "勾选这本"}
        </label>
      )}
      <div className="flex gap-3">
        <button
          type="button"
          onClick={() => onOpen(item.id)}
          aria-label={`查看《${item.title}》详情和变体封面`}
          className={`block w-24 shrink-0 self-start overflow-hidden rounded-lg bg-[var(--bg)] ${
            coverSrc && !coverFailed
              ? "border border-[var(--ink)] shadow-[3px_3px_0_0_var(--shadow)]"
              : "border border-dashed border-[var(--line)]"
          }`}
        >
          <span className="block aspect-[480/738] w-full">
            {coverSrc && !coverFailed ? (
              <img
                src={coverSrc}
                alt={
                  markedCover
                    ? `《${item.title}》${markedCover.name} 封面`
                    : `《${item.title}》封面`
                }
                loading="lazy"
                decoding="async"
                onError={onCoverError}
                className="h-full w-full object-cover object-center"
              />
            ) : (
              <span className="flex h-full w-full items-center justify-center p-2 text-center text-xs font-bold text-[var(--dim)]">
                {markedCover
                  ? `${markedCover.name} 暂无封面`
                  : "暂无封面"}
              </span>
            )}
          </span>
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <PublisherBadge
              publisher={item.publisher}
              label={
                item.publisher === "Other"
                  ? item.publisher_label
                  : item.publisher === "DC"
                    ? "DC"
                    : "MARVEL"
              }
            />
            <span className="rounded-md border border-[var(--line)] px-1.5 py-0.5 text-xs font-bold">
              {item.kind}
            </span>
          </div>
          <button
            type="button"
            onClick={() => onOpen(item.id)}
            className="mt-1 block w-full text-left"
            aria-label={`查看《${item.title}》详情`}
          >
            <h3 className="font-display text-[17px] leading-snug">
              {item.title}
            </h3>
          </button>
          <p className="mt-1.5 flex flex-wrap items-center gap-1 text-xs text-[var(--dim)]">
            <span className="font-bold">已确定购入</span>
            {marked.map((variant) => (
              <span
                key={variant.name}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-bold whitespace-nowrap"
                style={{
                  backgroundColor: "var(--accent)",
                  color: "var(--on-accent)",
                }}
              >
                <CheckIcon className="h-3.5 w-3.5" />
                {variant.name}
              </span>
            ))}
          </p>
          <p className="mt-1.5 flex flex-wrap items-center gap-x-1 gap-y-0.5 text-xs text-[var(--dim)] tabular-nums">
            {deadline && <span>预定截止 {formatDate(deadline)} ·</span>}
            <FocStatusLabel item={item} />
          </p>
        </div>
      </div>
      <dl className="mt-3 grid grid-cols-2 gap-2">
        <div className="rounded-lg border border-[var(--line)] bg-[var(--bg)] px-2.5 py-2">
          <dt className="text-[11px] font-bold text-[var(--dim)]">讨论度</dt>
          <dd className="mt-0.5 flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
            {item.buzz_score !== null ? (
              <>
                <span className="font-display text-xl leading-none tabular-nums">
                  {item.buzz_score}
                </span>
                {item.buzz_label && (
                  <span className="text-xs font-bold">{item.buzz_label}</span>
                )}
              </>
            ) : (
              <span className="text-xs font-bold text-[var(--dim)]">
                待补查
              </span>
            )}
          </dd>
        </div>
        <div className="rounded-lg border border-[var(--line)] bg-[var(--bg)] px-2.5 py-2">
          <dt className="flex items-center gap-1 text-[11px] font-bold text-[var(--dim)]">
            <span
              className="inline-flex"
              style={{ color: "var(--appreciation)" }}
            >
              <TrendIcon className="h-3.5 w-3.5" />
            </span>
            升值空间
          </dt>
          <dd className="mt-0.5 flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
            {item.appreciation_score !== null && item.appreciation_label ? (
              <>
                <span className="font-display text-xl leading-none tabular-nums">
                  {item.appreciation_score}
                </span>
                <span className="text-xs font-bold">
                  {item.appreciation_label}
                </span>
              </>
            ) : (
              <span className="text-xs font-bold text-[var(--dim)]">
                {item.appreciation_in_batch ? "评估中" : "待评"}
              </span>
            )}
          </dd>
        </div>
      </dl>
      <div className="mt-2.5 flex flex-wrap items-center gap-2 border-t border-[var(--line)] pt-2">
        <span className="min-w-0 text-xs text-[var(--dim)] tabular-nums">
          发售 {formatDate(item.release_date)}
        </span>
        <button
          type="button"
          aria-pressed
          aria-label={`移出已收藏《${item.title}》，只是取消确定购入，想预定星标不受影响`}
          onClick={onRemove}
          disabled={removing}
          className="ml-auto inline-flex min-h-11 shrink-0 items-center justify-center gap-1.5 rounded-full border border-[var(--ink)] bg-[var(--chip)] px-3.5 text-[13px] font-bold whitespace-nowrap transition-opacity disabled:opacity-60"
        >
          <CheckIcon />
          {removing ? "移除中…" : "已收藏"}
        </button>
      </div>
      {nextStage && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <span className="text-xs text-[var(--dim)]">
            当前：{PURCHASE_STAGE_LABEL[currentStage]}
          </span>
          <button
            type="button"
            onClick={() => quickStage.mutate(nextStage)}
            disabled={quickStage.isPending}
            aria-label={`把《${item.title}》标记为${PURCHASE_STAGE_LABEL[nextStage]}`}
            className="min-h-9 rounded-full border border-[var(--line)] bg-[var(--chip)] px-3 text-xs font-bold disabled:opacity-60"
          >
            {quickStage.isPending
              ? "保存中…"
              : `标记${PURCHASE_STAGE_LABEL[nextStage]}`}
          </button>
          {quickError && (
            <span role="alert" className="text-xs font-bold text-[var(--marvel)]">
              {quickError}
            </span>
          )}
        </div>
      )}
      {needsLocgMeta && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void runLocgEnrich()}
            disabled={locgBusy}
            aria-label={`用 LOCG 补全《${item.title}》缺失的画师和编剧`}
            className="min-h-9 rounded-full border border-[var(--line)] bg-[var(--chip)] px-3 text-xs font-bold disabled:opacity-60"
          >
            {locgBusy ? "LOCG 查询中…" : "LOCG 补画师/编剧"}
          </button>
          <span className="text-[11px] text-[var(--dim)]">
            只补空白的画师 / 编剧；不补封面、不改价格
          </span>
        </div>
      )}
      {locgNotice && (
        <p role="status" className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
          {locgNotice}
        </p>
      )}
      <PurchaseRecordForm item={item} />
    </article>
  );
});

type TitleSuggestion = {
  key: string;
  value: string;
  label: string;
  sub: string;
  aliases: string[];
  publisher?: string;
  series?: string;
};

const TITLE_SUGGESTION_ALIASES = [
  { en: "Absolute Batman", zh: "绝对蝙蝠侠" },
  { en: "Absolute Superman", zh: "绝对超人" },
  { en: "Absolute Wonder Woman", zh: "绝对神奇女侠" },
  { en: "Absolute Flash", zh: "绝对闪电侠" },
  { en: "Absolute Green Lantern", zh: "绝对绿灯侠" },
  { en: "Absolute Martian Manhunter", zh: "绝对火星猎人" },
] as const;

function buildTitleSuggestions(
  query: string,
  releases: ReleasesData | undefined,
  wall: Wall | undefined,
): TitleSuggestion[] {
  const q = normalizeSearchText(query);
  if (q.length < 2) return [];
  const candidates = new Map<string, TitleSuggestion>();
  const add = (candidate: Omit<TitleSuggestion, "key">) => {
    const key = normalizeSearchText(candidate.value);
    if (!key || candidates.has(key)) return;
    candidates.set(key, { ...candidate, key });
  };
  const addRelease = (item: ReleasesData["items"][number], favorite: boolean) =>
    add({
      value: item.title,
      label: item.title,
      sub: `${favorite ? "已收藏" : "新刊日历"} · ${item.publisher_label}`,
      aliases: [
        item.title,
        item.series_preference ?? "",
        item.character ?? "",
      ],
      publisher: item.publisher_label,
      series: item.series_preference ?? undefined,
    });
  // 候选来源顺序：新刊日历 → 已收藏 → 推荐墙 → 经典池 60 本 → 偏好角色/系列 → 中英别名。
  for (const item of releases?.items ?? []) {
    if (purchasedCount(item) === 0) addRelease(item, false);
  }
  for (const item of releases?.items ?? []) {
    if (purchasedCount(item) > 0) addRelease(item, true);
  }
  for (const item of wall?.items ?? []) {
    const zh = (item.title_zh ?? "").trim();
    const en = (item.title_en ?? "").trim();
    const cleanZh = zh.replace(/\s*[（(]暂译[）)]\s*$/g, "").trim() || zh;
    if (cleanZh || en) {
      add({
        value: cleanZh || en,
        label: cleanZh || en,
        sub: `推荐墙${en ? ` · ${en}` : ""}`,
        aliases: [cleanZh, zh, en].filter(Boolean),
        publisher: item.publisher,
      });
    }
  }
  for (const entry of CLASSIC_POOL) {
    const zh = (entry.title_cn ?? "").trim();
    const en = (entry.title_en ?? "").trim();
    if (!zh && !en) continue;
    add({
      value: zh || en,
      label: zh || en,
      sub: `经典池 60 本${en ? ` · ${en}` : ""}`,
      aliases: [
        zh,
        en,
        entry.characters ?? "",
        entry.writer ?? "",
        entry.artist ?? "",
      ].filter(Boolean),
      publisher: entry.publisher || undefined,
    });
  }
  for (const name of wall?.preferences?.dc ?? []) {
    add({
      value: name,
      label: name,
      sub: "偏好角色 · DC",
      aliases: [name],
      publisher: "DC",
    });
  }
  for (const name of wall?.preferences?.marvel ?? []) {
    add({
      value: name,
      label: name,
      sub: "偏好角色 · Marvel",
      aliases: [name],
      publisher: "Marvel",
    });
  }
  for (const name of wall?.preferences?.series ?? []) {
    add({
      value: name,
      label: name,
      sub: "偏好系列",
      aliases: [name],
      series: name,
    });
  }
  for (const hint of TITLE_SUGGESTION_ALIASES) {
    add({
      value: hint.en,
      label: hint.en,
      sub: `${hint.zh} · 预设别名`,
      aliases: [hint.en, hint.zh],
    });
  }
  const scored = [...candidates.values()]
    .map((candidate) => ({
      candidate,
      tier: searchTierForFields(query, candidate.aliases),
    }))
    .filter((entry) => entry.tier > 0);
  const hasStrong = scored.some((entry) => entry.tier <= 3);
  return scored
    .filter((entry) => !hasStrong || entry.tier !== 6)
    .sort(
      (a, b) =>
        a.tier - b.tier ||
        a.candidate.label.length - b.candidate.label.length ||
        a.candidate.label.localeCompare(b.candidate.label),
    )
    .slice(0, 8)
    .map((entry) => entry.candidate);
}

// 购买台账 / 到货阅读：已收藏的刊才会看到。字段都可留空；留空 = null。
function ManualCollectionForm({
  onCancel,
  onDone,
}: {
  onCancel: () => void;
  onDone: (title: string) => void;
}) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [titleQuery, setTitleQuery] = useState("");
  const [publisherQuery, setPublisherQuery] = useState("");
  const [seriesQuery, setSeriesQuery] = useState("");
  const [titleSuggestionsOpen, setTitleSuggestionsOpen] = useState(false);
  const [titleSuggestionIndex, setTitleSuggestionIndex] = useState(-1);
  const titleSuggestions = buildTitleSuggestions(
    titleQuery,
    queryClient.getQueryData<ReleasesData>(["releases"]),
    queryClient.getQueryData<Wall>(["recommendations"]),
  );
  const manualSeriesOptions = Array.from(
    new Set([
      ...(queryClient.getQueryData<Wall>(["recommendations"])?.preferences
        .series ?? []),
      ...(queryClient.getQueryData<ReleasesData>(["releases"])?.items ?? []).map(
        (item) => (item.series_preference ?? "").trim(),
      ),
    ]),
  )
    .filter(Boolean)
    .slice(0, 100);
  const pickTitleSuggestion = (suggestion: TitleSuggestion) => {
    setTitleQuery(suggestion.value);
    if (!publisherQuery.trim() && suggestion.publisher) {
      setPublisherQuery(suggestion.publisher);
    }
    if (!seriesQuery.trim() && suggestion.series) {
      setSeriesQuery(suggestion.series);
    }
    setTitleSuggestionsOpen(false);
    setTitleSuggestionIndex(-1);
  };
  const fieldClass =
    "mt-1 block min-h-11 w-full rounded-lg border border-[var(--line)] bg-[var(--bg)] px-2.5 text-sm text-[var(--text)]";
  return (
    <form
      className="mt-3 rounded-xl border border-[var(--ink)] bg-[var(--surface)] p-3"
      onSubmit={async (event) => {
        event.preventDefault();
        const fd = new FormData(event.currentTarget);
        const text = (name: string) => String(fd.get(name) ?? "").trim();
        const title = text("title");
        const publisher = text("publisher");
        const series = text("series_preference");
        const releaseDate = text("release_date");
        const variantName = text("variant_name") || "主封面";
        const artist = text("artist");
        const locgRaw = text("locg_id");
        const locgDigits =
          locgRaw.match(/\/comic\/(\d+)/)?.[1] ??
          (/^\d+$/.test(locgRaw) ? locgRaw : "");
        const locgId = locgDigits || locgRaw;
        const edition = text("edition");
        const coverStatus = text("cover_status");
        const purchasedAt = text("purchased_at");
        const channel = text("channel");
        const priceText = text("price");
        const price = priceText ? Number(priceText) : null;
        if (!title) return setError("先填书名。");
        if (!publisher) return setError("先填出版社；独立刊可写出版社名。");
        if (!/^\d{4}-\d{2}-\d{2}$/.test(releaseDate)) {
          return setError("发售日期要填 YYYY-MM-DD。");
        }
        if (price !== null && (!Number.isFinite(price) || price < 0 || price > 100000)) {
          return setError("入手价填 0–100000 的数字，可不填。");
        }
        const duplicate = queryClient
          .getQueryData<ReleasesData>(["releases"])
          ?.items.find(
            (release) =>
              release.title.trim().toLowerCase() === title.toLowerCase() &&
              release.release_date === releaseDate,
          );
        if (duplicate) {
          return setError("这个书名 + 发售日已经在日历或已收藏里了，请直接在对应条目的购买记录里改。");
        }
        setBusy(true);
        setError("");
        try {
          const coverEntry = fd.get("cover");
          let coverBase64: string | undefined;
          let coverContentType: string | undefined;
          if (coverEntry instanceof File && coverEntry.size > 0) {
            if (coverEntry.size > 9_000_000) {
              throw new Error("封面图片太大，请压到 9MB 以内再添加。");
            }
            const dataUrl = await new Promise<string>((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(String(reader.result));
              reader.onerror = () => reject(new Error("封面文件读不出来。"));
              reader.readAsDataURL(coverEntry);
            });
            const comma = dataUrl.indexOf(",");
            coverBase64 = dataUrl.slice(comma + 1);
            coverContentType = coverEntry.type || "image/png";
          }
          await api.add_release({
            title,
            publisher,
            ...(series ? { series_preference: series } : {}),
            release_date: releaseDate,
            kind: "单刊",
            manual: true,
            source_name: locgDigits ? "LOCG" : "手动添加",
            source_url: locgDigits
              ? `https://leagueofcomicgeeks.com/comic/${locgDigits}`
              : `https://manual-entry.invalid/${encodeURIComponent(title).slice(0, 200)}`,
            ...(locgId ? { locg_id: locgId } : {}),
            ...(edition ? { edition } : {}),
            ...(coverStatus
              ? {
                  cover_status: coverStatus as
                    | "covered"
                    | "pending"
                    | "unpublished",
                }
              : {}),
            variants: [
              {
                name: variantName,
                ...(artist ? { artist } : {}),
                ...(coverBase64
                  ? {
                      cover_base64: coverBase64,
                      cover_content_type: coverContentType,
                    }
                  : {}),
              },
            ],
          });
          await api.set_variant_purchased({
            title,
            release_date: releaseDate,
            variant_name: variantName,
            purchased: true,
          });
          await api.set_purchase_record({
            title,
            release_date: releaseDate,
            ...(purchasedAt ? { purchased_at: purchasedAt } : {}),
            ...(price !== null ? { price } : {}),
            currency: text("currency") as PurchaseCurrency,
            ...(channel ? { channel } : {}),
          });
          await queryClient.invalidateQueries({ queryKey: ["releases"] });
          onDone(title);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-display text-base">手动添加已收藏刊物</h3>
        <button
          type="button"
          onClick={onCancel}
          className="min-h-11 rounded-full border border-[var(--line)] bg-[var(--chip)] px-3 text-xs font-bold"
        >
          取消
        </button>
      </div>
      <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
        漫展 / 店家 / 画师限定可自己录入；书名 + 出版社 + 发售日必填，其余可之后在购买记录里补。保存后自动进「已收藏」并创建购买台账。手动添加只保存你填写的内容，不会自动查询封面、价格或估值；填了 LOCG 编号的，保存后可在收藏卡上点「LOCG 补画师/编剧」，只补空白的画师 / 编剧（不补封面）。查不到会显示无数据。
      </p>
      <div className="mt-3 grid gap-2 sm:grid-cols-2">
        <label className="text-xs font-bold text-[var(--dim)] sm:col-span-2">
          书名 *
          <input
            name="title"
            required
            maxLength={300}
            autoFocus
            autoComplete="off"
            value={titleQuery}
            onChange={(event) => {
              const value = event.target.value;
              setTitleQuery(value);
              setTitleSuggestionIndex(-1);
              setTitleSuggestionsOpen(
                normalizeSearchText(value).length >= 2 && value.length > 0,
              );
            }}
            onFocus={() => {
              if (normalizeSearchText(titleQuery).length >= 2) {
                setTitleSuggestionsOpen(true);
              }
              setTitleSuggestionIndex(-1);
            }}
            onKeyDown={(event) => {
              if (!titleSuggestionsOpen || titleSuggestions.length === 0) return;
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setTitleSuggestionIndex((index) =>
                  index < 0 ? 0 : (index + 1) % titleSuggestions.length,
                );
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setTitleSuggestionIndex((index) =>
                  index <= 0 ? titleSuggestions.length - 1 : index - 1,
                );
              } else if (event.key === "Enter" && titleSuggestionIndex >= 0) {
                event.preventDefault();
                pickTitleSuggestion(titleSuggestions[titleSuggestionIndex]!);
              } else if (event.key === "Escape") {
                setTitleSuggestionsOpen(false);
                setTitleSuggestionIndex(-1);
              }
            }}
            placeholder="如 Chainkata #3 / 输入 Abs 或 绝对超"
            aria-label="书名，输入时显示模糊联想"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={titleSuggestionsOpen && titleSuggestions.length > 0}
            aria-controls="title-suggestion-listbox"
            aria-activedescendant={
              titleSuggestionsOpen && titleSuggestionIndex >= 0
                ? `title-suggestion-option-${titleSuggestionIndex}`
                : undefined
            }
            className={fieldClass}
          />
        </label>
        {titleSuggestionsOpen && titleSuggestions.length > 0 && (
          <div className="sm:col-span-2">
            <p className="text-xs font-bold text-[var(--dim)]">
              模糊联想 · 点一行回填书名
            </p>
            <div
              id="title-suggestion-listbox"
              role="listbox"
              aria-label="书名模糊联想"
              className="mt-1 max-h-56 overflow-y-auto rounded-lg border border-[var(--line)] bg-[var(--bg)] p-1"
            >
              {titleSuggestions.map((suggestion, index) => (
                <button
                  key={suggestion.key}
                  type="button"
                  id={`title-suggestion-option-${index}`}
                  role="option"
                  aria-selected={index === titleSuggestionIndex}
                  onMouseEnter={() => setTitleSuggestionIndex(index)}
                  onClick={() => pickTitleSuggestion(suggestion)}
                  className={`flex min-h-11 w-full flex-col items-start justify-center rounded-md px-2 py-1 text-left ${
                    index === titleSuggestionIndex ? "bg-[var(--chip)]" : "hover:bg-[var(--chip)]"
                  }`}
                >
                  <span className="text-sm font-bold text-[var(--text)]">
                    {suggestion.label}
                  </span>
                  {suggestion.sub && (
                    <span className="text-xs text-[var(--dim)]">
                      {suggestion.sub}
                    </span>
                  )}
                </button>
              ))}
            </div>
          </div>
        )}
        <label className="text-xs font-bold text-[var(--dim)]">
          出版社 *
          <input name="publisher" required maxLength={50} list="manual-publisher-options" placeholder="如 Image / 独立出版" value={publisherQuery} onChange={(event) => setPublisherQuery(event.target.value)} className={fieldClass} />
          <datalist id="manual-publisher-options">
            {PUBLISHER_PRESETS.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
        </label>
        <label className="text-xs font-bold text-[var(--dim)]">
          系列（可不填）
          <input name="series_preference" list="manual-series-suggestions" maxLength={100} value={seriesQuery} onChange={(event) => setSeriesQuery(event.target.value)} placeholder="如 Absolute Superman / 绝对超人" className={fieldClass} />
          <datalist id="manual-series-suggestions">
            {manualSeriesOptions.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
        </label>
        <label className="text-xs font-bold text-[var(--dim)]">
          发售日 *
          <input type="date" name="release_date" required defaultValue={todayLocal()} className={fieldClass} />
        </label>
        <label className="text-xs font-bold text-[var(--dim)]">
          变体名
          <input name="variant_name" maxLength={50} defaultValue="主封面" list="manual-variant-options" placeholder="主封面 / Cover B" className={fieldClass} />
          <datalist id="manual-variant-options">
            {VARIANT_NAME_PRESETS.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
        </label>
        <label className="text-xs font-bold text-[var(--dim)]">
          画师（可不填）
          <input name="artist" maxLength={100} placeholder="变体画师" className={fieldClass} />
        </label>
        <label className="text-xs font-bold text-[var(--dim)]">
          LOCG 编号（可不填）
          <input name="locg_id" maxLength={80} placeholder="LOCG 详情页 /comic/ 后的数字" className={fieldClass} />
          <span className="mt-1 block text-[11px] font-normal text-[var(--dim)]">
            可填纯数字或整条 /comic/ 链接；保存后卡片上才有「LOCG 补画师/编剧」。
          </span>
        </label>
        <label className="text-xs font-bold text-[var(--dim)]">
          版次（可不填）
          <input name="edition" maxLength={100} placeholder="如 First Printing / 2nd Printing" className={fieldClass} />
        </label>
        <label className="text-xs font-bold text-[var(--dim)]">
          封面状态（可不填）
          <select name="cover_status" defaultValue="" className={fieldClass}>
            <option value="">未指定</option>
            <option value="covered">已公布有图</option>
            <option value="pending">待补</option>
            <option value="unpublished">未公布</option>
          </select>
        </label>
        <label className="text-xs font-bold text-[var(--dim)]">
          入手价（可不填）
          <input type="number" name="price" min="0" max="100000" step="0.01" inputMode="decimal" placeholder="如 24.99" className={fieldClass} />
        </label>
        <label className="text-xs font-bold text-[var(--dim)]">
          币种
          <select name="currency" defaultValue="USD" className={fieldClass}>
            {PURCHASE_CURRENCIES.map((currency) => (
              <option key={currency} value={currency}>{PURCHASE_CURRENCY_LABEL[currency]}</option>
            ))}
          </select>
        </label>
        <label className="text-xs font-bold text-[var(--dim)]">
          入手日期（可不填）
          <input type="date" name="purchased_at" defaultValue="" className={fieldClass} />
        </label>
        <label className="text-xs font-bold text-[var(--dim)]">
          渠道（可不填）
          <input name="channel" maxLength={100} list="manual-channel-options" placeholder="漫展 / 店家 / 跑团…" className={fieldClass} />
          <datalist id="manual-channel-options">
            {PURCHASE_CHANNEL_PRESETS.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
        </label>
        <label className="text-xs font-bold text-[var(--dim)] sm:col-span-2">
          封面图片（可选，本地图片，≤9MB）
          <input type="file" name="cover" accept="image/png,image/jpeg,image/webp" className="mt-1 block min-h-11 w-full text-xs text-[var(--dim)] file:mr-3 file:min-h-11 file:rounded-lg file:border file:border-[var(--line)] file:bg-[var(--chip)] file:px-3 file:text-xs file:font-bold" />
        </label>
      </div>
      {error && <p role="alert" className="mt-2 text-sm font-bold text-[var(--marvel)]">{error}</p>}
      <button
        type="submit"
        disabled={busy}
        className="mt-3 min-h-11 rounded-lg border border-[var(--ink)] bg-[var(--accent)] px-4 text-sm font-bold text-[var(--on-accent)] disabled:opacity-60"
      >
        {busy ? "添加中…" : "添加到已收藏"}
      </button>
    </form>
  );
}

function PurchaseRecordForm({ item }: { item: Release }) {
  const queryClient = useQueryClient();
  const [notice, setNotice] = useState("");
  const record = item.purchase_record;
  const [gradingOn, setGradingOn] = useState(
    record?.grading_company != null ||
      record?.grade != null ||
      record?.cert_number != null,
  );
  const [signingOn, setSigningOn] = useState(
    record?.signed_by != null || record?.signature_auth != null,
  );
  const save = useMutation({
    mutationFn: (args: Parameters<typeof api.set_purchase_record>[0]) =>
      api.set_purchase_record(args),
    onSuccess: async () => {
      setNotice("已保存");
      await queryClient.invalidateQueries({ queryKey: ["releases"] });
    },
    onError: () => setNotice("没保存上，再试一次"),
  });
  const fieldClass =
    "mt-1 block min-h-11 w-full rounded-lg border border-[var(--line)] bg-[var(--bg)] px-2.5 text-sm text-[var(--text)]";
  return (
    <details className="mt-2.5 border-t border-[var(--line)] pt-2">
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-x-2 text-xs text-[var(--dim)] [&::-webkit-details-marker]:hidden">
        <span className="font-bold">购买记录 / 到货阅读</span>
        <span className="font-bold text-[var(--text)]">
          {PURCHASE_STAGE_LABEL[record?.stage ?? "ordered"]}
        </span>
        {record?.price !== null && record?.price !== undefined && (
          <span className="tabular-nums">
            登记价 {formatPurchaseMoney(Math.round(record.price * 100), record.currency ?? "USD")}
          </span>
        )}
        {record?.grading_company && record.grade != null && (
          <span className="font-bold">
            {record.grading_company} {record.grade}
          </span>
        )}
        {record?.signed_by && <span className="font-bold">签名</span>}
        {record?.storage_location && (
          <span>位置 {record.storage_location}</span>
        )}
        {(record?.quantity ?? 1) > 1 && <span>×{record?.quantity}</span>}
        <span className="ml-auto text-[var(--text)]">展开登记 ›</span>
      </summary>
      <form
        className="mt-2 grid gap-2 sm:grid-cols-2"
        onSubmit={(event) => {
          event.preventDefault();
          const fd = new FormData(event.currentTarget);
          const text = (name: string) => String(fd.get(name) ?? "").trim();
          const num = (name: string) => {
            const raw = text(name);
            if (!raw) return null;
            const value = Number(raw);
            return Number.isFinite(value) ? value : null;
          };
          // 未勾选 = 整组不展开：即使旧值还在，也提交 null 清掉。
          const gradingCompany = gradingOn
            ? text("grading_company") || null
            : null;
          const grade = gradingOn ? num("grade") : null;
          const certNumber = gradingOn ? text("cert_number") || null : null;
          if (
            gradingOn &&
            (gradingCompany === null || grade === null || certNumber === null)
          ) {
            setNotice("已勾选评级：请填全评级机构、分数和证书号；取消勾选可清除评级。");
            return;
          }
          const signedBy = signingOn ? text("signed_by") || null : null;
          const signatureAuth = signingOn
            ? text("signature_auth") || null
            : null;
          if (signingOn && (signedBy === null || signatureAuth === null)) {
            setNotice("已勾选签名：请填全签名人和认证方式；取消勾选可清除签名。");
            return;
          }
          const quantity = num("quantity");
          save.mutate({
            title: item.title,
            release_date: item.release_date,
            purchased_at: text("purchased_at") || null,
            price: num("price"),
            channel: text("channel") || null,
            stage: (text("stage") || "ordered") as PurchaseStage,
            rating: num("rating"),
            note: text("note") || null,
            currency: (text("currency") || "USD") as PurchaseCurrency,
            grading_company: gradingCompany as PurchaseGradingCompany | null,
            grade,
            cert_number: certNumber,
            signed_by: signedBy,
            signature_auth: signatureAuth as PurchaseSignatureAuth | null,
            condition_grade: (text("condition_grade") ||
              null) as PurchaseConditionGrade | null,
            storage_location: text("storage_location") || null,
            quantity: quantity === null ? null : Math.trunc(quantity),
            unpaid_price: num("unpaid_price"),
            expected_arrival_date: text("expected_arrival_date") || null,
            sale_status: (text("sale_status") || "holding") as "holding" | "for_sale" | "sold",
            sold_price: num("sold_price"),
            sold_currency: (text("sold_currency") || "USD") as PurchaseCurrency,
            seller: text("seller") || null,
          });
        }}
      >
        <label className="text-xs font-bold text-[var(--dim)]">
          到货 / 阅读进度
          <select
            name="stage"
            defaultValue={record?.stage ?? "ordered"}
            className={fieldClass}
          >
            {PURCHASE_STAGES.map((stage) => (
              <option key={stage.key} value={stage.key}>
                {stage.label}
              </option>
            ))}
          </select>
        </label>
        <label className="text-xs font-bold text-[var(--dim)]">
          购买日期
          <input
            type="date"
            name="purchased_at"
            defaultValue={record?.purchased_at ?? ""}
            className={fieldClass}
          />
        </label>
        <label className="text-xs font-bold text-[var(--dim)]">
          实付金额
          <input
            type="number"
            name="price"
            min="0"
            step="0.01"
            inputMode="decimal"
            placeholder="如 3.99"
            defaultValue={record?.price ?? ""}
            className={fieldClass}
          />
        </label>
        <label className="text-xs font-bold text-[var(--dim)]">
          币种
          <select
            name="currency"
            defaultValue={record?.currency ?? "USD"}
            className={fieldClass}
          >
            {PURCHASE_CURRENCIES.map((currency) => (
              <option key={currency} value={currency}>
                {PURCHASE_CURRENCY_LABEL[currency]}
              </option>
            ))}
          </select>
        </label>
        <label className="text-xs font-bold text-[var(--dim)]">
          渠道
          <input
            type="text"
            name="channel"
            list={`purchase-channel-options-${item.id}`}
            placeholder="中城 / 本地店 / 网络…"
            defaultValue={record?.channel ?? ""}
            className={fieldClass}
          />
          <datalist id={`purchase-channel-options-${item.id}`}>
            {PURCHASE_CHANNEL_PRESETS.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
        </label>
        <label className="text-xs font-bold text-[var(--dim)]">
          个人评分
          <select
            name="rating"
            defaultValue={record?.rating ? String(record.rating) : ""}
            className={fieldClass}
          >
            <option value="">未评分</option>
            {[1, 2, 3, 4, 5].map((n) => (
              <option key={n} value={n}>
                {"★".repeat(n)} {n} / 5
              </option>
            ))}
          </select>
        </label>
        <p className="text-xs leading-relaxed text-[var(--dim)] sm:col-span-2">
          收藏品相（可选）：勾选「有评级」或「有签名」才展开对应字段，勾选后按该项填全；取消勾选并保存会清除对应信息。数量默认 1，实付按所选币种登记、不换汇。
        </p>
        <label className="flex min-h-11 items-center gap-2 text-xs font-bold text-[var(--dim)] sm:col-span-2">
          <input
            type="checkbox"
            checked={gradingOn}
            onChange={(event) => setGradingOn(event.target.checked)}
            className="h-4 w-4"
          />
          有评级（CGC / CBCS / PGX）
        </label>
        {gradingOn && (
          <>
        <label className="text-xs font-bold text-[var(--dim)]">
          评级机构
          <select
            name="grading_company"
            defaultValue={record?.grading_company ?? ""}
            className={fieldClass}
          >
            <option value="">未评级</option>
            {PURCHASE_GRADING_COMPANIES.map((company) => (
              <option key={company} value={company}>
                {company}
              </option>
            ))}
          </select>
        </label>
        <label className="text-xs font-bold text-[var(--dim)]">
          评级分数
          <input
            type="number"
            name="grade"
            min="0.5"
            max="10"
            step="0.1"
            inputMode="decimal"
            placeholder="如 9.8"
            defaultValue={record?.grade ?? ""}
            className={fieldClass}
          />
        </label>
        <label className="text-xs font-bold text-[var(--dim)]">
          证书编号
          <input
            type="text"
            name="cert_number"
            maxLength={60}
            placeholder="评级证书上的编号"
            defaultValue={record?.cert_number ?? ""}
            className={fieldClass}
          />
        </label>
          </>
        )}
        <label className="text-xs font-bold text-[var(--dim)]">
          品相
          <select
            name="condition_grade"
            defaultValue={record?.condition_grade ?? ""}
            className={fieldClass}
          >
            <option value="">未填写</option>
            {PURCHASE_CONDITION_GRADES.map((grade) => (
              <option key={grade} value={grade}>
                {grade}{PURCHASE_CONDITION_LABEL[grade] ? ` · ${PURCHASE_CONDITION_LABEL[grade]}` : ""}
              </option>
            ))}
          </select>
        </label>
        <label className="flex min-h-11 items-center gap-2 text-xs font-bold text-[var(--dim)] sm:col-span-2">
          <input
            type="checkbox"
            checked={signingOn}
            onChange={(event) => setSigningOn(event.target.checked)}
            className="h-4 w-4"
          />
          有签名（签名人 + 认证方式）
        </label>
        {signingOn && (
          <>
        <label className="text-xs font-bold text-[var(--dim)]">
          签名人
          <input
            type="text"
            name="signed_by"
            maxLength={200}
            placeholder="谁签的？"
            defaultValue={record?.signed_by ?? ""}
            className={fieldClass}
          />
        </label>
        <label className="text-xs font-bold text-[var(--dim)]">
          签名认证
          <select
            name="signature_auth"
            defaultValue={record?.signature_auth ?? ""}
            className={fieldClass}
          >
            <option value="">未填写</option>
            {PURCHASE_SIGNATURE_AUTHS.map((auth) => (
              <option key={auth} value={auth}>
                {auth}
              </option>
            ))}
          </select>
        </label>
          </>
        )}
        <label className="text-xs font-bold text-[var(--dim)]">
          存放位置
          <input
            type="text"
            name="storage_location"
            maxLength={100}
            placeholder="盒号 / 架位，如 A 盒 3 格"
            defaultValue={record?.storage_location ?? ""}
            className={fieldClass}
          />
        </label>
        <label className="text-xs font-bold text-[var(--dim)]">
          数量
          <input
            type="number"
            name="quantity"
            min="1"
            max="999"
            step="1"
            inputMode="numeric"
            defaultValue={record?.quantity ?? 1}
            className={fieldClass}
          />
        </label>
        <label className="text-xs font-bold text-[var(--dim)]">
          待付金额（可不填）
          <input type="number" name="unpaid_price" min="0" max="100000" step="0.01" inputMode="decimal" placeholder="未付清时填" defaultValue={record?.unpaid_price ?? ""} className={fieldClass} />
        </label>
        <label className="text-xs font-bold text-[var(--dim)]">
          预计到货日（可不填）
          <input type="date" name="expected_arrival_date" defaultValue={record?.expected_arrival_date ?? ""} className={fieldClass} />
        </label>
        <label className="text-xs font-bold text-[var(--dim)]">
          出售状态
          <select name="sale_status" defaultValue={record?.sale_status ?? "holding"} className={fieldClass}>
            <option value="holding">持有</option>
            <option value="for_sale">待出</option>
            <option value="sold">已出</option>
          </select>
        </label>
        <label className="text-xs font-bold text-[var(--dim)]">
          成交价（已出时填）
          <input type="number" name="sold_price" min="0" max="100000" step="0.01" inputMode="decimal" defaultValue={record?.sold_price ?? ""} className={fieldClass} />
        </label>
        <label className="text-xs font-bold text-[var(--dim)]">
          成交币种
          <select name="sold_currency" defaultValue={record?.sold_currency ?? "USD"} className={fieldClass}>
            {PURCHASE_CURRENCIES.map((currency) => (
              <option key={currency} value={currency}>{PURCHASE_CURRENCY_LABEL[currency]}</option>
            ))}
          </select>
        </label>
        <label className="text-xs font-bold text-[var(--dim)]">
          卖家（可不填）
          <input type="text" name="seller" maxLength={100} placeholder="卖家名 / 备注" defaultValue={record?.seller ?? ""} className={fieldClass} />
        </label>
        <label className="text-xs font-bold text-[var(--dim)] sm:col-span-2">
          短评
          <textarea
            name="note"
            rows={2}
            placeholder="读完后记一句…"
            defaultValue={record?.note ?? ""}
            className={`${fieldClass} py-2`}
          />
        </label>
        <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
          <button
            type="submit"
            disabled={save.isPending}
            className="min-h-11 rounded-lg border border-[var(--ink)] bg-[var(--accent)] px-4 text-sm font-bold text-[var(--on-accent)] disabled:opacity-60"
          >
            {save.isPending ? "保存中…" : "保存购买记录"}
          </button>
          {notice && (
            <span role="status" className="text-xs font-bold text-[var(--dim)]">
              {notice}
            </span>
          )}
        </div>
      </form>
    </details>
  );
}

const FavoritesView = memo(function FavoritesView({
  data,
  loading,
  error,
  onRetry,
  onOpenCalendar,
  favoriteArtists,
}: {
  data: ReleasesData | undefined;
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  onOpenCalendar: () => void;
  favoriteArtists: Set<string>;
}) {
  const queryClient = useQueryClient();
  const [sort, setSort] = useState<FavoriteSort>(readStoredFavoriteSort);
  useEffect(() => {
    try {
      window.localStorage.setItem(FAVORITE_SORT_STORAGE_KEY, sort);
    } catch {
      // Storage denied: sorting still works for this visit.
    }
  }, [sort]);
  const [expandedSeries, setExpandedSeries] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [statusFilter, setStatusFilter] =
    useState<FavoriteStatusFilter>("all");
  const [publisherFilter, setPublisherFilter] = useState("all");
  const [channelFilter, setChannelFilter] = useState("all");
  const [batchMode, setBatchMode] = useState(false);
  const [selectedFavIds, setSelectedFavIds] = useState<ReadonlySet<number>>(
    () => new Set(),
  );
  const [batchStage, setBatchStage] = useState("");
  const [batchLocation, setBatchLocation] = useState("");
  const [batchChannel, setBatchChannel] = useState("");
  const [batchSale, setBatchSale] = useState("");
  const [batchBusy, setBatchBusy] = useState(false);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">(
    "idle",
  );
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [notice, setNotice] = useState("");
  // 刚取消的一项：给「撤销」用，避免误点后已截止的收藏再也找不回来。
  const [lastRemoved, setLastRemoved] = useState<{
    item: Release;
    variantNames: string[];
  } | null>(null);
  // 移出收藏 = 清掉这本书的所有已确定购入标记。先乐观移除（卡片立刻
  // 消失，满足「未收藏直接去除」），保存失败再回滚并说明。
  const clearFavorite = useMutation({
    mutationFn: async (item: Release) => {
      for (const variant of purchasedVariants(item)) {
        await api.set_variant_purchased({
          title: item.title,
          release_date: item.release_date,
          variant_name: variant.name,
          purchased: false,
        });
      }
    },
    onMutate: async (item) => {
      setNotice("");
      setLastRemoved(null);
      await queryClient.cancelQueries({ queryKey: ["releases"] });
      const previous = queryClient.getQueryData<ReleasesData>(["releases"]);
      if (previous) {
        queryClient.setQueryData<ReleasesData>(["releases"], {
          ...previous,
          items: previous.items.map((entry) =>
            entry.id === item.id
              ? {
                  ...entry,
                  variants: entry.variants.map((variant) => ({
                    ...variant,
                    purchased: false,
                  })),
                }
              : entry,
          ),
        });
      }
      return { previous };
    },
    onError: (_error, item, context) => {
      if (context?.previous) {
        queryClient.setQueryData(["releases"], context.previous);
      }
      setNotice(`《${item.title}》没保存上，再点一次试试。`);
    },
    onSuccess: (_result, item) => {
      setLastRemoved({
        item,
        variantNames: purchasedVariants(item).map((variant) => variant.name),
      });
      setNotice(`已取消收藏《${item.title}》。`);
    },
  });
  // 撤销刚才的移出收藏：把当时的已确定购入标记原样加回去。
  const restoreFavorite = useMutation({
    mutationFn: async (removed: {
      item: Release;
      variantNames: string[];
    }) => {
      for (const variantName of removed.variantNames) {
        await api.set_variant_purchased({
          title: removed.item.title,
          release_date: removed.item.release_date,
          variant_name: variantName,
          purchased: true,
        });
      }
    },
    onMutate: async (removed) => {
      setNotice("");
      await queryClient.cancelQueries({ queryKey: ["releases"] });
      const previous = queryClient.getQueryData<ReleasesData>(["releases"]);
      if (previous) {
        queryClient.setQueryData<ReleasesData>(["releases"], {
          ...previous,
          items: previous.items.map((entry) =>
            entry.id === removed.item.id
              ? {
                  ...entry,
                  variants: entry.variants.map((variant) => ({
                    ...variant,
                    purchased:
                      removed.variantNames.includes(variant.name) ||
                      variant.purchased,
                  })),
                }
              : entry,
          ),
        });
      }
      return { previous };
    },
    onError: (_error, removed, context) => {
      if (context?.previous) {
        queryClient.setQueryData(["releases"], context.previous);
      }
      setNotice(`《${removed.item.title}》撤销没保存上，再点一次试试。`);
    },
    onSuccess: (_result, removed) => {
      setLastRemoved(null);
      setNotice(`已恢复收藏《${removed.item.title}》。`);
    },
  });
  const items = data?.items ?? [];
  const favorites = items.filter((item) => purchasedCount(item) > 0);
  const favoriteChannel = (item: Release) =>
    (item.purchase_record?.channel ?? "").trim();
  const favoriteChannels = Array.from(
    new Set([
      ...PURCHASE_CHANNEL_PRESETS,
      ...favorites.map(favoriteChannel).filter(Boolean),
    ]),
  );
  const favoriteChannelCounts = new Map<string, number>();
  let noChannelCount = 0;
  for (const item of favorites) {
    const channel = favoriteChannel(item);
    if (!channel) noChannelCount += 1;
    else favoriteChannelCounts.set(channel, (favoriteChannelCounts.get(channel) ?? 0) + 1);
  }
  const favoritePublisherChoices = Array.from(
    new Set(favorites.map(favoritePublisherZone)),
  );
  const visibleFavorites = favorites.filter((item) => {
    const rec = item.purchase_record;
    switch (statusFilter) {
      case "ordered":
        if (rec && rec.stage !== "ordered") return false;
        break;
      case "in_hand":
        if (!rec || rec.stage === "ordered") return false;
        break;
      case "reading":
        if (rec?.stage !== "reading") return false;
        break;
      case "graded":
        if (!rec?.grading_company || rec.grade == null) return false;
        break;
      case "signed":
        if (!rec?.signed_by) return false;
        break;
      case "unpaid":
        if ((rec?.unpaid_price ?? 0) <= 0) return false;
        break;
      case "missing_cover":
        if (purchasedVariants(item).some((variant) => variantCoverSrc(variant) !== null)) {
          return false;
        }
        break;
      default:
        break;
    }
    if (
      publisherFilter !== "all" &&
      favoritePublisherZone(item) !== publisherFilter
    ) {
      return false;
    }
    if (channelFilter !== "all") {
      if (channelFilter === "__none__") {
        if (favoriteChannel(item)) return false;
      } else if (favoriteChannel(item) !== channelFilter) {
        return false;
      }
    }
    return true;
  });
  const filtersActive =
    statusFilter !== "all" ||
    publisherFilter !== "all" ||
    channelFilter !== "all";
  const issueNumberOf = (item: Release) => {
    const match = /#\s*(\d+)/.exec(item.title);
    return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
  };
  const titleCompare = (a: Release, b: Release) =>
    FAVORITE_NAME_COLLATOR.compare(
      favoriteSortableName(a.title),
      favoriteSortableName(b.title),
    ) || a.id - b.id;
  const sortedFavorites = [...visibleFavorites].sort((a, b) => {
    if (sort === "series" || sort === "alpha") {
      const aName = favoriteSeriesOf(a).name;
      const bName = favoriteSeriesOf(b).name;
      return (
        FAVORITE_NAME_COLLATOR.compare(
          favoriteSortableName(aName),
          favoriteSortableName(bName),
        ) ||
        issueNumberOf(a) - issueNumberOf(b) ||
        titleCompare(a, b)
      );
    }
    if (sort === "location") {
      const aLocation = (a.purchase_record?.storage_location ?? "").trim();
      const bLocation = (b.purchase_record?.storage_location ?? "").trim();
      if (!aLocation && bLocation) return 1;
      if (aLocation && !bLocation) return -1;
      return (
        FAVORITE_NAME_COLLATOR.compare(aLocation, bLocation) ||
        titleCompare(a, b)
      );
    }
    if (sort === "price") {
      const aPrice = a.purchase_record?.price ?? null;
      const bPrice = b.purchase_record?.price ?? null;
      if (aPrice === null && bPrice !== null) return 1;
      if (aPrice !== null && bPrice === null) return -1;
      return (bPrice ?? 0) - (aPrice ?? 0) || titleCompare(a, b);
    }
    if (sort === "date") {
      const aDate = a.purchase_record?.purchased_at ?? "";
      const bDate = b.purchase_record?.purchased_at ?? "";
      if (!aDate && bDate) return 1;
      if (aDate && !bDate) return -1;
      return bDate.localeCompare(aDate) || titleCompare(a, b);
    }
    const aScore = (sort === "buzz" ? a.buzz_score : a.appreciation_score) ?? -1;
    const bScore = (sort === "buzz" ? b.buzz_score : b.appreciation_score) ?? -1;
    return bScore - aScore || titleCompare(a, b);
  });
  // 收藏整组按系列摆放：先按当前排序排好，再按书名系列归并，这样
  // 同一系列（如 示例系列 两本、示例英雄 #11/#12）始终相邻，组内保持
  // 当前排序；组间顺序跟着该组最靠前的那本走。
  const favoriteSeriesGroups = groupByFavoriteSeries(sortedFavorites);
  const zoneRank = (name: string) => {
    if (name === "其他") return 10_000;
    const known = FAVORITE_PUBLISHER_ZONE_ORDER.indexOf(
      name as (typeof FAVORITE_PUBLISHER_ZONE_ORDER)[number],
    );
    return known >= 0 ? known : 100;
  };
  const favoritePublisherZones =
    sort === "series" || sort === "alpha"
      ? (() => {
          const byZone = new Map<string, Release[]>();
          for (const item of sortedFavorites) {
            const zone = favoritePublisherZone(item);
            const list = byZone.get(zone);
            if (list) list.push(item);
            else byZone.set(zone, [item]);
          }
          return [...byZone.entries()]
            .map(([name, zoneItems]) => ({
              name,
              items: zoneItems,
              seriesCount: new Set(
                zoneItems.map((item) => favoriteSeriesOf(item).key),
              ).size,
              groups: groupByFavoriteSeries(zoneItems).map((group) => ({
                ...group,
                key: `${name}\u0000${group.key}`,
              })),
            }))
            .sort(
              (a, b) =>
                zoneRank(a.name) - zoneRank(b.name) ||
                FAVORITE_NAME_COLLATOR.compare(a.name, b.name),
            );
        })()
      : [];
  const favoriteLocationGroups =
    sort === "location"
      ? (() => {
          const byLocation = new Map<string, Release[]>();
          for (const item of sortedFavorites) {
            const location =
              (item.purchase_record?.storage_location ?? "").trim() || "未填位置";
            const list = byLocation.get(location);
            if (list) list.push(item);
            else byLocation.set(location, [item]);
          }
          return [...byLocation.entries()]
            .map(([name, locationItems]) => ({ name, items: locationItems }))
            .sort((a, b) => {
              if (a.name === "未填位置" && b.name !== "未填位置") return 1;
              if (a.name !== "未填位置" && b.name === "未填位置") return -1;
              return FAVORITE_NAME_COLLATOR.compare(a.name, b.name);
            });
        })()
      : [];
  const toggleSeries = (key: string) => {
    setExpandedSeries((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  const orderedFavorites =
    sort === "series" || sort === "alpha"
      ? favoritePublisherZones.flatMap((zone) =>
          zone.groups.flatMap((group) => group.items),
        )
      : sort === "location"
        ? favoriteLocationGroups.flatMap((group) => group.items)
        : sortedFavorites;
  const copyFavoriteList = async () => {
    const lines = [
      "漫画推荐墙 · 已收藏清单",
      ...orderedFavorites.map((item, index) => {
        const rec = item.purchase_record;
        const stage = rec?.stage
          ? PURCHASE_STAGE_LABEL[rec.stage]
          : "未登记状态";
        const location = rec?.storage_location?.trim();
        return `${index + 1}. ${item.title} — ${stage}${location ? ` · 位置 ${location}` : ""}`;
      }),
    ];
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
    window.setTimeout(() => setCopyState("idle"), 3000);
  };
  const selectedFavoriteItems = favorites.filter((item) =>
    selectedFavIds.has(item.id),
  );
  const toggleSelectedFavorite = (id: number) => {
    setSelectedFavIds((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const selectAllVisibleFavorites = () =>
    setSelectedFavIds(new Set(sortedFavorites.map((item) => item.id)));
  const applyBatchUpdate = async () => {
    const payload: {
      stage?: PurchaseStage;
      storage_location?: string;
      channel?: string;
      sale_status?: "holding" | "for_sale" | "sold";
    } = {};
    if (batchStage) payload.stage = batchStage as PurchaseStage;
    if (batchLocation.trim()) payload.storage_location = batchLocation.trim();
    if (batchChannel.trim()) payload.channel = batchChannel.trim();
    if (batchSale) {
      payload.sale_status = batchSale as "holding" | "for_sale" | "sold";
    }
    if (Object.keys(payload).length === 0) {
      setNotice("批量更新：先填要改的状态、位置、渠道或出售状态。");
      return;
    }
    if (selectedFavoriteItems.length === 0) {
      setNotice("先勾选要批量更新的收藏。");
      return;
    }
    setBatchBusy(true);
    let updated = 0;
    try {
      for (const item of selectedFavoriteItems) {
        await api.set_purchase_record({
          title: item.title,
          release_date: item.release_date,
          ...payload,
        });
        updated += 1;
      }
      await queryClient.invalidateQueries({ queryKey: ["releases"] });
      setNotice(`已批量更新 ${updated} 本。`);
      setSelectedFavIds(new Set());
      setBatchStage("");
      setBatchLocation("");
      setBatchChannel("");
      setBatchSale("");
    } catch (error) {
      await queryClient.invalidateQueries({ queryKey: ["releases"] });
      setNotice(
        `批量更新中途失败，已成功 ${updated} 本：${String((error as Error)?.message ?? error)}`,
      );
    } finally {
      setBatchBusy(false);
    }
  };
  const removeSelectedFavorites = async () => {
    if (selectedFavoriteItems.length === 0) {
      setNotice("先勾选要移出的收藏。");
      return;
    }
    if (
      !window.confirm(
        `移出 ${selectedFavoriteItems.length} 本已收藏？只是取消“已确定购入”，想预定星标不受影响。`,
      )
    ) {
      return;
    }
    setBatchBusy(true);
    let removed = 0;
    try {
      for (const item of selectedFavoriteItems) {
        for (const variant of purchasedVariants(item)) {
          await api.set_variant_purchased({
            title: item.title,
            release_date: item.release_date,
            variant_name: variant.name,
            purchased: false,
          });
        }
        removed += 1;
      }
      await queryClient.invalidateQueries({ queryKey: ["releases"] });
      setNotice(`已批量移出 ${removed} 本收藏。`);
      setSelectedFavIds(new Set());
      setBatchMode(false);
    } catch (error) {
      await queryClient.invalidateQueries({ queryKey: ["releases"] });
      setNotice(
        `批量移出中途失败，已移出 ${removed} 本：${String((error as Error)?.message ?? error)}`,
      );
    } finally {
      setBatchBusy(false);
    }
  };
  const exportSelectedFavorites = () => {
    if (selectedFavoriteItems.length === 0) {
      setNotice("先勾选要导出的收藏。");
      return;
    }
    const blob = new Blob(
      [JSON.stringify(selectedFavoriteItems, null, 2)],
      { type: "application/json" },
    );
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `漫画墙-已收藏-${new Date().toISOString().slice(0, 10)}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
    setNotice(`已导出选中 ${selectedFavoriteItems.length} 本的 JSON。`);
  };
  const selected = items.find((item) => item.id === selectedId) ?? null;
  const purchaseStageCounts: Record<PurchaseStage, number> = {
    ordered: 0,
    arrived: 0,
    reading: 0,
    read: 0,
  };
  for (const item of favorites) {
    purchaseStageCounts[item.purchase_record?.stage ?? "ordered"] += 1;
  }
  const pricedPurchaseRecords = favorites.filter(
    (item) => item.purchase_record?.price != null,
  );
  const purchaseSpendByCurrency = new Map<PurchaseCurrency, number>();
  for (const item of pricedPurchaseRecords) {
    const record = item.purchase_record;
    if (!record || record.price === null) continue;
    const currency = record.currency ?? "USD";
    purchaseSpendByCurrency.set(
      currency,
      (purchaseSpendByCurrency.get(currency) ?? 0) +
        Math.round(record.price * 100),
    );
  }
  const referenceSpendCents = favorites.reduce(
    (sum, item) =>
      sum +
      purchasedVariants(item).reduce(
        (bookSum, variant) =>
          bookSum +
          (variant.price === null ? 0 : Math.round(variant.price * 100)),
        0,
      ),
    0,
  );
  return (
    <section aria-label="已收藏" className="pt-2">
      <div className="mt-2 rounded-xl border border-[var(--line)] bg-[var(--surface)] p-3">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <h2 className="font-display text-lg">已收藏 · 确定购入的刊</h2>
          <span className="text-xs text-[var(--dim)] tabular-nums">
            共{" "}
            <span
              className="font-display text-base"
              style={{ color: "var(--preorder-soft-text)" }}
            >
              {data ? favorites.length : "…"}
            </span>{" "}
            本
          </span>
          <button
            type="button"
            aria-expanded={manualOpen}
            onClick={() => setManualOpen((value) => !value)}
            className="ml-auto min-h-11 shrink-0 rounded-lg border border-[var(--ink)] bg-[var(--chip)] px-3 text-xs font-bold whitespace-nowrap"
          >
            {manualOpen ? "收起手动添加" : "＋ 手动添加"}
          </button>
        </div>
        <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
          只放你已确定购入的刊：在日历或详情里给会买的变体点「已确定购入」才会收进这里。只点「想预定」不算收藏，仍然留在新刊日历。同一系列放在一起，每本展示你确定购入的变体封面和讨论度、升值空间；点「已收藏」移出，可撤销。
        </p>
        {favorites.length > 0 && (
          <div className="mt-3 rounded-lg border border-[var(--line)] bg-[var(--bg)] px-3 py-2 text-xs tabular-nums">
            <p className="flex flex-wrap items-center gap-x-3 gap-y-1 font-bold">
              <span>购买台账</span>
              {PURCHASE_STAGES.map((stage) => (
                <span key={stage.key} className="font-normal text-[var(--dim)]">
                  {stage.label}{" "}
                  <span className="font-bold text-[var(--text)]">
                    {purchaseStageCounts[stage.key]}
                  </span>
                </span>
              ))}
            </p>
            <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[var(--dim)]">
              <span>渠道统计</span>
              {favoriteChannelCounts.size === 0 && noChannelCount === 0 ? (
                <span className="font-bold text-[var(--text)]">未登记</span>
              ) : (
                Array.from(favoriteChannelCounts.entries())
                  .sort((a, b) => b[1] - a[1])
                  .map(([name, count]) => (
                    <span key={name}>
                      {name}{" "}
                      <span className="font-bold text-[var(--text)]">{count}</span>
                    </span>
                  ))
              )}
              {noChannelCount > 0 && (
                <span>
                  未填{" "}
                  <span className="font-bold text-[var(--text)]">{noChannelCount}</span>
                </span>
              )}
            </p>
            <p className="mt-1 flex flex-wrap items-center gap-x-1 gap-y-1 text-[var(--dim)]">
              <span>已登记实付</span>
              {purchaseSpendByCurrency.size === 0 ? (
                <span className="font-bold text-[var(--text)]">未登记</span>
              ) : (
                <span className="font-bold text-[var(--text)]">
                  {Array.from(purchaseSpendByCurrency.entries()).map(
                    ([currency, cents], index) => (
                      <span key={currency}>
                        {index > 0 ? " · " : ""}
                        {formatPurchaseMoney(cents, currency)}
                      </span>
                    ),
                  )}
                </span>
              )}
              <span>
                （{pricedPurchaseRecords.length} 本；按币种分别合计、不换汇，未登记的不计入） · 封面标价合计{" "}
                {formatUsd(referenceSpendCents)}
              </span>
            </p>
            <p className="mt-1 text-[var(--dim)]">
              到货/阅读进度、购买日期、实付与币种、渠道、评分、评级、签名、品相、数量、存放位置、短评，点每本卡片的「购买记录 / 到货阅读」登记。
            </p>
          </div>
        )}
      </div>
      {manualOpen && (
        <ManualCollectionForm
          onCancel={() => setManualOpen(false)}
          onDone={(title) => {
            setManualOpen(false);
            setLastRemoved(null);
            setNotice(`已手动添加《${title}》到已收藏，可在购买记录里继续补信息。`);
          }}
        />
      )}
      {notice && (
        <div
          role="status"
          className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs leading-relaxed font-bold"
        >
          <span>{notice}</span>
          {lastRemoved && (
            <button
              type="button"
              onClick={() => restoreFavorite.mutate(lastRemoved)}
              disabled={restoreFavorite.isPending}
              aria-label={`撤销移出收藏《${lastRemoved.item.title}》，恢复已确定购入标记`}
              className="inline-flex min-h-9 items-center rounded-full border border-[var(--ink)] bg-[var(--chip)] px-3 text-xs font-bold whitespace-nowrap underline underline-offset-2 disabled:opacity-60"
            >
              {restoreFavorite.isPending ? "撤销中…" : "撤销"}
            </button>
          )}
        </div>
      )}
      {loading ? (
        <ListSkeleton label="正在看你的已收藏…" />
      ) : error ? (
        <div className="py-16 text-center">
          <p className="text-sm text-[var(--dim)]">已收藏没加载出来。</p>
          <button
            type="button"
            onClick={onRetry}
            className="mt-4 min-h-11 rounded-full border border-[var(--ink)] bg-[var(--chip)] px-5 text-sm font-bold"
          >
            重新加载
          </button>
        </div>
      ) : favorites.length === 0 ? (
        <div className="py-16 text-center">
          <p className="text-sm text-[var(--dim)]">
            还没有已确定购入的刊。去新刊日历或详情里，给确定会买的变体点「已确定购入」，它才会出现在这里；只点「想预定」不算收藏。
          </p>
          <button
            type="button"
            onClick={onOpenCalendar}
            className="mt-4 min-h-11 rounded-full border border-[var(--ink)] bg-[var(--chip)] px-5 text-sm font-bold"
          >
            去新刊日历挑刊
          </button>
        </div>
      ) : (
        <>
          <div
            role="group"
            aria-label="收藏排序"
            className="flex flex-wrap items-center gap-2 pt-2"
          >
            <span className="text-xs text-[var(--dim)]">排序</span>
            {FAVORITE_SORTS.map(({ key, label }) => {
              const active = sort === key;
              return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setSort(key)}
                  className={`min-h-11 shrink-0 rounded-full border border-[var(--ink)] px-3.5 text-[13px] font-bold whitespace-nowrap transition-colors ${
                    active
                      ? "bg-[var(--accent)] text-[var(--on-accent)]"
                      : "bg-[var(--chip)] text-[var(--text)]"
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </div>
          <div className="mt-2 flex flex-wrap items-end gap-2">
            <label className="text-xs text-[var(--dim)]">
              状态
              <select
                aria-label="按到货阅读或收藏特征筛选"
                value={statusFilter}
                onChange={(event) =>
                  setStatusFilter(event.target.value as FavoriteStatusFilter)
                }
                className="ml-1 min-h-11 rounded-lg border border-[var(--line)] bg-[var(--chip)] px-2 text-xs font-bold text-[var(--text)]"
              >
                {FAVORITE_STATUS_FILTERS.map((filter) => (
                  <option key={filter.key} value={filter.key}>
                    {filter.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-xs text-[var(--dim)]">
              出版社
              <select
                aria-label="按出版社筛选已收藏"
                value={publisherFilter}
                onChange={(event) => setPublisherFilter(event.target.value)}
                className="ml-1 min-h-11 rounded-lg border border-[var(--line)] bg-[var(--chip)] px-2 text-xs font-bold text-[var(--text)]"
              >
                <option value="all">全部</option>
                {favoritePublisherChoices.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-xs text-[var(--dim)]">
              渠道
              <select
                aria-label="按购买渠道筛选已收藏"
                value={channelFilter}
                onChange={(event) => setChannelFilter(event.target.value)}
                className="ml-1 min-h-11 rounded-lg border border-[var(--line)] bg-[var(--chip)] px-2 text-xs font-bold text-[var(--text)]"
              >
                <option value="all">全部</option>
                {favoriteChannels.map((name) => (
                  <option key={name} value={name}>
                    {name}（{favoriteChannelCounts.get(name) ?? 0}）
                  </option>
                ))}
                <option value="__none__">未填（{noChannelCount}）</option>
              </select>
            </label>
            {filtersActive && (
              <button
                type="button"
                onClick={() => {
                  setStatusFilter("all");
                  setPublisherFilter("all");
                  setChannelFilter("all");
                }}
                className="min-h-11 rounded-full border border-[var(--line)] px-3 text-xs font-bold"
              >
                清空筛选
              </button>
            )}
            <button
              type="button"
              aria-pressed={batchMode}
              onClick={() => {
                setBatchMode((value) => !value);
                setSelectedFavIds(new Set());
              }}
              className="min-h-11 rounded-full border border-[var(--ink)] bg-[var(--chip)] px-3 text-xs font-bold"
            >
              {batchMode ? "退出批量" : "批量操作"}
            </button>
            <button
              type="button"
              onClick={() => void copyFavoriteList()}
              disabled={orderedFavorites.length === 0}
              className="min-h-11 rounded-full border border-[var(--ink)] bg-[var(--chip)] px-3 text-xs font-bold disabled:opacity-50"
            >
              {copyState === "copied"
                ? "已复制清单"
                : copyState === "failed"
                  ? "复制失败，再点一次"
                  : `复制清单（${orderedFavorites.length}）`}
            </button>
          </div>
          {filtersActive && (
            <p role="status" className="mt-1 text-xs text-[var(--dim)] tabular-nums">
              筛选命中 {visibleFavorites.length} / 共 {favorites.length} 本；系列分组已自动展开。
            </p>
          )}
          {visibleFavorites.length === 0 && (
            <div className="mt-3 rounded-xl border border-dashed border-[var(--line)] px-3 py-5 text-center text-sm text-[var(--dim)]">
              没有符合当前筛选的收藏。
              <button
                type="button"
                onClick={() => {
                  setStatusFilter("all");
                  setPublisherFilter("all");
                  setChannelFilter("all");
                }}
                className="ml-2 min-h-9 rounded-full border border-[var(--ink)] px-3 text-xs font-bold text-[var(--text)]"
              >
                清空筛选
              </button>
            </div>
          )}
          {batchMode && (
            <div className="mt-2 rounded-xl border border-[var(--ink)] bg-[var(--bg)] p-3">
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-sm font-black tabular-nums">
                  已选 {selectedFavoriteItems.length} 本
                </p>
                <button
                  type="button"
                  onClick={selectAllVisibleFavorites}
                  className="min-h-9 rounded-full border border-[var(--line)] px-3 text-xs font-bold"
                >
                  全选当前 {sortedFavorites.length} 本
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedFavIds(new Set())}
                  className="min-h-9 rounded-full border border-[var(--line)] px-3 text-xs font-bold"
                >
                  取消选择
                </button>
              </div>
              <div className="mt-2 flex flex-wrap items-end gap-2">
                <label className="text-xs text-[var(--dim)]">
                  到货阅读
                  <select
                    aria-label="批量改到货阅读状态"
                    value={batchStage}
                    onChange={(event) => setBatchStage(event.target.value)}
                    className="ml-1 min-h-11 rounded-lg border border-[var(--line)] bg-[var(--chip)] px-2 text-xs font-bold text-[var(--text)]"
                  >
                    <option value="">不改</option>
                    {PURCHASE_STAGES.map((stage) => (
                      <option key={stage.key} value={stage.key}>
                        {stage.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="text-xs text-[var(--dim)]">
                  存放位置
                  <input
                    aria-label="批量改存放位置，留空表示不改"
                    value={batchLocation}
                    onChange={(event) => setBatchLocation(event.target.value)}
                    placeholder="不改"
                    className="ml-1 min-h-11 w-28 rounded-lg border border-[var(--line)] bg-[var(--chip)] px-2 text-xs"
                  />
                </label>
                <label className="text-xs text-[var(--dim)]">
                  渠道
                  <input
                    aria-label="批量改购买渠道，留空表示不改"
                    list="favorite-batch-channels"
                    value={batchChannel}
                    onChange={(event) => setBatchChannel(event.target.value)}
                    placeholder="不改"
                    className="ml-1 min-h-11 w-28 rounded-lg border border-[var(--line)] bg-[var(--chip)] px-2 text-xs"
                  />
                  <datalist id="favorite-batch-channels">
                    {PURCHASE_CHANNEL_PRESETS.map((name) => (
                      <option key={name} value={name} />
                    ))}
                  </datalist>
                </label>
                <label className="text-xs text-[var(--dim)]">
                  出售状态
                  <select
                    aria-label="批量改出售状态"
                    value={batchSale}
                    onChange={(event) => setBatchSale(event.target.value)}
                    className="ml-1 min-h-11 rounded-lg border border-[var(--line)] bg-[var(--chip)] px-2 text-xs font-bold text-[var(--text)]"
                  >
                    <option value="">不改</option>
                    <option value="holding">持有</option>
                    <option value="for_sale">待出</option>
                    <option value="sold">已出</option>
                  </select>
                </label>
                <button
                  type="button"
                  onClick={() => void applyBatchUpdate()}
                  disabled={batchBusy}
                  className="min-h-11 rounded-full border border-[var(--ink)] bg-[var(--accent)] px-3 text-xs font-bold text-[var(--on-accent)] disabled:opacity-60"
                >
                  {batchBusy ? "处理中…" : "应用到选中"}
                </button>
                <button
                  type="button"
                  onClick={() => void removeSelectedFavorites()}
                  disabled={batchBusy}
                  className="min-h-11 rounded-full border border-[var(--marvel)] px-3 text-xs font-bold text-[var(--marvel)] disabled:opacity-60"
                >
                  移出选中
                </button>
                <button
                  type="button"
                  onClick={exportSelectedFavorites}
                  disabled={batchBusy}
                  className="min-h-11 rounded-full border border-[var(--line)] px-3 text-xs font-bold disabled:opacity-60"
                >
                  导出选中 JSON
                </button>
              </div>
              <p className="mt-1 text-[11px] text-[var(--dim)]">
                留空字段不会改；只发送你填写的字段，其他购买记录保持不变。
              </p>
            </div>
          )}
          <div className="mt-3">
            <SectionHeading
              title={
                sort === "series" || sort === "alpha"
                  ? "已确定购入的刊"
                  : `按${FAVORITE_SORTS.find((entry) => entry.key === sort)?.label ?? ""}`
              }
              aside={
                sort === "series" || sort === "alpha"
                  ? `共 ${visibleFavorites.length} 本 · 按出版社分区`
                  : sort === "location"
                    ? `${visibleFavorites.length} 本 · 按存放位置分组`
                    : `${visibleFavorites.length} 本 · 全局排序`
              }
            />
            <div className="flex flex-col gap-4">
              {sort === "series" || sort === "alpha" ? (
                favoritePublisherZones.map((zone) => (
                  <section key={zone.name} aria-label={`出版社：${zone.name}`}>
                    <SectionHeading
                      title={zone.name}
                      aside={`${zone.items.length} 本 · ${zone.seriesCount} 个系列`}
                    />
                    <div className="flex flex-col gap-4">
                      {zone.groups.map((group) => {
                const collapsible = group.items.length > 1;
                const collapsed =
                  collapsible &&
                  !expandedSeries.has(group.key) &&
                  !filtersActive;
                const issueNumbers = new Set<number>();
                for (const item of group.items) {
                  const match = /#\s*(\d+)/.exec(item.title);
                  if (match) issueNumbers.add(Number(match[1]));
                }
                const maxIssue =
                  issueNumbers.size > 0 ? Math.max(...issueNumbers) : 0;
                const progressPercent =
                  maxIssue > 1
                    ? Math.min(100, Math.round((issueNumbers.size / maxIssue) * 100))
                    : 0;
                const maxAppreciation = Math.max(
                  -1,
                  ...group.items.map((item) => item.appreciation_score ?? -1),
                );
                const maxBuzz = Math.max(
                  -1,
                  ...group.items.map((item) => item.buzz_score ?? -1),
                );
                const locations = [
                  ...new Set(
                    group.items
                      .map((item) => (item.purchase_record?.storage_location ?? "").trim())
                      .filter(Boolean),
                  ),
                ];
                const locationSummary =
                  locations.length === 0
                    ? null
                    : locations.length === 1
                      ? locations[0]
                      : `${locations.length} 个位置`;
                const heading = (
                  <>
                    <span className="font-display text-base">{group.name}</span>
                    <span className="text-xs text-[var(--dim)] tabular-nums">
                      {group.items.length} 本
                    </span>
                    {maxIssue > 1 && (
                      <span
                        className="inline-flex items-center gap-1 text-[11px] font-bold text-[var(--dim)] tabular-nums"
                        title={`按已收藏期号估算的集齐进度：${issueNumbers.size}/${maxIssue}`}
                      >
                        集齐 {issueNumbers.size}/{maxIssue}
                        <span className="h-1.5 w-12 overflow-hidden rounded bg-[var(--line)]">
                          <span
                            className="block h-full bg-[var(--preorder)]"
                            style={{ width: `${progressPercent}%` }}
                          />
                        </span>
                      </span>
                    )}
                    {collapsible && (
                      <span className="rounded-md border border-[var(--line)] px-1.5 py-0.5 text-[11px] font-bold text-[var(--dim)]">
                        同系列
                      </span>
                    )}
                    {maxAppreciation >= 0 && (
                      <span className="text-[11px] font-bold text-[var(--dim)] tabular-nums">
                        升值 {maxAppreciation}
                      </span>
                    )}
                    {maxBuzz >= 0 && (
                      <span className="text-[11px] font-bold text-[var(--dim)] tabular-nums">
                        讨论 {maxBuzz}
                      </span>
                    )}
                    {locationSummary && (
                      <span className="text-[11px] text-[var(--dim)]">
                        位置 {locationSummary}
                      </span>
                    )}
                    {collapsible && (
                      <span className="text-[11px] font-bold text-[var(--text)] underline underline-offset-2">
                        {collapsed ? "展开全部" : "收起"}
                      </span>
                    )}
                    <span
                      aria-hidden="true"
                      className="h-px min-w-4 flex-1 bg-[var(--line)]"
                    />
                  </>
                );
                return (
                  <section
                    key={group.key}
                    aria-label={`系列：${group.name}，${group.items.length} 本`}
                  >
                    {collapsible ? (
                      <button
                        type="button"
                        aria-expanded={!collapsed}
                        aria-label={`${collapsed ? "展开" : "折叠"}系列 ${group.name}，${group.items.length} 本`}
                        onClick={() => toggleSeries(group.key)}
                        className="mb-2 flex min-h-11 w-full items-center gap-2 text-left"
                      >
                        {heading}
                        <svg
                          aria-hidden="true"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2.4"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          className={`h-5 w-5 shrink-0 text-[var(--dim)] transition-transform ${
                            collapsed ? "-rotate-90" : ""
                          }`}
                        >
                          <path d="m6 9 6 6 6-6" />
                        </svg>
                      </button>
                    ) : (
                      <div className="mb-2 flex min-h-11 flex-wrap items-center gap-x-2 gap-y-0.5">
                        {heading}
                      </div>
                    )}
                    {collapsible && collapsed && (
                      <div className="mb-2">
                        <CollapsedSeriesCover
                          item={group.items[0]!}
                          count={group.items.length}
                          onExpand={() => toggleSeries(group.key)}
                        />
                      </div>
                    )}
                    <div className="flex flex-col gap-3" hidden={collapsed}>
                      {group.items.map((item) => (
                        <FavoriteCard
                          key={item.id}
                          item={item}
                          removing={
                            clearFavorite.isPending &&
                            clearFavorite.variables?.id === item.id
                          }
                          onOpen={setSelectedId}
                          onRemove={() => clearFavorite.mutate(item)}
                          selectable={batchMode}
                          selected={selectedFavIds.has(item.id)}
                          onSelect={() => toggleSelectedFavorite(item.id)}
                        />
                      ))}
                    </div>
                  </section>
                );
                      })}
                    </div>
                  </section>
                ))
              ) : sort === "location" ? (
                favoriteLocationGroups.map((location) => (
                  <section
                    key={location.name}
                    aria-label={`存放位置：${location.name}`}
                  >
                    <SectionHeading
                      title={location.name}
                      aside={`${location.items.length} 本`}
                    />
                    <div className="flex flex-col gap-3">
                      {location.items.map((item) => (
                        <FavoriteCard
                          key={item.id}
                          item={item}
                          removing={
                            clearFavorite.isPending &&
                            clearFavorite.variables?.id === item.id
                          }
                          onOpen={setSelectedId}
                          onRemove={() => clearFavorite.mutate(item)}
                          selectable={batchMode}
                          selected={selectedFavIds.has(item.id)}
                          onSelect={() => toggleSelectedFavorite(item.id)}
                        />
                      ))}
                    </div>
                  </section>
                ))
              ) : (
                <div className="flex flex-col gap-3">
                  {sortedFavorites.map((item) => (
                    <FavoriteCard
                      key={item.id}
                      item={item}
                      removing={
                        clearFavorite.isPending &&
                        clearFavorite.variables?.id === item.id
                      }
                      onOpen={setSelectedId}
                      onRemove={() => clearFavorite.mutate(item)}
                      selectable={batchMode}
                      selected={selectedFavIds.has(item.id)}
                      onSelect={() => toggleSelectedFavorite(item.id)}
                    />
                  ))}
                </div>
              )}
            </div>
          </div>
        </>
      )}
      {selected && (
        <ReleaseDetail
          item={selected}
          favoriteArtists={favoriteArtists}
          onClose={() => setSelectedId(null)}
        />
      )}
    </section>
  );
});

type ReleaseVariant = Release["variants"][number];

// One cover-source rule for the list card and the detail gallery alike:
// blob covers (cover_url, written by add_release) and bundled seed covers
// (cover_asset) both count.
function variantCoverSrc(variant: ReleaseVariant): string | null {
  if (variant.cover_url) return variant.cover_url;
  if (variant.cover_asset) {
    return BUNDLED_VARIANT_COVERS[variant.cover_asset] ?? null;
  }
  return null;
}

// List-card thumbnail: Cover A (or the 主封面） when it has an image,
// otherwise the first variant that does; null only when no variant has
// an image at all.
function releaseCoverSrc(item: Release): string | null {
  const withSrc = item.variants
    .map((variant) => ({ variant, src: variantCoverSrc(variant) }))
    .filter(
      (entry): entry is { variant: ReleaseVariant; src: string } =>
        entry.src !== null,
    );
  const preferred = withSrc.find(
    ({ variant }) =>
      variant.name.trim().toLowerCase() === "cover a" ||
      variant.kind === "主封面",
  );
  return preferred?.src ?? withSrc[0]?.src ?? null;
}

// 想预定 stars on one release, derived from its variants every render
// (the marks themselves persist server-side by title + variant name).
function markedVariants(item: Release): ReleaseVariant[] {
  return item.variants.filter((variant) => variant.want_preorder);
}

function preorderCount(item: Release): number {
  return markedVariants(item).length;
}

// 已确定购入（已收藏只认这个，不是想预定）。
function purchasedVariants(item: Release): ReleaseVariant[] {
  return item.variants.filter((variant) => variant.purchased);
}

function purchasedCount(item: Release): number {
  return purchasedVariants(item).length;
}

const SHARE_DC = "#1f6fd6";
const SHARE_MARVEL = "#d7263d";
const SHARE_OTHER = "#526071";
const SHARE_BUZZ = "#315f9f";
const SHARE_APPRECIATION = "#2f7a45";
const SHARE_COLLECTION = "#166534";

function sharePublisherColor(publisher: string): string {
  return publisher === "DC"
    ? SHARE_DC
    : publisher === "Marvel"
      ? SHARE_MARVEL
      : SHARE_OTHER;
}

function releaseShareScores(item: Release): ShareCardData["scores"] {
  const scores: ShareCardData["scores"] = [];
  if (item.appreciation_score !== null && item.appreciation_label) {
    scores.push({
      label: "升值潜力",
      score: item.appreciation_score,
      labelText: item.appreciation_label,
      color: SHARE_APPRECIATION,
    });
  }
  if (item.buzz_score !== null && item.buzz_label) {
    scores.push({
      label: "讨论度",
      score: item.buzz_score,
      labelText: item.buzz_label,
      color: SHARE_BUZZ,
    });
  }
  return scores;
}

function recommendationShareData(comic: Comic): ShareCardData {
  return {
    title: comic.title_zh,
    subtitle: comic.title_en,
    badge: `${comic.publisher} · 每日推荐`,
    badgeColor: sharePublisherColor(comic.publisher),
    coverSrc: coverSrc(comic),
    meta: [
      comic.creators,
      `从 ${comic.start_from} 开始`,
      ...(comic.characters.length > 0
        ? [`角色：${comic.characters.join("、")}`]
        : []),
    ].filter(Boolean),
    scores: [
      {
        label: "讨论度",
        score: comic.buzz_score,
        labelText: comic.buzz_label,
        color: SHARE_BUZZ,
      },
    ],
    reasonLabel: "为什么读",
    reason: comic.reason || comic.synopsis,
  };
}

function releaseShareData(item: Release): ShareCardData {
  const collected = purchasedCount(item) > 0;
  const variant = (collected ? purchasedVariants(item)[0] : undefined) ?? markedVariants(item)[0];
  const meta = [
    item.publisher === "Other" ? item.publisher_label : item.publisher,
    `发售 ${item.release_date}`,
  ];
  const deadline = focDeadline(item.foc_date);
  if (deadline) meta.push(`预定截止 ${deadline}`);
  if (variant) {
    meta.push(`${variant.name}${variant.artist ? ` · ${variant.artist}` : ""}`);
  }
  const scores = releaseShareScores(item);
  return {
    title: item.title,
    subtitle: collected ? "已收藏" : item.kind,
    badge: collected ? "已收藏" : "新刊",
    badgeColor: collected ? SHARE_COLLECTION : sharePublisherColor(item.publisher),
    coverSrc: (variant ? variantCoverSrc(variant) : null) ?? releaseCoverSrc(item),
    meta,
    scores,
    reasonLabel: collected ? "收藏依据" : "估值依据",
    reason:
      item.appreciation_basis ||
      item.buzz_basis ||
      item.note ||
      "暂无评语。",
  };
}

function collectionShareData(item: Release): ShareCardData {
  const variant = purchasedVariants(item)[0] ?? item.variants[0];
  const record = item.purchase_record;
  const meta = [
    item.publisher === "Other" ? item.publisher_label : item.publisher,
    variant ? `${variant.name}${variant.artist ? ` · ${variant.artist}` : ""}` : "变体未知",
  ];
  if (record?.purchased_at) meta.push(`入手 ${lookupPurchaseDate(record.purchased_at)}`);
  if (record?.price !== null && record?.price !== undefined) {
    meta.push(`实付 ${formatPurchaseMoney(Math.round(record.price * 100), record.currency ?? "USD")}`);
  }
  if (record?.channel) meta.push(record.channel);
  const grades = [
    record?.grading_company,
    record?.grade != null ? String(record.grade) : null,
    record?.cert_number ? `证书 ${record.cert_number}` : null,
  ].filter(Boolean);
  if (grades.length > 0) meta.push(`评级 ${grades.join(" ")}`);
  if (record?.signed_by) {
    meta.push(`签名 ${record.signed_by}${record.signature_auth ? `（${record.signature_auth}）` : ""}`);
  }
  return {
    title: item.title,
    subtitle: variant?.name ?? null,
    badge: "已收藏",
    badgeColor: SHARE_COLLECTION,
    coverSrc: (variant ? variantCoverSrc(variant) : null) ?? releaseCoverSrc(item),
    meta,
    scores: releaseShareScores(item),
    reasonLabel: "收藏备注",
    reason:
      record?.note ||
      item.appreciation_basis ||
      item.buzz_basis ||
      "暂无备注。",
  };
}

function lookupPurchaseDate(value: string): string {
  return formatDateFull(value);
}

function preorderShareListData(
  entries: { item: Release; variant: ReleaseVariant }[],
): ShareListData | null {
  if (entries.length === 0) return null;
  const deadline = entries
    .map((entry) => focDeadline(entry.item.foc_date))
    .filter((value): value is string => value !== null)
    .sort()[0] ?? null;
  const chosen = deadline
    ? entries.filter((entry) => focDeadline(entry.item.foc_date) === deadline)
    : entries;
  const totalCents = chosen.reduce(
    (sum, entry) =>
      sum + (entry.variant.price === null ? 0 : Math.round(entry.variant.price * 100)),
    0,
  );
  const unpriced = chosen.filter((entry) => entry.variant.price === null).length;
  return {
    title: deadline ? `${formatDateFull(deadline)} 截止 · 想订合集` : "想订合集 · 截止待核实",
    subtitle: `共 ${chosen.length} 个想预定变体`,
    badge: "想订合集",
    items: chosen.map((entry) => ({
      title: entry.item.title,
      variantName: entry.variant.name,
      artist: entry.variant.artist,
      priceText: entry.variant.price === null ? "未定价" : formatUsd(Math.round(entry.variant.price * 100)),
      coverSrc: variantCoverSrc(entry.variant),
      badgeColor: sharePublisherColor(entry.item.publisher),
    })),
    totalText: `预计总价 ${formatUsd(totalCents)}`,
    totalNote: unpriced > 0 ? `${unpriced} 个未定价，不计入总价` : null,
  };
}

// 同画师跨刊提示：这本没挂 artist_preference（不是按偏好画师入历
// 的），但某张变体封面是偏好画师画的——卡片标「偏好画师 · X 也画
// 了这本的 Cover Y」，详情画廊把那张高亮，免得只按角色/系列入历
// 时漏掉偏好画师的变体。纯前端用已有 variants.artist 匹配，口径
// 与服务端二级价一致：归一化（小写、去空格标点）后相等或互含，
// 认「示例画师」vs「药妖」这类写法差异。按画师分组，同一画师多
// 张变体合并成一条。
interface CrossArtistHit {
  artist: string;
  variantNames: string[];
}

function normalizeArtistName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, "");
}

function crossArtistHits(
  item: Release,
  favoriteArtists: Set<string>,
): CrossArtistHit[] {
  if (item.artist_preference !== null || favoriteArtists.size === 0) {
    return [];
  }
  const prefs = [...favoriteArtists]
    .map((name) => ({ name, normalized: normalizeArtistName(name) }))
    .filter((pref) => pref.normalized !== "");
  const byArtist = new Map<string, string[]>();
  for (const variant of item.variants) {
    if (!variant.artist) continue;
    const normalized = normalizeArtistName(variant.artist);
    if (!normalized) continue;
    for (const pref of prefs) {
      if (
        normalized === pref.normalized ||
        normalized.includes(pref.normalized) ||
        pref.normalized.includes(normalized)
      ) {
        const names = byArtist.get(pref.name) ?? [];
        if (!names.includes(variant.name)) names.push(variant.name);
        byArtist.set(pref.name, names);
      }
    }
  }
  return [...byArtist.entries()].map(([artist, variantNames]) => ({
    artist,
    variantNames,
  }));
}

function crossArtistLabel(hit: CrossArtistHit): string {
  return `偏好画师 · ${hit.artist} 也画了这本的 ${hit.variantNames.join("、")}`;
}

// 同系列缺期提醒文案：标过紧挨着的上一期说「你标过上一期」，
// 中间隔了期号就写清标过哪一期。这本已标时不提示（服务端
// previous_marked_issue 只说标过更早一期，是否已标看 variants）。
function previousIssueLabel(item: Release): string | null {
  if (item.previous_marked_issue === null || preorderCount(item) > 0) {
    return null;
  }
  const match = /#(\d+)/.exec(item.title);
  const issue = match?.[1] ? Number.parseInt(match[1], 10) : null;
  return issue !== null && issue === item.previous_marked_issue + 1
    ? "你标过上一期"
    : `你标过 #${item.previous_marked_issue}`;
}

// 美元金额（按分传入）：$X.XX，千分位。
function formatUsd(cents: number): string {
  return `$${(cents / 100).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatPurchaseMoney(
  cents: number,
  currency: PurchaseCurrency = "USD",
): string {
  const amount = (cents / 100).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const symbol: Record<PurchaseCurrency, string> = {
    USD: "$",
    CNY: "¥",
    HKD: "HK$",
    JPY: "¥",
    EUR: "€",
  };
  return `${symbol[currency]}${amount} ${currency}`;
}

// 升值潜力 small badge for the calendar card: 很高 solid green, 高 soft
// green wash, 中/低 neutral outline so only real potential stands out.
// Unassessed books show 待评 (in the current fast batch: 评估中) instead
// of silently missing — only starred + FOC-within-14-days books are
// assessed, the rest wait for their window.
function AppreciationBadge({ item }: { item: Release }) {
  if (item.appreciation_score === null || !item.appreciation_label) {
    return (
      <span className="inline-flex items-center gap-1 rounded-md border border-[var(--line)] px-1.5 py-0.5 text-xs font-bold whitespace-nowrap text-[var(--dim)]">
        <TrendIcon className="h-3.5 w-3.5" />
            升值潜力 {item.appreciation_in_batch ? "待办中" : "待评"}
      </span>
    );
  }
  const score = item.appreciation_score;
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-bold whitespace-nowrap tabular-nums ${
        score >= 80
          ? "text-white"
          : score >= 60
            ? ""
            : "border border-[var(--line)] text-[var(--dim)]"
      }`}
      style={
        score >= 80
          ? { backgroundColor: "var(--appreciation-badge)" }
          : score >= 60
            ? {
                backgroundColor: "var(--appreciation-soft)",
                color: "var(--appreciation-soft-text)",
              }
            : undefined
      }
    >
      <TrendIcon className="h-3.5 w-3.5" />
      升值潜力 {item.appreciation_label} · {score}
    </span>
  );
}

// 单张变体潜力小标：高实心绿、中浅绿、低描边灰（与整本徽章同
// 色系）；分数 0-100，等级服务端派生。
function VariantAppreciationBadge({
  variant,
}: {
  variant: ReleaseVariant;
}) {
  if (variant.appreciation_score === null || !variant.appreciation_label) {
    return null;
  }
  const score = variant.appreciation_score;
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-bold whitespace-nowrap tabular-nums ${
        score >= 60
          ? "text-white"
          : score >= 40
            ? ""
            : "border border-[var(--line)] text-[var(--dim)]"
      }`}
      style={
        score >= 60
          ? { backgroundColor: "var(--appreciation-badge)" }
          : score >= 40
            ? {
                backgroundColor: "var(--appreciation-soft)",
                color: "var(--appreciation-soft-text)",
              }
            : undefined
      }
    >
      <TrendIcon className="h-3.5 w-3.5" />
      单张潜力 {variant.appreciation_label} · {score}
    </span>
  );
}

// 二级价小标：eBay 已成交价 vs 封面价，涨绿跌红（对持有者而言），
// 下一行写成交日期+品相；无可靠成交 secondary_price 为 null，
// 整块不显示。只查已标+偏好画师变体发售后 7 天内。
function VariantSecondaryBadge({ variant }: { variant: ReleaseVariant }) {
  if (variant.secondary_price === null) return null;
  const priceCents = Math.round(variant.secondary_price * 100);
  const coverCents =
    variant.price === null ? null : Math.round(variant.price * 100);
  const direction =
    coverCents === null
      ? null
      : priceCents > coverCents
        ? "up"
        : priceCents < coverCents
          ? "down"
          : "flat";
  const arrow = direction === "up" ? "↑" : direction === "down" ? "↓" : "→";
  const detail = [
    "eBay 成交",
    variant.secondary_sold_date
      ? formatDate(variant.secondary_sold_date)
      : null,
    variant.secondary_condition,
  ]
    .filter(Boolean)
    .join(" · ");
  const chip = (
    <>
      <span
        className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-bold whitespace-nowrap tabular-nums ${
          direction === null || direction === "flat"
            ? "border border-[var(--line)] text-[var(--dim)]"
            : ""
        }`}
        style={
          direction === "up"
            ? {
                backgroundColor: "var(--appreciation-soft)",
                color: "var(--appreciation-soft-text)",
              }
            : direction === "down"
              ? {
                  backgroundColor: "var(--marvel-soft)",
                  color: "var(--marvel-soft-text)",
                }
              : undefined
        }
      >
        二级 {formatUsd(priceCents)}
        {direction !== null && ` ${arrow} vs 封面价`}
      </span>
      <span className="mt-1 block leading-snug text-[var(--dim)] tabular-nums">
        {detail}
      </span>
    </>
  );
  return variant.secondary_source_url ? (
    <a
      href={variant.secondary_source_url}
      target="_blank"
      rel="noreferrer"
      aria-label={`二级成交价 ${formatUsd(priceCents)}，${detail}，去 eBay 看成交记录`}
      className="mt-1 block"
    >
      {chip}
    </a>
  ) : (
    <span className="mt-1 block">{chip}</span>
  );
}

// 已标想预定变体里潜力最高的那张（列表卡提示「标的那张值不值得」）。
function bestMarkedVariant(item: Release): ReleaseVariant | null {
  const assessed = markedVariants(item).filter(
    (variant) => variant.appreciation_score !== null,
  );
  if (assessed.length === 0) return null;
  return assessed.reduce((best, variant) =>
    (variant.appreciation_score ?? 0) > (best.appreciation_score ?? 0)
      ? variant
      : best,
  );
}

const ReleaseCard = memo(function ReleaseCard({
  item,
  view,
  favoriteArtists,
  onOpen,
}: {
  item: Release;
  view: "release" | "foc";
  favoriteArtists: Set<string>;
  onOpen: (id: number) => void;
}) {
  const days = daysUntil(item.release_date);
  const coverSrc = releaseCoverSrc(item);
  const [coverFailed, onCoverError] = useImageFailed(coverSrc);
  // 日期块显示当前视图的那个节点（发售日或店里周日实际截止日），
  // 另一个节点在下面一行小字里，两个都看得见。
  const deadline = focDeadline(item.foc_date);
  const primaryDate = view === "foc" ? deadline : item.release_date;
  const primary = primaryDate ? parseDate(primaryDate) : null;
  const weekday = primaryDate
    ? (formatDateFull(primaryDate).split(" ")[1] ?? "")
    : "";
  const marked = preorderCount(item);
  const prevIssueLabel = previousIssueLabel(item);
  const crossHits = crossArtistHits(item, favoriteArtists);
  const bestMarked = bestMarkedVariant(item);
  const bestMarkedHigh =
    bestMarked !== null && (bestMarked.appreciation_score ?? 0) >= 60;
  // 按预定截止看时，临近截止（<=3 天）的日期块同色淡底，和倒计时
  // 标一起扫一眼就定位；按发售看时日期块是发售日，不染色。
  const focTone = focStatus(item).tone;
  const dateTint =
    view === "foc" && focTone === "critical"
      ? {
          backgroundColor: "var(--foc-critical-soft)",
          borderColor: "var(--foc-critical-badge)",
          color: "var(--foc-critical-soft-text)",
        }
      : view === "foc" && focTone === "warn"
        ? {
            backgroundColor: "var(--foc-warn-soft)",
            borderColor: "var(--foc-warn-badge)",
            color: "var(--foc-warn-soft-text)",
          }
        : undefined;
  return (
    <button
      type="button"
      onClick={() => onOpen(item.id)}
      aria-label={`查看《${item.title}》详情和变体封面${item.character ? `，偏好角色 ${item.character}` : ""}${item.artist_preference ? `，偏好画师 ${item.artist_preference}` : ""}${item.series_preference ? `，偏好系列 ${item.series_preference}` : ""}${crossHits.map((hit) => `，${crossArtistLabel(hit)}`).join("")}${marked > 0 ? `，已标想预定 ${marked} 个变体` : ""}${prevIssueLabel ? `，${prevIssueLabel}，这本还没标` : ""}${bestMarkedHigh ? `，已标变体单张潜力高 ${bestMarked.appreciation_score}` : ""}${item.appreciation_score !== null ? `，升值潜力${item.appreciation_label} ${item.appreciation_score}` : ""}${item.midtown_deal ? `，中城降价 ${item.midtown_deal.discount_percent}%` : ""}${item.buzz_score !== null ? `，讨论度 ${item.buzz_score}` : ""}`}
      className="cv-auto flex w-full gap-3 rounded-xl border border-[var(--line)] bg-[var(--surface)] p-3 text-left transition-colors active:bg-[var(--bg)]"
    >
      <span
        className={`block aspect-[480/738] w-12 shrink-0 self-start overflow-hidden rounded-md bg-[var(--bg)] ${
          coverSrc && !coverFailed
            ? "border border-[var(--ink)] shadow-[2px_2px_0_0_var(--shadow)]"
            : "border border-dashed border-[var(--line)]"
        }`}
      >
        {coverSrc && !coverFailed ? (
          <img
            src={coverSrc}
            alt={`《${item.title}》封面`}
            loading="lazy"
            decoding="async"
            onError={onCoverError}
            className="h-full w-full object-cover object-center"
          />
        ) : (
          <span className="flex h-full w-full items-center justify-center px-0.5 text-center text-xs leading-tight font-bold text-[var(--dim)]">
            暂无封面
          </span>
        )}
      </span>
      <div
        className="flex w-12 shrink-0 flex-col items-center self-start rounded-lg border border-[var(--line)] bg-[var(--bg)] py-1.5 tabular-nums"
        style={dateTint}
      >
        {primary ? (
          <>
            <span
              className="text-xs font-bold text-[var(--dim)]"
              style={dateTint ? { color: dateTint.color } : undefined}
            >
              {primary.month}月
            </span>
            <span className="font-display text-xl leading-tight">
              {primary.day}
            </span>
            <span
              className="text-xs font-bold text-[var(--dim)]"
              style={dateTint ? { color: dateTint.color } : undefined}
            >
              {weekday}
            </span>
          </>
        ) : (
          <>
            <span className="text-xs font-bold text-[var(--dim)]">预定</span>
            <span className="font-display py-1 text-sm leading-tight">
              未公布
            </span>
            <span className="text-xs font-bold text-[var(--dim)]">截止</span>
          </>
        )}
      </div>
      <div className="min-w-0 flex-1">
        <h3 className="font-display line-clamp-2 leading-snug">{item.title}</h3>
        <p className="mt-1 flex flex-wrap items-center gap-x-1 text-xs text-[var(--dim)] tabular-nums">
          <span
            className="font-bold"
            style={{
              color:
                item.publisher === "DC"
                  ? "var(--dc)"
                  : item.publisher === "Marvel"
                    ? "var(--marvel)"
                    : "var(--text)",
            }}
          >
            {item.publisher === "Other" ? item.publisher_label : item.publisher}
          </span>
          {item.character && (
            <span className="inline-flex items-center gap-0.5">
              ·
              <span
                className="inline-flex"
                style={{ color: PREF_META.character.color }}
              >
                <PrefTypeIcon type="character" />
              </span>
              <span
                className="font-bold"
                style={{ color: PREF_META.character.color }}
              >
                {item.character}
              </span>
            </span>
          )}
          {item.artist_preference && (
            <span className="inline-flex items-center gap-0.5">
              ·
              <span
                className="inline-flex"
                style={{ color: PREF_META.artist.color }}
              >
                <PrefTypeIcon type="artist" />
              </span>
              <span
                className="font-bold"
                style={{ color: PREF_META.artist.color }}
              >
                偏好画师 · {item.artist_preference}
              </span>
            </span>
          )}
          {item.series_preference && (
            <span className="inline-flex items-center gap-0.5">
              ·
              <span
                className="inline-flex"
                style={{ color: PREF_META.series.color }}
              >
                <PrefTypeIcon type="series" />
              </span>
              <span
                className="font-bold"
                style={{ color: PREF_META.series.color }}
              >
                偏好系列 · {item.series_preference}
              </span>
            </span>
          )}
          <span>{`· ${item.kind} ·`}</span>
          {view === "release" ? (
            <span className="font-bold whitespace-nowrap text-[var(--text)]">
              {countdownLabel(days)}
            </span>
          ) : (
            <FocStatusLabel item={item} />
          )}
        </p>
        <p className="mt-0.5 flex flex-wrap items-center gap-x-1 text-xs text-[var(--dim)] tabular-nums">
          {view === "release" ? (
            deadline ? (
              <>
                <span>预定截止 {formatDate(deadline)} ·</span>
                <FocStatusLabel item={item} />
              </>
            ) : (
              <FocStatusLabel item={item} />
            )
          ) : (
            <span>
              发售 {formatDate(item.release_date)} · {countdownLabel(days)}
            </span>
          )}
        </p>
        {(item.source_name || item.verified_at) && (
          <p className="mt-0.5 flex flex-wrap items-center gap-x-1 text-[11px] text-[var(--dim)] tabular-nums">
            <span>来源 {item.source_name}</span>
            {item.verified_at && <span>· 查于 {formatDateYMD(item.verified_at)}</span>}
            {item.cover_checked_at && (
              <span>· 封面查于 {formatDateYMD(item.cover_checked_at)}</span>
            )}
          </p>
        )}
        {/* 卡片分层：变体数/价格/creators/讨论度/升值/跨刊/降价留在
            点开后的详情；卡面只留「想预定」和「你标过上一期」状态。 */}
        {(marked > 0 || prevIssueLabel) && (
          <p className="mt-1.5 flex flex-wrap items-center gap-1.5">
            {marked > 0 && (
              <span
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-bold whitespace-nowrap tabular-nums"
                style={{
                  backgroundColor: "var(--preorder-soft)",
                  color: "var(--preorder-soft-text)",
                }}
              >
                <StarIcon filled className="h-3.5 w-3.5" />
                想预定 {marked} 个变体
              </span>
            )}
            {prevIssueLabel && (
              <span
                className="inline-flex items-center gap-1 rounded-md border border-dashed px-1.5 py-0.5 text-xs font-bold whitespace-nowrap tabular-nums"
                style={{
                  backgroundColor: "var(--preorder-soft)",
                  color: "var(--preorder-soft-text)",
                  borderColor: "var(--preorder-badge)",
                }}
              >
                <StarIcon className="h-3.5 w-3.5" />
                {prevIssueLabel}
              </span>
            )}
          </p>
        )}
      </div>
    </button>
  );
});

function ReleaseDetail({
  item,
  favoriteArtists,
  onClose,
}: {
  item: Release;
  favoriteArtists: Set<string>;
  onClose: () => void;
}) {
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);
  const [markError, setMarkError] = useState("");
  const days = daysUntil(item.release_date);
  const deadline = focDeadline(item.foc_date);
  const marked = markedVariants(item);
  const purchased = purchasedVariants(item);
  const crossHits = crossArtistHits(item, favoriteArtists);
  // 变体名 -> 命中的偏好画师名，画廊高亮那张封面用。
  const crossArtistByVariant = new Map<string, string>();
  for (const hit of crossHits) {
    for (const variantName of hit.variantNames) {
      if (!crossArtistByVariant.has(variantName)) {
        crossArtistByVariant.set(variantName, hit.artist);
      }
    }
  }
  const queryClient = useQueryClient();

  // 想预定 star toggle: optimistic on the releases cache (card badge,
  // detail summary, and 只看想预定 filter all read the same variants),
  // rolled back with a notice if the save fails.
  const togglePreorder = useMutation({
    mutationFn: (args: { variantName: string; want: boolean }) =>
      api.set_variant_preorder({
        title: item.title,
        release_date: item.release_date,
        variant_name: args.variantName,
        want_preorder: args.want,
      }),
    onMutate: async (args) => {
      setMarkError("");
      await queryClient.cancelQueries({ queryKey: ["releases"] });
      const previous = queryClient.getQueryData<ReleasesData>(["releases"]);
      if (previous) {
        queryClient.setQueryData<ReleasesData>(["releases"], {
          ...previous,
          items: previous.items.map((entry) =>
            entry.id === item.id
              ? {
                  ...entry,
                  variants: entry.variants.map((variant) =>
                    variant.name === args.variantName
                      ? { ...variant, want_preorder: args.want }
                      : variant,
                  ),
                }
              : entry,
          ),
        });
      }
      return { previous };
    },
    onError: (_error, _args, context) => {
      if (context?.previous) {
        queryClient.setQueryData(["releases"], context.previous);
      }
      setMarkError("标记没保存上，再点一次试试。");
    },
  });

  // 已确定购入（已收藏只认这个）：与想预定星标分开，可同时存在。
  const togglePurchased = useMutation({
    mutationFn: (args: { variantName: string; purchased: boolean }) =>
      api.set_variant_purchased({
        title: item.title,
        release_date: item.release_date,
        variant_name: args.variantName,
        purchased: args.purchased,
      }),
    onMutate: async (args) => {
      setMarkError("");
      await queryClient.cancelQueries({ queryKey: ["releases"] });
      const previous = queryClient.getQueryData<ReleasesData>(["releases"]);
      if (previous) {
        queryClient.setQueryData<ReleasesData>(["releases"], {
          ...previous,
          items: previous.items.map((entry) =>
            entry.id === item.id
              ? {
                  ...entry,
                  variants: entry.variants.map((variant) =>
                    variant.name === args.variantName
                      ? { ...variant, purchased: args.purchased }
                      : variant,
                  ),
                }
              : entry,
          ),
        });
      }
      return { previous };
    },
    onError: (_error, _args, context) => {
      if (context?.previous) {
        queryClient.setQueryData(["releases"], context.previous);
      }
      setMarkError("购入标记没保存上，再点一次试试。");
    },
  });

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 sm:items-center sm:p-6"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`《${item.title}》详情`}
        className="max-h-[92dvh] w-full max-w-lg overflow-y-auto rounded-t-2xl border border-[var(--line)] bg-[var(--surface)] text-[var(--text)] sm:rounded-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="p-4">
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <PublisherBadge
                  publisher={item.publisher}
                  label={
                    item.publisher === "Other"
                      ? item.publisher_label
                      : item.publisher === "DC"
                        ? "DC"
                        : "MARVEL"
                  }
                />
                {item.character && (
                  <PrefBadge type="character" name={item.character} />
                )}
                {item.artist_preference && (
                  <PrefBadge type="artist" name={item.artist_preference} />
                )}
                {item.series_preference && (
                  <PrefBadge type="series" name={item.series_preference} />
                )}
                {crossHits.map((hit) => (
                  <span
                    key={hit.artist}
                    className="inline-flex max-w-full items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-bold text-white"
                    style={{ backgroundColor: PREF_META.artist.badge }}
                  >
                    <PrefTypeIcon type="artist" />
                    <span className="min-w-0 break-words">
                      {crossArtistLabel(hit)}
                    </span>
                  </span>
                ))}
                <span className="rounded-md border border-[var(--line)] px-1.5 py-0.5 text-xs font-bold">
                  {item.kind}
                </span>
              </div>
              <h3 className="font-display mt-2 text-xl leading-snug">
                {item.title}
              </h3>
              <div className="mt-2 flex flex-col gap-1 text-sm tabular-nums">
                <p className="flex flex-wrap items-center gap-x-1.5">
                  <span className="text-xs font-bold text-[var(--dim)]">
                    预定截止（FOC）
                  </span>
                  {deadline ? (
                    <>
                      <span className="font-bold">
                        {formatDateFull(deadline)}
                      </span>
                      <FocStatusLabel item={item} />
                    </>
                  ) : (
                    <span className="text-[var(--dim)]">未公布</span>
                  )}
                </p>
                <p className="flex flex-wrap items-center gap-x-1.5">
                  <span className="text-xs font-bold text-[var(--dim)]">
                    发售到店
                  </span>
                  <span className="font-bold">
                    {formatDateFull(item.release_date)} ·{" "}
                    {countdownLabel(days)}
                    {item.price !== null && ` · $${item.price.toFixed(2)}`}
                  </span>
                </p>
              </div>
              <p className="mt-1 text-xs text-[var(--dim)]">
                店里每周日截止预定，过了只能等发售日到店碰运气。
              </p>
              {(item.creators || item.note) && (
                <p className="mt-0.5 text-xs text-[var(--dim)]">
                  {[item.creators, item.note].filter(Boolean).join(" · ")}
                </p>
              )}
              {previousIssueLabel(item) && (
                <p
                  className="mt-1 text-xs font-bold"
                  style={{ color: "var(--preorder-soft-text)" }}
                >
                  {previousIssueLabel(item)}，这本还没标想预定，别漏期。
                </p>
              )}
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭详情"
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-[var(--ink)] bg-[var(--chip)] text-lg font-bold"
            >
              ×
            </button>
          </div>

          <div className="mt-3 flex flex-wrap gap-2">
            <ShareCardButton
              data={
                purchasedCount(item) > 0
                  ? collectionShareData(item)
                  : releaseShareData(item)
              }
            />
          </div>

          {marked.length > 0 && (
            <p
              role="status"
              className="mt-4 flex flex-wrap items-center gap-x-1.5 gap-y-1 rounded-xl px-3 py-2.5 text-sm"
              style={{
                backgroundColor: "var(--preorder-soft)",
                color: "var(--preorder-soft-text)",
              }}
            >
              <StarIcon filled />
              <span className="font-bold tabular-nums">
                想预定 {marked.length} 个变体：
              </span>
              <span className="tabular-nums">
                {marked
                  .map(
                    (variant) =>
                      `${variant.name}${variant.artist ? `（${variant.artist}）` : ""}${variant.price !== null ? ` $${variant.price.toFixed(2)}` : ""}${variant.appreciation_label ? ` · 单张潜力${variant.appreciation_label} ${variant.appreciation_score}` : " · 单张潜力待评估"}`,
                  )
                  .join("、")}
              </span>
            </p>
          )}
          {purchased.length > 0 && (
            <p
              role="status"
              className="mt-2 flex flex-wrap items-center gap-x-1.5 gap-y-1 rounded-xl px-3 py-2.5 text-sm"
              style={{
                backgroundColor: "var(--accent)",
                color: "var(--on-accent)",
              }}
            >
              <CheckIcon />
              <span className="font-bold tabular-nums">
                已确定购入 {purchased.length} 个变体（已收藏）：
              </span>
              <span className="tabular-nums">
                {purchased
                  .map(
                    (variant) =>
                      `${variant.name}${variant.artist ? `（${variant.artist}）` : ""}${variant.price !== null ? ` $${variant.price.toFixed(2)}` : ""}`,
                  )
                  .join("、")}
              </span>
            </p>
          )}
          {markError && (
            <p role="alert" className="mt-2 text-sm font-bold text-[var(--marvel)]">
              {markError}
            </p>
          )}

          {item.midtown_deal && (
            <a
              href={item.midtown_deal.product_url}
              target="_blank"
              rel="noreferrer"
              aria-label={`这本在中城降价 ${item.midtown_deal.discount_percent}%，现价 ${money(item.midtown_deal.sale_price)}，去中城看`}
              className="mt-4 flex min-h-11 flex-wrap items-center gap-2 rounded-xl border border-[var(--line)] bg-[var(--bg)] px-3 py-2"
            >
              <span className="rounded-md bg-[var(--marvel-badge)] px-1.5 py-0.5 text-xs font-bold whitespace-nowrap text-white tabular-nums">
                中城 -{item.midtown_deal.discount_percent}%
              </span>
              <span className="text-sm tabular-nums">
                现价{" "}
                <span className="font-display text-base text-[var(--marvel)]">
                  {money(item.midtown_deal.sale_price)}
                </span>{" "}
                <span className="text-[var(--dim)] line-through">
                  {money(item.midtown_deal.original_price)}
                </span>
              </span>
              <span className="ml-auto text-xs font-bold whitespace-nowrap">
                去中城&nbsp;↗
              </span>
            </a>
          )}

          {item.buzz_score !== null && item.buzz_label ? (
            <BuzzDetails
              score={item.buzz_score}
              label={item.buzz_label}
              basis={item.buzz_basis}
              checkedAt={item.buzz_checked_at}
              color={
                item.publisher === "DC"
                  ? "var(--dc)"
                  : item.publisher === "Marvel"
                    ? "var(--marvel)"
                    : "var(--accent)"
              }
            />
          ) : (
            <p className="mt-3 text-xs text-[var(--dim)]">
              讨论度还没查；可在对话里说「帮我更新漫画墙」让 DSH 助手补查。
            </p>
          )}

          <AppreciationDetails item={item} />

          <h4 className="font-display mt-5 text-base">
            封面画廊
            {item.variants.length > 0 && (
              <span className="ml-2 text-xs font-normal text-[var(--dim)]">
                共 {item.variants.length} 个变体 · 点开全屏 · 星标想预定 ·
                对勾已确定购入（入已收藏） · 绿标是单张潜力
                {crossHits.length > 0 && " · 紫框是偏好画师画的那张"}
              </span>
            )}
          </h4>
          {item.variants.length === 0 ? (
            <p className="mt-2 rounded-xl border border-dashed border-[var(--line)] bg-[var(--bg)] px-3 py-4 text-center text-sm text-[var(--dim)]">
              变体封面暂缺
            </p>
          ) : (
            <div className="mt-2 grid grid-cols-2 gap-3 sm:grid-cols-3">
              {item.variants.map((variant, index) => (
                <VariantCover
                  key={variant.name}
                  item={item}
                  variant={variant}
                  crossArtist={crossArtistByVariant.get(variant.name) ?? null}
                  onOpen={() => setViewerIndex(index)}
                  onTogglePreorder={() =>
                    togglePreorder.mutate({
                      variantName: variant.name,
                      want: !variant.want_preorder,
                    })
                  }
                  onTogglePurchased={() =>
                    togglePurchased.mutate({
                      variantName: variant.name,
                      purchased: !variant.purchased,
                    })
                  }
                />
              ))}
            </div>
          )}

          <a
            href={item.source_url}
            target="_blank"
            rel="noreferrer"
            aria-label={`查看《${item.title}》的来源：${item.source_name}`}
            className="mt-3 inline-flex min-h-11 items-center text-sm font-bold underline underline-offset-2"
          >
            来源：{item.source_name}&nbsp;↗
          </a>
          <span className="ml-3 text-xs text-[var(--dim)] tabular-nums">
            {item.verified_at
              ? `核查于 ${formatDateYMD(item.verified_at)}`
              : "未记录核查日期"}
            {item.cover_checked_at
              ? ` · 封面查于 ${formatDateYMD(item.cover_checked_at)}`
              : ""}
          </span>
        </div>
      </div>

      {viewerIndex !== null && (
        <VariantViewer
          item={item}
          initialIndex={viewerIndex}
          crossArtistByVariant={crossArtistByVariant}
          onClose={() => setViewerIndex(null)}
        />
      )}
    </div>
  );
}

function VariantCover({
  item,
  variant,
  crossArtist,
  onOpen,
  onTogglePreorder,
  onTogglePurchased,
}: {
  item: Release;
  variant: ReleaseVariant;
  // 同画师跨刊命中：这张是偏好画师画的（书本身没挂画师归属），
  // 紫框高亮 + 紫标，值为偏好画师名。
  crossArtist: string | null;
  onOpen: () => void;
  onTogglePreorder: () => void;
  onTogglePurchased: () => void;
}) {
  const src = variantCoverSrc(variant);
  const [imgFailed, onImgError] = useImageFailed(src);
  const marked = variant.want_preorder;
  const bought = variant.purchased;
  return (
    <figure>
      <button
        type="button"
        onClick={onOpen}
        aria-label={`全屏看《${item.title}》${variant.name}${variant.artist ? `，画师 ${variant.artist}` : ""}${crossArtist ? `，偏好画师 ${crossArtist} 也画了这张` : ""}`}
        className="block w-full overflow-hidden rounded-xl border border-[var(--ink)] bg-[var(--bg)] shadow-[3px_3px_0_0_var(--shadow)] transition-transform active:translate-x-0.5 active:translate-y-0.5 active:shadow-[1px_1px_0_0_var(--shadow)]"
        style={
          crossArtist
            ? {
                borderColor: PREF_META.artist.badge,
                borderWidth: 2,
                boxShadow: `3px 3px 0 0 ${PREF_META.artist.badge}`,
              }
            : undefined
        }
      >
        <span className="block aspect-[480/738] w-full">
          {src && !imgFailed ? (
            <img
              src={src}
              alt={`《${item.title}》${variant.name} 封面`}
              loading="lazy"
              decoding="async"
              onError={onImgError}
              className="h-full w-full object-cover object-center"
            />
          ) : (
            <span className="flex h-full w-full items-center justify-center p-3 text-center text-xs font-bold text-[var(--dim)]">
              暂无封面图
            </span>
          )}
        </span>
      </button>
      <figcaption className="pt-1.5 text-xs leading-snug">
        <span className="font-bold">{variant.name}</span>
        {variant.kind && (
          <span className="ml-1 rounded-md border border-[var(--line)] px-1 py-px text-xs font-bold">
            {variant.kind}
          </span>
        )}
        <span className="block text-[var(--dim)] tabular-nums">
          {[variant.artist, variant.price !== null ? `$${variant.price.toFixed(2)}` : null]
            .filter(Boolean)
            .join(" · ")}
        </span>
        {crossArtist && (
          <span
            className="mt-1 inline-flex max-w-full items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-bold text-white"
            style={{ backgroundColor: PREF_META.artist.badge }}
          >
            <PrefTypeIcon type="artist" />
            <span className="min-w-0 break-words">
              偏好画师 · {crossArtist} 也画了这张
            </span>
          </span>
        )}
        {variant.appreciation_score !== null ? (
          <span className="mt-1 block">
            <VariantAppreciationBadge variant={variant} />
            {variant.appreciation_basis && (
              <span className="mt-1 block leading-snug text-[var(--dim)]">
                {variant.appreciation_basis}
              </span>
            )}
          </span>
        ) : (
          marked && (
            <span className="mt-1 block text-[var(--dim)]">
               单张潜力待评估，每日 09:15 的窗口刷新会补
            </span>
          )
        )}
        <VariantSecondaryBadge variant={variant} />
      </figcaption>
      <button
        type="button"
        aria-pressed={marked}
        aria-label={
          marked
            ? `取消想预定：《${item.title}》${variant.name}`
            : `标为想预定：《${item.title}》${variant.name}`
        }
        onClick={onTogglePreorder}
        style={
          marked
            ? {
                backgroundColor: "var(--preorder-soft)",
                color: "var(--preorder-soft-text)",
                borderColor: "var(--preorder-badge)",
              }
            : undefined
        }
        className={`mt-2 flex min-h-11 w-full items-center justify-center gap-1.5 rounded-full border px-3 text-[13px] font-bold whitespace-nowrap transition-colors ${
          marked
            ? ""
            : "border-[var(--line)] bg-[var(--chip)] text-[var(--dim)]"
        }`}
      >
        <span
          className="inline-flex"
          style={marked ? undefined : { color: "var(--preorder)" }}
        >
          <StarIcon filled={marked} />
        </span>
        {marked ? "已标想预定" : "想预定"}
      </button>
      <button
        type="button"
        aria-pressed={bought}
        aria-label={
          bought
            ? `取消已确定购入：《${item.title}》${variant.name}`
            : `标为已确定购入（加入已收藏）：《${item.title}》${variant.name}`
        }
        onClick={onTogglePurchased}
        className={`mt-1.5 flex min-h-11 w-full items-center justify-center gap-1.5 rounded-full border px-3 text-[13px] font-bold whitespace-nowrap transition-colors ${
          bought
            ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]"
            : "border-[var(--line)] bg-[var(--chip)] text-[var(--dim)]"
        }`}
      >
        <CheckIcon />
        {bought ? "已确定购入" : "确定购入"}
      </button>
    </figure>
  );
}

function VariantViewer({
  item,
  initialIndex,
  crossArtistByVariant,
  onClose,
}: {
  item: Release;
  initialIndex: number;
  crossArtistByVariant: Map<string, string>;
  onClose: () => void;
}) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState(initialIndex);
  const variants = item.variants;

  useEffect(() => {
    const scroller = scrollerRef.current;
    if (scroller) {
      scroller.scrollLeft = initialIndex * scroller.clientWidth;
    }
  }, [initialIndex]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const goTo = (next: number) => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const clamped = Math.max(0, Math.min(variants.length - 1, next));
    scroller.scrollTo({
      left: clamped * scroller.clientWidth,
      behavior: "smooth",
    });
  };

  const current = variants[index];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`《${item.title}》封面全屏预览`}
      className="fixed inset-0 z-[60] bg-black text-white"
      onClick={(event) => event.stopPropagation()}
    >
      <div
        ref={scrollerRef}
        onScroll={(event) => {
          const el = event.currentTarget;
          if (el.clientWidth > 0) {
            setIndex(Math.round(el.scrollLeft / el.clientWidth));
          }
        }}
        className="h-scroll flex h-full snap-x snap-mandatory"
      >
        {variants.map((variant, variantIndex) => {
          const src =
            Math.abs(variantIndex - index) <= 1
              ? variantCoverSrc(variant)
              : null;
          return (
            <div
              key={variant.name}
              className="flex h-full w-full shrink-0 snap-center items-center justify-center px-2 py-14"
            >
              {src ? (
                <img
                  src={src}
                  alt={`《${item.title}》${variant.name} 封面`}
                  loading="lazy"
                  decoding="async"
                  className="max-h-full max-w-full object-contain"
                />
              ) : (
                <p className="text-sm font-bold text-white/70">
                  {variant.name} 暂无封面图
                </p>
              )}
            </div>
          );
        })}
      </div>

      {current && (
        <p className="absolute right-0 bottom-safe-offset-4 left-0 px-4 text-center text-sm font-bold">
          {current.name}
          {crossArtistByVariant.get(current.name) &&
            ` · 偏好画师 ${crossArtistByVariant.get(current.name)} 也画了这张`}
          {current.want_preorder && " · ★ 想预定"}
          {current.purchased && " · ✓ 已确定购入"}
          {current.appreciation_label &&
            ` · 单张潜力${current.appreciation_label} ${current.appreciation_score}`}
          {current.secondary_price !== null &&
            ` · 二级 ${formatUsd(Math.round(current.secondary_price * 100))}`}
          {current.kind && ` · ${current.kind}`}
          {current.artist && ` · ${current.artist}`}
          {current.price !== null && ` · $${current.price.toFixed(2)}`}
          <span className="ml-2 text-xs text-white/70 tabular-nums">
            {index + 1} / {variants.length}
          </span>
        </p>
      )}
      <button
        type="button"
        onClick={onClose}
        aria-label="关闭全屏预览"
        className="absolute top-safe-offset-3 right-3 flex h-11 w-11 items-center justify-center rounded-full border border-white/70 bg-black/50 text-lg font-bold"
      >
        ×
      </button>
      {index > 0 && (
        <button
          type="button"
          onClick={() => goTo(index - 1)}
          aria-label="上一张封面"
          className="absolute top-1/2 left-2 flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full border border-white/70 bg-black/50 text-lg font-bold"
        >
          ‹
        </button>
      )}
      {index < variants.length - 1 && (
        <button
          type="button"
          onClick={() => goTo(index + 1)}
          aria-label="下一张封面"
          className="absolute top-1/2 right-2 flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full border border-white/70 bg-black/50 text-lg font-bold"
        >
          ›
        </button>
      )}
    </div>
  );
}

// 已收藏系列高价期刊：点开一个系列看关键期号/首登场/高价与独占
// 变体，带最近成交价、估值、涨幅、品相和来源。价格每周由
// refresh_calendar 派查价任务更新（CovrPrice 周榜/eBay 成交，
// 有证据才写）；没查到可靠成交的只列名不写价。
function SeriesKeySheet({
  series,
  onClose,
}: {
  series: string;
  onClose: () => void;
}) {
  const query = useQuery({
    queryKey: ["series-key-issues", series],
    queryFn: () => api.list_series_key_issues({ series }),
  });
  const items = query.data?.items ?? [];

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 sm:items-center sm:p-6"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`${series} 高价期刊`}
        className="max-h-[92dvh] w-full max-w-lg overflow-y-auto rounded-t-2xl border border-[var(--line)] bg-[var(--surface)] text-[var(--text)] sm:rounded-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="px-5 pt-5 pb-safe-offset-5">
          <div className="flex items-start gap-3">
            <span
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-white"
              style={{ backgroundColor: PREF_META.series.badge }}
            >
              <PrefTypeIcon type="series" className="h-5 w-5" />
            </span>
            <div className="min-w-0 flex-1">
              <h2 className="font-display text-xl leading-snug">
                {series} 高价期刊
              </h2>
              <p className="mt-1 text-xs text-[var(--dim)]">
          关键期号、首登场、高价与独占变体。价格是最近可靠成交价和来源估值，由 DSH 助手查证后更新，只展示不推荐购买。
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label={`关闭 ${series} 高价期刊`}
              className="ml-auto flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-[var(--ink)] bg-[var(--chip)] text-lg font-bold"
            >
              ×
            </button>
          </div>

          {query.isPending ? (
            <p className="py-12 text-center text-sm text-[var(--dim)]">
              正在读 {series} 的高价期刊…
            </p>
          ) : query.isError ? (
            <div className="py-12 text-center">
              <p className="text-sm text-[var(--dim)]">
                高价期刊没加载出来。
              </p>
              <button
                type="button"
                onClick={() => query.refetch()}
                className="mt-4 min-h-11 rounded-full border border-[var(--ink)] bg-[var(--chip)] px-5 text-sm font-bold"
              >
                重新加载
              </button>
            </div>
          ) : items.length === 0 ? (
            <p className="py-12 text-center text-sm leading-relaxed text-[var(--dim)]">
              还没查到 {series} 的高价期刊。每日 09:15 的窗口刷新会按到期情况派查价任务（CovrPrice
            热榜、eBay 成交），查到后写回会显示在这里；之后的价格可由 DSH 助手复查更新。
            </p>
          ) : (
            <div className="mt-4 flex flex-col gap-3">
              {items.map((item) => (
                <SeriesKeyCard key={item.id} item={item} />
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function keyPriceText(cents: number): string {
  return cents % 100 === 0 ? `$${cents / 100}` : money(cents / 100);
}

function isHomepageSource(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.pathname === "/" || parsed.pathname === "";
  } catch {
    return true;
  }
}

const SeriesKeyCard = memo(function SeriesKeyCard({
  item,
}: {
  item: SeriesKeyIssue;
}) {
  const coverSrc =
    item.cover_url ??
    (item.cover_asset
      ? (BUNDLED_VARIANT_COVERS[item.cover_asset] ?? null)
      : null);
  const [coverFailed, onCoverError] = useImageFailed(coverSrc);
  return (
    <article className="flex gap-3 rounded-xl border border-[var(--line)] bg-[var(--bg)] p-3">
      <span
        className={`block aspect-[480/738] w-16 shrink-0 self-start overflow-hidden rounded-md bg-[var(--surface)] ${
          coverSrc && !coverFailed
            ? "border border-[var(--ink)] shadow-[2px_2px_0_0_var(--shadow)]"
            : "border border-dashed border-[var(--line)]"
        }`}
      >
        {coverSrc && !coverFailed ? (
          <img
            src={coverSrc}
            alt={`《${item.title}》封面`}
            loading="lazy"
            decoding="async"
            onError={onCoverError}
            className="h-full w-full object-cover object-center"
          />
        ) : (
          <span className="flex h-full w-full items-center justify-center px-0.5 text-center text-xs leading-tight font-bold text-[var(--dim)]">
            暂无封面
          </span>
        )}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-bold text-white"
            style={{ backgroundColor: PREF_META.series.badge }}
          >
            <PrefTypeIcon type="series" />
            {item.kind}
          </span>
          {item.trend_percent !== null && (
            <span
              role="img"
              aria-label={`涨幅 ${item.trend_percent > 0 ? "+" : ""}${Number(item.trend_percent.toFixed(1))}%${item.trend_basis ? `，${item.trend_basis}` : ""}`}
              className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-bold tabular-nums ${
                item.trend_percent > 0
                  ? "bg-[var(--marvel-soft)] text-[var(--marvel-soft-text)]"
                  : item.trend_percent < 0
                    ? "bg-[var(--appreciation-soft)] text-[var(--appreciation-soft-text)]"
                    : "bg-[var(--chip)] text-[var(--dim)]"
              }`}
            >
              <span aria-hidden="true">
                {item.trend_percent > 0
                  ? "↑"
                  : item.trend_percent < 0
                    ? "↓"
                    : "→"}
              </span>
              {item.trend_percent > 0 ? "+" : ""}
              {Number(item.trend_percent.toFixed(1))}%
            </span>
          )}
        </div>
        <h3 className="font-display mt-1.5 leading-snug">{item.title}</h3>
        {item.note && (
          <p className="mt-1 text-[13px] leading-relaxed text-[var(--dim)]">
            {item.note}
          </p>
        )}
        <p className="mt-1.5 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 tabular-nums">
          {item.price_cents !== null ? (
            <>
              <span className="text-xs font-bold text-[var(--dim)]">
                最近成交
              </span>
              <span className="font-display text-xl leading-none text-[var(--marvel)]">
                {keyPriceText(item.price_cents)}
              </span>
            </>
          ) : (
            <span className="text-sm font-bold text-[var(--dim)]">
              暂无可靠成交价
            </span>
          )}
          {item.fmv_cents !== null && (
            <span className="text-[13px] text-[var(--dim)]">
              估值 {keyPriceText(item.fmv_cents)}
            </span>
          )}
          {item.condition && (
            <span className="text-[13px] text-[var(--dim)]">
              {item.condition}
            </span>
          )}
        </p>
        {item.trend_basis && (
          <p className="mt-0.5 text-xs text-[var(--dim)]">{item.trend_basis}</p>
        )}
        <p className="mt-1 text-xs leading-relaxed text-[var(--dim)] tabular-nums">
          来源：
          <a
            href={item.source_url}
            target="_blank"
            rel="noreferrer"
            aria-label={`打开来源：${item.source_name} 关于《${item.title}》的价格记录`}
            className="-my-2.5 inline-block py-2.5 font-bold text-[var(--text)] underline underline-offset-2"
          >
            {item.source_name}&nbsp;↗
          </a>
          {isHomepageSource(item.source_url) && (
            <span className="ml-1 rounded border border-dashed border-[var(--line)] px-1 py-0.5 text-[11px] font-bold">
              来源仅首页 · 成交页待补
            </span>
          )}
          {item.source_date && (
            <span>{` · ${formatDateYMD(item.source_date)}`}</span>
          )}
          <span>{` · 查于 ${formatDateYMD(item.checked_at)}`}</span>
        </p>
      </div>
    </article>
  );
});

const HotComics = memo(function HotComics({
  data,
  loading,
  error,
  onRetry,
  series,
  onOpenSeries,
  onOpenPrefs,
}: {
  data: HotData | undefined;
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  series: string[];
  onOpenSeries: (name: string) => void;
  onOpenPrefs: () => void;
}) {
  const items = data?.items ?? [];
  return (
    <section aria-label="近期热炒" className="pt-2">
      <p className="pt-1 text-xs text-[var(--dim)]">
        二手市场价格记录，波动大，只展示不推荐购买。
      </p>

      <div className="mt-3 rounded-xl border border-[var(--line)] bg-[var(--surface)] p-4">
        <div className="flex items-center gap-2">
          <span
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-white"
            style={{ backgroundColor: PREF_META.series.badge }}
          >
            <PrefTypeIcon type="series" className="h-5 w-5" />
          </span>
          <h3
            className="font-display text-lg"
            style={{ color: PREF_META.series.color }}
          >
            我的收藏系列
          </h3>
        </div>
        <p className="mt-1.5 text-xs text-[var(--dim)]">
          点开看该系列关键期号、首登场和高价变体的最近成交价，由 DSH 助手查证后更新。
        </p>
        {series.length > 0 ? (
          <div className="mt-3 flex flex-wrap gap-2">
            {series.map((name) => (
              <button
                key={name}
                type="button"
                onClick={() => onOpenSeries(name)}
                aria-label={`查看 ${name} 高价期刊`}
                className="flex min-h-11 items-center gap-1.5 rounded-full border border-[var(--ink)] px-3.5 text-sm font-bold text-white"
                style={{ backgroundColor: PREF_META.series.badge }}
              >
                <PrefTypeIcon type="series" className="h-4 w-4" />
                {name}
                <span aria-hidden="true">高价期刊 ›</span>
              </button>
            ))}
          </div>
        ) : (
          <p className="mt-2 text-sm text-[var(--dim)]">
            还没收藏系列。
            <button
              type="button"
              onClick={onOpenPrefs}
              className="min-h-11 font-bold text-[var(--text)] underline underline-offset-2"
            >
              去「我的偏好」添加
            </button>
            （如 示例系列），新刊进日历，高价期刊在这里看。
          </p>
        )}
      </div>

      {loading ? (
        <ListSkeleton label="正在看最近什么被炒起来了…" />
      ) : error ? (
        <div className="py-16 text-center">
          <p className="text-sm text-[var(--dim)]">热炒记录没加载出来。</p>
          <button
            type="button"
            onClick={onRetry}
            className="mt-4 min-h-11 rounded-full border border-[var(--ink)] bg-[var(--chip)] px-5 text-sm font-bold"
          >
            重新加载
          </button>
        </div>
      ) : items.length === 0 ? (
        <div className="py-16 text-center">
          <p className="text-sm text-[var(--dim)]">
            还没有热炒记录；在对话里说「帮我更新漫画墙」让 DSH 助手查证写回。
          </p>
          <div className="mt-4 flex flex-wrap justify-center gap-2">
            <button
              type="button"
              onClick={onRetry}
              className="min-h-11 rounded-full border border-[var(--line)] px-5 text-sm font-bold"
            >
              刷新本地数据
            </button>
            <button
              type="button"
              onClick={onOpenPrefs}
              className="min-h-11 rounded-full border border-[var(--ink)] bg-[var(--chip)] px-5 text-sm font-bold"
            >
              打开我的偏好
            </button>
          </div>
        </div>
      ) : (
        <div className="mt-3 flex flex-col gap-3">
          {items.map((item) => (
            <HotComicCard key={item.id} item={item} />
          ))}
        </div>
      )}
    </section>
  );
});

// 价格走势小箭头：红涨绿跌（中文行情习惯），→ 平。只在有可靠数据时
// 出现；basis 写清时间窗，成交量涨幅注明是量非价。
function HotTrendRow({ trend }: { trend: NonNullable<HotComic["trend"]> }) {
  const arrow =
    trend.direction === "up" ? "↑" : trend.direction === "down" ? "↓" : "→";
  const word =
    trend.direction === "up" ? "涨" : trend.direction === "down" ? "跌" : "持平";
  const percentText =
    trend.percent === null
      ? trend.direction === "flat"
        ? "持平"
        : word
      : `${trend.percent > 0 ? "+" : ""}${Number(trend.percent.toFixed(1))}%`;
  const chipClass =
    trend.direction === "up"
      ? "bg-[var(--marvel-soft)] text-[var(--marvel-soft-text)]"
      : trend.direction === "down"
        ? "bg-[var(--appreciation-soft)] text-[var(--appreciation-soft-text)]"
        : "bg-[var(--chip)] text-[var(--dim)]";
  return (
    <p className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm tabular-nums">
      <span
        role="img"
        aria-label={`走势${word}${trend.percent === null ? "" : ` ${percentText}`}，${trend.basis}`}
        className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-bold ${chipClass}`}
      >
        <span aria-hidden="true">{arrow}</span>
        {percentText}
      </span>
      <span className="text-xs text-[var(--dim)]">{trend.basis}</span>
    </p>
  );
}

const HotComicCard = memo(function HotComicCard({ item }: { item: HotComic }) {
  return (
    <article className="cv-auto rounded-xl border border-[var(--line)] bg-[var(--surface)] p-4">
      <div className="flex items-start gap-3">
        <h3 className="font-display min-w-0 flex-1 leading-snug">
          {item.title}
        </h3>
        <PublisherBadge
          publisher={item.publisher}
          label={
            item.publisher === "Other"
              ? item.publisher_label
              : item.publisher.toUpperCase()
          }
        />
      </div>
      <p className="mt-2 text-sm leading-relaxed">
        <span className="font-bold">为什么热：</span>
        {item.reason}
      </p>
      <p className="mt-1.5 text-sm leading-relaxed tabular-nums">
        <span className="font-bold text-[var(--marvel)]">价格：</span>
        {item.price_evidence}
      </p>
      {item.trend && <HotTrendRow trend={item.trend} />}
      <p className="mt-2 text-xs leading-relaxed text-[var(--dim)] tabular-nums">
        来源：
        <a
          href={item.source_url}
          target="_blank"
          rel="noreferrer"
          aria-label={`打开来源：${item.source_name} 关于《${item.title}》的记录`}
          className="-my-2.5 inline-block py-2.5 font-bold whitespace-nowrap text-[var(--text)] underline underline-offset-2"
        >
          {item.source_name}&nbsp;↗
        </a>
        {item.source_date && (
          <span className="whitespace-nowrap">
            {` · ${formatDateYMD(item.source_date)}`}
          </span>
        )}
        <span className="whitespace-nowrap">
          {` · 查于 ${formatDateYMD(item.checked_at)}`}
        </span>
      </p>
    </article>
  );
});

const MidtownDeals = memo(function MidtownDeals({
  data,
  loading,
  error,
  onRetry,
  favoriteCharacters,
  favoriteArtists,
  favoriteSeries,
}: {
  data: DealsData | undefined;
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  favoriteCharacters: Set<string>;
  favoriteArtists: Set<string>;
  favoriteSeries: Set<string>;
}) {
  // Main buttons up top （全部 / 我的 / 筛选）, multi-select in the sheet:
  // publishers narrow (AND), picked characters + artists union against
  // each deal's preference hits.
  const [dealSel, setDealSel] = useState<FilterSelection>({});
  const [mineOnly, setMineOnly] = useState(false);
  const [dealFilterOpen, setDealFilterOpen] = useState(false);
  const dealFilterCount = filterCount(dealSel);
  const allDeals = data?.deals ?? [];
  const shown = allDeals.filter((deal) => {
    if (
      mineOnly &&
      !deal.preference_hit &&
      deal.calendar_match === null
    ) {
      return false;
    }
    const publishers = dealSel.publishers ?? [];
    if (publishers.length > 0 && !publishers.includes(deal.publisher)) {
      return false;
    }
    const characters = dealSel.characters ?? [];
    const artists = dealSel.artists ?? [];
    const seriesSel = dealSel.series ?? [];
    if (characters.length > 0 || artists.length > 0 || seriesSel.length > 0) {
      const characterHit = deal.preference_character_hits.some((name) =>
        characters.includes(name),
      );
      const artistHit = deal.preference_artist_hits.some((name) =>
        artists.includes(name),
      );
      const seriesHit = deal.preference_series_hits.some((name) =>
        seriesSel.includes(name),
      );
      if (!characterHit && !artistHit && !seriesHit) return false;
    }
    return true;
  });
  const promo = data?.promo ?? null;

  return (
    <section aria-label="中城降价" className="pt-3">
      {promo && (
        <a
          href={promo.url}
          target="_blank"
          rel="noreferrer"
          aria-label={`中城全站大促：${promo.title}，点开去中城看看`}
          className="block rounded-xl border border-[var(--line)] bg-[var(--surface)] px-4 py-3"
        >
          <span className="flex flex-wrap items-center gap-2">
            <span className="rounded-md bg-[var(--marvel-badge)] px-2 py-0.5 text-xs font-bold text-white">
              全站大促
            </span>
            {promo.discount_percent !== null && (
              <span className="font-display text-lg text-[var(--marvel)] tabular-nums">
                最高 {promo.discount_percent}% off
              </span>
            )}
          </span>
          <span className="font-display mt-1 block text-base">
            {promo.title}
          </span>
          {promo.subtitle && (
            <span className="mt-0.5 block text-sm text-[var(--dim)]">
              {promo.subtitle}&nbsp;↗
            </span>
          )}
        </a>
      )}

      <nav
        aria-label="降价筛选"
        className="flex flex-wrap items-center gap-2 py-3"
      >
        <button
          type="button"
          aria-pressed={!mineOnly && dealFilterCount === 0}
          onClick={() => {
            setDealSel({});
            setMineOnly(false);
          }}
          className={`min-h-11 shrink-0 rounded-full border border-[var(--ink)] px-4 text-sm font-bold whitespace-nowrap transition-colors ${
            !mineOnly && dealFilterCount === 0
              ? "bg-[var(--accent)] text-[var(--on-accent)]"
              : "bg-[var(--chip)]"
          }`}
        >
          全部
        </button>
        <button
          type="button"
          aria-pressed={mineOnly}
          aria-label="只看命中偏好角色、偏好画师或新刊日历的降价"
          onClick={() => setMineOnly((value) => !value)}
          className={`min-h-11 shrink-0 rounded-full border border-[var(--ink)] px-4 text-sm font-bold whitespace-nowrap transition-colors ${
            mineOnly
              ? "bg-[var(--accent)] text-[var(--on-accent)]"
              : "bg-[var(--chip)]"
          }`}
        >
          我的
        </button>
        <FilterButton
          count={dealFilterCount}
          onOpen={() => setDealFilterOpen(true)}
          onClear={() => setDealSel({})}
        />
        <span className="ml-auto text-xs text-[var(--dim)]">
          价格以商品页为准
        </span>
      </nav>

      {loading ? (
        <ListSkeleton label="正在看中城今天降了什么…" />
      ) : error ? (
        <div className="py-16 text-center">
          <p className="text-sm text-[var(--dim)]">降价没加载出来。</p>
          <button
            type="button"
            onClick={onRetry}
            className="mt-4 min-h-11 rounded-full border border-[var(--ink)] bg-[var(--chip)] px-5 text-sm font-bold"
          >
            重新加载
          </button>
        </div>
      ) : shown.length === 0 ? (
        <div className="py-16 text-center">
          <p className="text-sm text-[var(--dim)]">
            {!mineOnly && dealFilterCount === 0
              ? "今天还没有值得报的降价。"
              : mineOnly && dealFilterCount === 0
                ? "现在没有命中你偏好或日历的降价，价格以商品页为准。"
                : "没有符合现在筛选的降价。"}
          </p>
          <div className="mt-4 flex flex-wrap justify-center gap-2">
            <button
              type="button"
              onClick={onRetry}
              className="min-h-11 rounded-full border border-[var(--line)] px-5 text-sm font-bold"
            >
              刷新本地数据
            </button>
            {(mineOnly || dealFilterCount > 0) && (
              <button
                type="button"
                onClick={() => {
                  setDealSel({});
                  setMineOnly(false);
                }}
                className="min-h-11 rounded-full border border-[var(--ink)] bg-[var(--chip)] px-5 text-sm font-bold"
              >
                清除筛选，看全部
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {shown.map((deal) => (
            <DealCard key={deal.id} deal={deal} />
          ))}
        </div>
      )}

      {dealFilterOpen && (
        <FilterSheet
          title="筛选降价"
          groups={[
            {
              key: "publishers",
              title: "出版社",
              options: [
                { value: "DC", label: "DC" },
                { value: "Marvel", label: "Marvel" },
                { value: "Other", label: "其他" },
              ],
            },
            {
              key: "characters",
              title: "角色偏好",
              type: "character",
              options: [...favoriteCharacters].map((name) => ({
                value: name,
                label: name,
              })),
              emptyHint: "还没选偏好角色。关掉这里，点上面「我的偏好」先选几个。",
            },
            {
              key: "artists",
              title: "画师偏好",
              type: "artist",
              options: [...favoriteArtists].map((name) => ({
                value: name,
                label: name,
              })),
              emptyHint: "还没选偏好画师。关掉这里，点上面「我的偏好」先选几个。",
            },
            {
              key: "series",
              title: "系列偏好",
              type: "series",
              options: [...favoriteSeries].map((name) => ({
                value: name,
                label: name,
              })),
              emptyHint:
                "还没收藏系列。关掉这里，点上面「我的偏好」在系列偏好里加一个。",
            },
          ]}
          selection={dealSel}
          onApply={setDealSel}
          onClose={() => setDealFilterOpen(false)}
        />
      )}
    </section>
  );
});

// A cached cover URL can expire between sessions; fall back to the
// placeholder instead of a broken-image icon until the refresh lands.
function useImageFailed(src: string | null): [boolean, () => void] {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  return [src !== null && failedSrc === src, () => setFailedSrc(src)];
}

function dealCoverSrc(deal: Deal): string | null {
  if (deal.cover_url) return deal.cover_url;
  if (deal.cover_asset) return BUNDLED_DEAL_COVERS[deal.cover_asset] ?? null;
  return null;
}

function money(value: number): string {
  return `$${value.toFixed(2)}`;
}

function formatExpiry(iso: string): string {
  const date = new Date(iso);
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "America/New_York",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
  return `${parts} 美东截止`;
}

const DealCard = memo(function DealCard({ deal }: { deal: Deal }) {
  const src = dealCoverSrc(deal);
  const [imgFailed, onImgError] = useImageFailed(src);
  return (
    <a
      href={deal.product_url}
      target="_blank"
      rel="noreferrer"
      aria-label={`去中城看《${deal.title}》，现价 ${money(deal.sale_price)}，降 ${deal.discount_percent}%${deal.preference_character_hits.map((name) => `，命中偏好角色 ${name}`).join("")}${deal.preference_artist_hits.map((name) => `，命中偏好画师 ${name}`).join("")}${deal.preference_series_hits.map((name) => `，命中偏好系列 ${name}`).join("")}${deal.calendar_match ? "，新刊日历上有这本" : ""}`}
      className="cv-auto flex gap-3 rounded-xl border border-[var(--line)] bg-[var(--surface)] p-3 transition-colors active:bg-[var(--bg)]"
    >
      <span className="block w-[72px] shrink-0 self-start overflow-hidden rounded-lg border border-[var(--line)] bg-[var(--bg)]">
        <span className="block aspect-[480/738] w-full">
          {src && !imgFailed ? (
            <img
              src={src}
              alt={`《${deal.title}》封面`}
              loading="lazy"
              decoding="async"
              onError={onImgError}
              className="h-full w-full object-cover object-center"
            />
          ) : (
            <span
              className="flex h-full w-full items-center justify-center p-2 text-center text-xs font-bold text-white"
              style={{ backgroundColor: publisherBadgeColor(deal.publisher) }}
            >
              {deal.publisher_label}
            </span>
          )}
        </span>
      </span>

      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-1.5">
          <PublisherBadge
            publisher={deal.publisher}
            label={
              deal.publisher === "Other"
                ? deal.publisher_label
                : deal.publisher.toUpperCase()
            }
          />
          {deal.preference_character_hits.map((name) => (
            <PrefBadge key={`c-${name}`} type="character" name={name} />
          ))}
          {deal.preference_artist_hits.map((name) => (
            <PrefBadge key={`a-${name}`} type="artist" name={name} />
          ))}
          {deal.preference_series_hits.map((name) => (
            <PrefBadge key={`s-${name}`} type="series" name={name} />
          ))}
          {deal.calendar_match && (
            <span className="rounded-md border border-[var(--ink)] bg-[var(--chip)] px-1.5 py-0.5 text-xs font-bold whitespace-nowrap tabular-nums">
              日历上有 · {formatDate(deal.calendar_match.release_date)}发售
            </span>
          )}
        </span>
        <span className="mt-1.5 line-clamp-2 block text-[15px] leading-snug font-bold">
          {deal.title}
        </span>

        <span className="mt-2 flex flex-wrap items-baseline gap-x-2 gap-y-1 tabular-nums">
          <span className="font-display text-[22px] leading-none text-[var(--marvel)]">
            {money(deal.sale_price)}
          </span>
          <span className="text-sm text-[var(--dim)] line-through">
            {money(deal.original_price)}
          </span>
          <span className="rounded-md bg-[var(--marvel-badge)] px-1.5 py-0.5 text-xs font-bold text-white">
            -{deal.discount_percent}%
          </span>
          <span className="ml-auto text-xs font-bold whitespace-nowrap text-[var(--text)]">
            去中城&nbsp;↗
          </span>
        </span>

        <span className="mt-1.5 block text-xs text-[var(--dim)] tabular-nums">
          <span className="font-bold whitespace-nowrap text-[var(--text)]">
            省 {money(deal.savings)}
          </span>
          {deal.expires_at && (
            <span className="whitespace-nowrap">
              {` · ${formatExpiry(deal.expires_at)}`}
            </span>
          )}
          <span className="whitespace-nowrap">
            {` · 发现于 ${formatDateYMD(deal.found_date)}`}
          </span>
        </span>
      </span>
    </a>
  );
});

function ListSkeleton({ label }: { label: string }) {
  return (
    <div className="pt-3">
      <p role="status" className="sr-only">
        {label}
      </p>
      <div aria-hidden="true" className="flex flex-col gap-3">
        {[0, 1, 2].map((slot) => (
          <div
            key={slot}
            className="rounded-xl border border-[var(--line)] bg-[var(--surface)] p-4"
          >
            <div className="h-5 w-2/3 rounded-md bg-[var(--bg)] motion-safe:animate-pulse" />
            <div className="mt-2 h-4 w-full rounded-md bg-[var(--bg)] motion-safe:animate-pulse" />
            <div className="mt-2 h-4 w-1/2 rounded-md bg-[var(--bg)] motion-safe:animate-pulse" />
          </div>
        ))}
      </div>
    </div>
  );
}

function SectionHeading({ title, aside }: { title: string; aside?: string }) {
  return (
    <div className="comic-section-heading mb-3 flex items-baseline gap-3">
      <h2 className="font-display text-lg">{title}</h2>
      {aside && (
        <span className="text-xs text-[var(--dim)] tabular-nums">{aside}</span>
      )}
      <span aria-hidden="true" className="h-px flex-1 bg-[var(--line)]" />
    </div>
  );
}

function coverSrc(comic: Comic): string | null {
  if (comic.cover_url) return comic.cover_url;
  if (comic.cover_asset) return BUNDLED_COVERS[comic.cover_asset] ?? null;
  return null;
}

function previewSrcs(comic: Comic): string[] {
  const srcs: string[] = [];
  for (const image of comic.preview_images) {
    const src =
      image.url ?? (image.asset ? BUNDLED_PREVIEWS[image.asset] : undefined);
    if (src) srcs.push(src);
  }
  return srcs;
}

function publisherColor(publisher: Comic["publisher"]): string {
  return publisher === "DC" ? "var(--dc)" : "var(--marvel)";
}

// Badge fills use the deep publisher colors in both modes so white text
// stays >=4.5:1; "Other" uses the ink fill with its on-color.
function publisherBadgeColor(publisher: "DC" | "Marvel" | "Other"): string {
  return publisher === "DC"
    ? "var(--dc-badge)"
    : publisher === "Marvel"
      ? "var(--marvel-badge)"
      : "var(--accent)";
}

function PublisherBadge({
  publisher,
  label,
}: {
  publisher: "DC" | "Marvel" | "Other";
  label: string;
}) {
  return (
    <span
      className="shrink-0 rounded-md px-1.5 py-0.5 text-xs font-bold whitespace-nowrap"
      style={{
        backgroundColor: publisherBadgeColor(publisher),
        color: publisher === "Other" ? "var(--on-accent)" : "#ffffff",
      }}
    >
      {label}
    </span>
  );
}

const ComicCard = memo(function ComicCard({
  comic,
  size,
  characterHits,
  artistHitName,
  onOpen,
  onToggle,
}: {
  comic: Comic;
  size: "hero" | "medium" | "small";
  characterHits: string[];
  artistHitName: string | null;
  onOpen: (id: number) => void;
  onToggle: (comic: Comic, target: "want" | "read" | "skip") => void;
}) {
  const src = coverSrc(comic);
  const [imgFailed, onImgError] = useImageFailed(src);
  // Card meta is one short line: main character + artist surname
  // (full artist name lives in the detail).
  const artistShort = comic.artist
    ? (comic.artist.trim().split(/\s+/).pop() ?? comic.artist)
    : null;
  const meta =
    size === "small"
      ? ""
      : [comic.characters[0], artistShort].filter(Boolean).join(" · ") ||
        comic.creators;
  const showBuzz =
    size !== "small" && comic.buzz_score !== null && comic.buzz_score >= 60;
  return (
    <article className="flex h-full flex-col">
      <button
        type="button"
        onClick={() => onOpen(comic.id)}
        aria-label={`查看《${comic.title_zh}》详情${characterHits.map((name) => `，命中偏好角色 ${name}`).join("")}${artistHitName ? `，命中偏好画师 ${artistHitName}` : ""}`}
        className="relative block w-full overflow-hidden rounded-xl border border-[var(--ink)] bg-[var(--surface)] text-left shadow-[3px_3px_0_0_var(--shadow)] transition-transform active:translate-x-0.5 active:translate-y-0.5 active:shadow-[1px_1px_0_0_var(--shadow)]"
      >
        <span className="block aspect-[480/738] w-full">
          {src && !imgFailed ? (
            <img
              src={src}
              alt={`《${comic.title_zh}》封面`}
              loading={size === "hero" ? "eager" : "lazy"}
              fetchPriority={size === "hero" ? "high" : "low"}
              decoding="async"
              onError={onImgError}
              className={`h-full w-full object-cover object-center ${
                comic.status === "read" ? "saturate-[0.55]" : ""
              }`}
            />
          ) : (
            <span
              className="flex h-full w-full flex-col items-center justify-center gap-2 p-3 text-center"
              style={{ backgroundColor: publisherBadgeColor(comic.publisher) }}
            >
              <span className="font-display text-lg text-white">
                {comic.title_zh}
              </span>
              <span className="text-xs text-white/85">{comic.title_en}</span>
            </span>
          )}
        </span>
      </button>

      <div className="flex-1 pt-2.5">
        <h3
          className={`font-display line-clamp-2 leading-snug ${
            size === "small" ? "min-h-10 text-sm" : "min-h-11 text-base"
          }`}
        >
          《{comic.title_zh}》
        </h3>
        {size !== "small" && (
          <p className="mt-1 flex min-h-5 items-center gap-2 text-xs text-[var(--dim)]">
            <span className="min-w-0 flex-1 truncate">{meta}</span>
            {showBuzz && (
              <span className="shrink-0 rounded-md bg-[var(--accent)] px-1.5 py-0.5 font-bold whitespace-nowrap text-[var(--on-accent)] tabular-nums">
                讨论度 {comic.buzz_score}
              </span>
            )}
          </p>
        )}
        {/* Preference hits under the title, not on the cover: the full
            「偏好角色 · 超人」 / 「偏好画师 · 示例画师」 label needs the
            width, and the cover art stays uncovered. */}
        {(characterHits.length > 0 || artistHitName) && (
          <p className="mt-1.5 flex flex-wrap gap-1">
            {characterHits.map((name) => (
              <PrefBadge key={name} type="character" name={name} />
            ))}
            {artistHitName && <PrefBadge type="artist" name={artistHitName} />}
          </p>
        )}
      </div>

      <StatusButtons comic={comic} compact={size === "small"} onToggle={onToggle} />
    </article>
  );
}, (prev, next) =>
  prev.comic === next.comic &&
  prev.size === next.size &&
  prev.artistHitName === next.artistHitName &&
  prev.onOpen === next.onOpen &&
  prev.onToggle === next.onToggle &&
  prev.characterHits.join("\u0000") === next.characterHits.join("\u0000"));

function StatusButtons({
  comic,
  compact = false,
  showSkip = false,
  onToggle,
}: {
  comic: Comic;
  compact?: boolean;
  showSkip?: boolean;
  onToggle: (comic: Comic, target: "want" | "read" | "skip") => void;
}) {
  // One quiet segmented strip under the card text instead of two heavy
  // ink pills: idle halves are dim text on the surface, 想看 active is a
  // publisher-tinted wash with a filled bookmark, 看过 active a neutral
  // ink wash with a check (done, so it recedes). Same strip in detail.
  const base = `flex min-h-11 flex-1 items-center justify-center gap-1.5 px-1 transition-colors ${
    compact ? "text-[13px]" : "text-sm"
  }`;
  const idleClass = "font-medium text-[var(--dim)] hover:text-[var(--text)]";
  const wantActive = comic.status === "want";
  const readActive = comic.status === "read";
  const skipActive = comic.status === "skip";
  const iconSize = compact ? 14 : 15;
  return (
    <div className="mt-auto pt-3">
      <div className="flex divide-x divide-[var(--line)] overflow-hidden rounded-xl border border-[var(--line)] bg-[var(--surface)]">
        <button
          type="button"
          aria-pressed={wantActive}
          aria-label={
            wantActive
              ? `取消《${comic.title_zh}》的想看标记`
              : `把《${comic.title_zh}》标为想看`
          }
          onClick={() => onToggle(comic, "want")}
          style={
            wantActive
              ? {
                  backgroundColor:
                    comic.publisher === "DC"
                      ? "var(--dc-soft)"
                      : "var(--marvel-soft)",
                  color:
                    comic.publisher === "DC"
                      ? "var(--dc-soft-text)"
                      : "var(--marvel-soft-text)",
                }
              : undefined
          }
          className={`${base} ${wantActive ? "font-bold" : idleClass}`}
        >
          <svg
            width={iconSize}
            height={iconSize}
            viewBox="0 0 24 24"
            fill={wantActive ? "currentColor" : "none"}
            stroke="currentColor"
            strokeWidth="2"
            strokeLinejoin="round"
            aria-hidden="true"
            className="shrink-0"
          >
            <path d="M6 3.5h12V21l-6-4.2L6 21z" />
          </svg>
          想看
        </button>
        <button
          type="button"
          aria-pressed={readActive}
          aria-label={
            readActive
              ? `取消《${comic.title_zh}》的看过标记`
              : `把《${comic.title_zh}》标为看过`
          }
          onClick={() => onToggle(comic, "read")}
          className={`${base} ${
            readActive
              ? "bg-[var(--line)] font-bold text-[var(--text)]"
              : idleClass
          }`}
        >
          <svg
            width={iconSize}
            height={iconSize}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={readActive ? "3" : "2"}
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            className="shrink-0"
          >
            <path d="M4.5 12.5l5 5L19.5 7" />
          </svg>
          看过
        </button>
        {showSkip && (
          <button
            type="button"
            aria-pressed={skipActive}
            aria-label={
              skipActive
                ? `取消《${comic.title_zh}》的不感兴趣标记`
                : `把《${comic.title_zh}》标为不感兴趣（会降低推荐权重）`
            }
            onClick={() => onToggle(comic, "skip")}
            className={`${base} ${
              skipActive
                ? "bg-[var(--marvel-soft)] font-bold text-[var(--marvel-soft-text)]"
                : idleClass
            }`}
          >
            <span aria-hidden="true" className="text-base leading-none">
              ×
            </span>
            不感兴趣
          </button>
        )}
      </div>
    </div>
  );
}

function ComicDetail({
  comic,
  favoriteCharacters,
  artistLiked,
  onClose,
  onToggle,
  onToggleArtist,
}: {
  comic: Comic;
  favoriteCharacters: Set<string>;
  artistLiked: boolean;
  onClose: () => void;
  onToggle: (comic: Comic, target: "want" | "read" | "skip") => void;
  onToggleArtist: (artist: string) => void;
}) {
  const src = coverSrc(comic);
  const [imgFailed, onImgError] = useImageFailed(src);
  const previews = previewSrcs(comic);
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);
  const hitCharacters = comic.characters.filter((name) =>
    favoriteCharacters.has(name),
  );

  // Esc closes the detail sheet, matching ReleaseDetail / SeriesKeySheet /
  // the full-screen viewers. While the inner preview viewer is open it owns
  // Escape, so don't close the whole detail underneath it.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && viewerIndex === null) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, viewerIndex]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 sm:items-center sm:p-6"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`《${comic.title_zh}》详情`}
        className="max-h-[92dvh] w-full max-w-lg overflow-y-auto rounded-t-2xl border border-[var(--line)] bg-[var(--surface)] text-[var(--text)] sm:rounded-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="relative bg-[var(--bg)]">
          {/* Same fixed 480/738 cover frame as every card (width capped
              so the frame is ~38dvh tall); object-cover center-crops
              instead of letting each image's own ratio set the height. */}
          <div className="mx-auto aspect-[480/738] w-[min(100%,24.7dvh)] overflow-hidden">
            {src && !imgFailed ? (
              <img
                src={src}
                alt={`《${comic.title_zh}》封面`}
                decoding="async"
                onError={onImgError}
                className="h-full w-full object-cover object-center"
              />
            ) : (
              <div
                className="flex h-full w-full flex-col items-center justify-center gap-2 p-6 text-center"
                style={{ backgroundColor: publisherBadgeColor(comic.publisher) }}
              >
                <span className="font-display text-2xl text-white">
                  {comic.title_zh}
                </span>
                <span className="text-sm text-white/85">{comic.title_en}</span>
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭详情"
            className="absolute top-3 right-3 flex h-11 w-11 items-center justify-center rounded-full border border-[var(--ink)] bg-[var(--chip)] text-lg font-bold"
          >
            ×
          </button>
        </div>

        <div className="px-5 pt-4 pb-safe-offset-5">
          <h2 className="font-display text-2xl leading-snug">
            《{comic.title_zh}》
          </h2>
          <p className="mt-1 text-sm break-words text-[var(--dim)]">
            {comic.title_en}
          </p>
          <p className="mt-2 text-sm text-[var(--dim)] tabular-nums">
            <span
              className="font-bold"
              style={{ color: publisherColor(comic.publisher) }}
            >
              {comic.publisher === "DC" ? "DC" : "MARVEL"}
            </span>
            {` · ${comic.creators} · ${formatDateFull(comic.date)}推荐`}
          </p>

          <StatusButtons comic={comic} onToggle={onToggle} showSkip />

          <div className="mt-3 flex flex-wrap gap-2">
            <ShareCardButton data={recommendationShareData(comic)} />
          </div>
          {(comic.highlight_tags ?? []).length > 0 && (
            <p className="mt-2 flex flex-wrap items-center gap-1 text-xs">
              <span className="font-bold text-[var(--dim)]">亮点：</span>
              {(comic.highlight_tags ?? []).map((tag) => (
                <span
                  key={tag}
                  className="rounded-md border border-[var(--ink)] bg-[var(--chip)] px-1.5 py-0.5 font-bold"
                >
                  {tag}
                </span>
              ))}
            </p>
          )}

          {(comic.characters.length > 0 || comic.art_style) && (
            <p className="h-scroll -mx-5 mt-3 flex gap-2 px-5 py-0.5">
              {comic.characters.map((name) => {
                const liked = favoriteCharacters.has(name);
                return (
                  <span
                    key={name}
                    style={
                      liked
                        ? { backgroundColor: PREF_META.character.badge }
                        : undefined
                    }
                    className={`inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--ink)] px-3 py-1.5 text-xs font-bold whitespace-nowrap ${
                      liked ? "text-white" : "bg-[var(--chip)]"
                    }`}
                  >
                    <span
                      className="inline-flex"
                      style={
                        liked
                          ? undefined
                          : { color: PREF_META.character.color }
                      }
                    >
                      <PrefTypeIcon type="character" />
                    </span>
                    {name}
                  </span>
                );
              })}
              {comic.art_style && (
                <span className="shrink-0 rounded-full border border-dashed border-[var(--ink)] px-3 py-1.5 text-xs font-bold whitespace-nowrap">
                  画风 · {comic.art_style}
                </span>
              )}
            </p>
          )}
          {(hitCharacters.length > 0 || (artistLiked && comic.artist)) && (
            <p className="mt-2 flex flex-wrap items-center gap-1.5">
              <span className="text-xs font-bold">命中你的偏好：</span>
              {hitCharacters.map((name) => (
                <PrefBadge key={name} type="character" name={name} />
              ))}
              {artistLiked && comic.artist && (
                <PrefBadge type="artist" name={comic.artist} />
              )}
            </p>
          )}

          {previews.length > 0 && (
            <section aria-label="内页预览" className="mt-5">
              <div className="flex items-baseline gap-2">
                <h3 className="font-display text-base">内页预览</h3>
                <span className="text-xs text-[var(--dim)]">
                  左右滑 · 点一页放大
                </span>
              </div>
              <div className="h-scroll mt-2 flex snap-x snap-mandatory gap-3 pb-1">
                {previews.map((preview, index) => (
                  <button
                    key={preview}
                    type="button"
                    onClick={() => setViewerIndex(index)}
                    aria-label={`放大看《${comic.title_zh}》内页第 ${index + 1} 页`}
                    className="w-[72%] shrink-0 snap-center overflow-hidden rounded-xl border border-[var(--ink)] bg-[var(--bg)] sm:w-[52%]"
                  >
                    <img
                      src={preview}
                      alt={`《${comic.title_zh}》内页第 ${index + 1} 页`}
                      loading="lazy"
                      decoding="async"
                      className="aspect-[480/738] w-full object-cover object-center"
                    />
                  </button>
                ))}
              </div>
            </section>
          )}

          <DetailSection title="为什么推荐" body={comic.reason} />
          <DetailSection title="简介" body={comic.synopsis} />
          <DetailSection title="从哪开始读" body={comic.start_from} />

          {comic.buzz_score !== null && comic.buzz_label && (
            <BuzzDetails
              score={comic.buzz_score}
              label={comic.buzz_label}
              basis={comic.buzz_basis}
              checkedAt={comic.buzz_checked_at}
              color={publisherColor(comic.publisher)}
            />
          )}

          {comic.artist && (
            <div className="mt-5 flex flex-wrap items-center gap-3">
              <p className="flex items-center gap-1 text-sm">
                <span
                  className="inline-flex"
                  style={{ color: PREF_META.artist.color }}
                >
                  <PrefTypeIcon type="artist" className="h-4 w-4" />
                </span>
                内页画师：<span className="font-bold">{comic.artist}</span>
              </p>
              <button
                type="button"
                aria-pressed={artistLiked}
                aria-label={
                  artistLiked
                    ? `取消偏好画师 ${comic.artist}`
                    : `把 ${comic.artist} 设为偏好画师，以后多推他的作品`
                }
                onClick={() => onToggleArtist(comic.artist ?? "")}
                style={
                  artistLiked
                    ? { backgroundColor: PREF_META.artist.badge }
                    : undefined
                }
                className={`flex min-h-11 items-center gap-1.5 rounded-full border border-[var(--ink)] px-4 text-sm font-bold transition-colors ${
                  artistLiked ? "text-white" : "bg-[var(--chip)]"
                }`}
              >
                <PrefTypeIcon type="artist" className="h-4 w-4" />
                {artistLiked ? "已是偏好画师 ✓" : "设为偏好画师"}
              </button>
            </div>
          )}
        </div>
      </div>

      {viewerIndex !== null && (
        <PreviewViewer
          title={comic.title_zh}
          previews={previews}
          initialIndex={viewerIndex}
          onClose={() => setViewerIndex(null)}
        />
      )}
    </div>
  );
}

function PreviewViewer({
  title,
  previews,
  initialIndex,
  onClose,
}: {
  title: string;
  previews: string[];
  initialIndex: number;
  onClose: () => void;
}) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState(initialIndex);

  useEffect(() => {
    const scroller = scrollerRef.current;
    if (scroller) {
      scroller.scrollLeft = initialIndex * scroller.clientWidth;
    }
  }, [initialIndex]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const goTo = (next: number) => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const clamped = Math.max(0, Math.min(previews.length - 1, next));
    scroller.scrollTo({ left: clamped * scroller.clientWidth, behavior: "smooth" });
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`《${title}》内页全屏预览`}
      className="fixed inset-0 z-[60] bg-black text-white"
      onClick={(event) => event.stopPropagation()}
    >
      <div
        ref={scrollerRef}
        onScroll={(event) => {
          const el = event.currentTarget;
          if (el.clientWidth > 0) {
            setIndex(Math.round(el.scrollLeft / el.clientWidth));
          }
        }}
        className="h-scroll flex h-full snap-x snap-mandatory"
      >
        {previews.map((preview, pageIndex) => (
          <div
            key={preview}
            className="flex h-full w-full shrink-0 snap-center items-center justify-center px-2 py-14"
          >
            {Math.abs(pageIndex - index) <= 1 ? (
              <img
                src={preview}
                alt={`《${title}》内页第 ${pageIndex + 1} 页`}
                loading={pageIndex === initialIndex ? "eager" : "lazy"}
                decoding="async"
                className="max-h-full max-w-full object-contain"
              />
            ) : (
              <span aria-hidden="true" className="text-sm text-white/50">
                第 {pageIndex + 1} 页
              </span>
            )}
          </div>
        ))}
      </div>

      <button
        type="button"
        onClick={onClose}
        aria-label="关闭全屏预览"
        className="absolute top-safe-offset-3 right-3 flex h-11 w-11 items-center justify-center rounded-full border border-white/70 bg-black/50 text-lg font-bold"
      >
        ×
      </button>
      {index > 0 && (
        <button
          type="button"
          onClick={() => goTo(index - 1)}
          aria-label="上一页内页"
          className="absolute top-1/2 left-2 flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full border border-white/70 bg-black/50 text-lg font-bold"
        >
          ‹
        </button>
      )}
      {index < previews.length - 1 && (
        <button
          type="button"
          onClick={() => goTo(index + 1)}
          aria-label="下一页内页"
          className="absolute top-1/2 right-2 flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full border border-white/70 bg-black/50 text-lg font-bold"
        >
          ›
        </button>
      )}
      <p className="absolute right-0 bottom-safe-offset-4 left-0 text-center text-sm tabular-nums">
        {index + 1} / {previews.length}
      </p>
    </div>
  );
}

function DetailSection({ title, body }: { title: string; body: string }) {
  return (
    <section className="mt-5">
      <h3 className="font-display text-base">{title}</h3>
      <p className="mt-1.5 text-[15px] leading-relaxed">{body}</p>
    </section>
  );
}

function parseDate(value: string): { year: number; month: number; day: number } {
  const [year = 1970, month = 1, day = 1] = value.split("-").map(Number);
  return { year, month, day };
}

function formatDate(value: string): string {
  const { month, day } = parseDate(value);
  return `${month}月${day}日`;
}

function formatDateYMD(value: string): string {
  const { year, month, day } = parseDate(value);
  return `${year}年${month}月${day}日`;
}

function formatDateFull(value: string): string {
  const { year, month, day } = parseDate(value);
  const weekday = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][
    new Date(Date.UTC(year, month - 1, day)).getUTCDay()
  ];
  return `${year}年${month}月${day}日 ${weekday}`;
}
