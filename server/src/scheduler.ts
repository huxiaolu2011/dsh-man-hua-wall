/**
 * Deterministic in-host daily jobs for 漫画推荐墙.
 *
 * These jobs cost no model tokens and run while DSH Desktop is open:
 *   - 08:55 Asia/Shanghai  LOCG cover debt (<=12 books)
 *   - 00:05 America/New_York  Midtown deals + promo sync (retry slots 00:35 / 01:05)
 *
 * They are intentionally NOT DSH "automation tasks": those deliver prompts
 * to agent sessions (for the future AI research workers: daily picks, buzz,
 * weekly report). Deterministic scraping belongs in the Host timer instead.
 * State lives in <dataDir>/scheduler.json and is also shown by
 * manhua_wall_status. If DSH was closed at a scheduled time, the next launch
 * catches up once on that day; a completed day is never re-run.
 */
import fs from "node:fs";
import path from "node:path";
import { fetchLocgCovers } from "./cover-jobs";
import { syncMidtown } from "./midtown-jobs";

export type ScheduledJobId = "cover_debt" | "midtown";
export type SchedulerTimeZone = "Asia/Shanghai" | "America/New_York";

export interface ScheduledJobState {
  id: ScheduledJobId;
  label: string;
  time: string; // HH:MM in the job's time zone (default Asia/Shanghai)
  /** Optional per-job IANA zone. Older state files omit it (Asia/Shanghai). */
  timezone?: SchedulerTimeZone;
  /** Extra daily slots in the same zone, e.g. Midtown's cheap stale-page retries. */
  extraTimes?: string[];
  enabled: boolean;
  lastRunDate: string | null;
  lastRunAt: string | null;
  lastStatus: "ok" | "error" | "running" | null;
  lastMessage: string | null;
  nextRunAt: string | null;
}

export interface SchedulerState {
  version: 1;
  timezone: "Asia/Shanghai";
  initializedAt: string;
  updatedAt: string;
  jobs: Record<ScheduledJobId, ScheduledJobState>;
  history?: ScheduledJobRun[];
}

export interface ScheduledJobRun {
  id: ScheduledJobId;
  label: string;
  startedAt: string;
  finishedAt: string;
  status: "ok" | "error";
  message: string;
}

const DAY_MS = 24 * 3600 * 1000;

/** 日志/历史里只保留可理解的结果，不保留本机绝对路径与邮箱。 */
export function sanitizeSchedulerMessage(value: unknown): string {
  return String(value ?? "")
    .replace(/[A-Za-z]:\\[^\r\n"'`<>]+?(?=\s|[)）]|$)/g, "<路径>")
    .replace(/\/(?:Users|home|private\/var|var\/folders)\/[^\s"'`)]+/g, "<路径>")
    .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, "<邮箱>");
}

type JobDefault = Pick<ScheduledJobState, "id" | "label" | "time" | "enabled" | "timezone" | "extraTimes">;

const JOB_DEFAULTS: JobDefault[] = [
  { id: "cover_debt", label: "LOCG 封面欠账", time: "08:55", enabled: true, timezone: "Asia/Shanghai" },
  {
    id: "midtown",
    label: "Midtown 折扣同步",
    // Just after the US Eastern date boundary; DST is handled by the zone.
    // Two extra slots retry only while the page still shows the previous batch.
    time: "00:05",
    enabled: true,
    timezone: "America/New_York",
    extraTimes: ["00:35", "01:05"],
  },
];

export function shanghaiDate(nowMs = Date.now()): string {
  return dateInTimeZone(nowMs, "Asia/Shanghai");
}

function parseTime(time: string): [number, number] {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time);
  if (!m) return [0, 0];
  return [
    Math.min(23, Math.max(0, Number(m[1]))),
    Math.min(59, Math.max(0, Number(m[2]))),
  ];
}

function partsInZone(nowMs: number, timeZone: string) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts: Record<string, number> = {};
  for (const part of formatter.formatToParts(new Date(nowMs))) {
    if (part.type !== "literal") parts[part.type] = Number(part.value);
  }
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour,
    minute: parts.minute,
    second: parts.second,
  };
}

/** YYYY-MM-DD for the given instant in an IANA time zone. */
export function dateInTimeZone(nowMs: number, timeZone: string): string {
  const p = partsInZone(nowMs, timeZone);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

function zonedTimeToUtc(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): number {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const offsetAt = (ms: number) => {
    const p = partsInZone(ms, timeZone);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
  };
  let ts = guess - offsetAt(guess);
  const corrected = guess - offsetAt(ts);
  if (corrected !== ts) ts = corrected;
  return ts;
}

/** Next occurrence of local wall time HH:MM in an IANA time zone, strictly after now. */
export function nextOccurrenceInZone(time: string, timeZone: string, nowMs = Date.now()): number {
  const [h, m] = parseTime(time);
  const now = partsInZone(nowMs, timeZone);
  let year = now.year;
  let month = now.month;
  let day = now.day;
  for (let i = 0; i < 4; i += 1) {
    const at = zonedTimeToUtc(year, month, day, h, m, timeZone);
    if (at > nowMs) return at;
    const next = new Date(Date.UTC(year, month - 1, day) + DAY_MS);
    year = next.getUTCFullYear();
    month = next.getUTCMonth() + 1;
    day = next.getUTCDate();
  }
  return nowMs + DAY_MS;
}

/** Next occurrence of local time "HH:MM" (Asia/Shanghai) strictly after now. */
export function nextOccurrence(time: string, nowMs = Date.now()): number {
  return nextOccurrenceInZone(time, "Asia/Shanghai", nowMs);
}

/** Whether today's local scheduled time has already passed. */
export function scheduledTimePassedToday(time: string, nowMs = Date.now()): boolean {
  const [h, m] = parseTime(time);
  const p = partsInZone(nowMs, "Asia/Shanghai");
  return p.hour * 60 + p.minute >= h * 60 + m;
}

function defaultJob(id: ScheduledJobId, nowMs: number): ScheduledJobState {
  const def = JOB_DEFAULTS.find((j) => j.id === id)!;
  const timezone = def.timezone ?? "Asia/Shanghai";
  return {
    ...def,
    extraTimes: def.extraTimes ? [...def.extraTimes] : undefined,
    lastRunDate: dateInTimeZone(nowMs, timezone),
    lastRunAt: null,
    lastStatus: null,
    lastMessage: null,
    nextRunAt: new Date(nextOccurrenceInZone(def.time, timezone, nowMs)).toISOString(),
  };
}

export function schedulerStateFile(dataDir: string): string {
  return path.join(dataDir, "scheduler.json");
}

export function loadSchedulerState(dataDir: string): SchedulerState | null {
  try {
    const raw = JSON.parse(fs.readFileSync(schedulerStateFile(dataDir), "utf8"));
    if (!raw || raw.version !== 1 || !raw.jobs) return null;
    return raw as SchedulerState;
  } catch {
    return null;
  }
}

export interface SchedulerHandle {
  stop(): void;
  status(): SchedulerState & {
    running: ScheduledJobId[];
    now: string;
    note: string;
    future_jobs: string[];
  };
  /** For tests only: trigger one job now. */
  runNow(id: ScheduledJobId): Promise<void>;
}

export function startManhuaScheduler(
  rt: any,
  packageRoot: string,
  log: (...a: any[]) => void = () => {},
  nowMs: number = Date.now(),
): SchedulerHandle {
  const dataDir: string = rt.paths.dataDir;
  const stateFile = schedulerStateFile(dataDir);
  const timers = new Map<ScheduledJobId, NodeJS.Timeout>();
  const running = new Set<ScheduledJobId>();
  let stopped = false;

  let state: SchedulerState;
  const existing = loadSchedulerState(dataDir);
  if (existing) {
    state = existing;
    state.timezone = "Asia/Shanghai";
    state.jobs = state.jobs || ({} as SchedulerState["jobs"]);
    for (const def of JOB_DEFAULTS) {
      if (!state.jobs[def.id]) {
        state.jobs[def.id] = defaultJob(def.id, nowMs);
        continue;
      }
      const job = state.jobs[def.id];
      job.label = def.label;
      // v1.5.3: the old default (14:08 Shanghai) predates the page-target
      // expiry check. Migrate it once to after the US Eastern day boundary.
      if (def.id === "midtown" && job.time === "14:08" && !job.timezone) {
        job.time = def.time;
        job.timezone = def.timezone;
        job.extraTimes = def.extraTimes ? [...def.extraTimes] : undefined;
      } else if (!job.time) {
        job.time = def.time;
      }
      if (!job.timezone) job.timezone = def.timezone ?? "Asia/Shanghai";
      if (job.extraTimes === undefined && def.extraTimes) job.extraTimes = [...def.extraTimes];
      job.enabled = job.enabled !== false;
    }
    state.history = Array.isArray(state.history)
      ? state.history.slice(-30)
      : [];
    for (const job of Object.values(state.jobs)) {
      if (job.lastMessage) job.lastMessage = sanitizeSchedulerMessage(job.lastMessage);
    }
    state.history = state.history.map((run) => ({
      ...run,
      message: sanitizeSchedulerMessage(run.message),
    }));
  } else {
    const jobs = {} as Record<ScheduledJobId, ScheduledJobState>;
    for (const def of JOB_DEFAULTS) jobs[def.id] = defaultJob(def.id, nowMs);
    state = {
      version: 1,
      timezone: "Asia/Shanghai",
      initializedAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
      jobs,
      history: [],
    };
  }

  function persist(): void {
    state.updatedAt = new Date().toISOString();
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(stateFile, JSON.stringify(state, null, 2) + "\n");
    } catch (error: any) {
      log(`[scheduler] 保存状态失败（非致命）：${error?.message ?? error}`);
    }
  }

  function clearTimer(id: ScheduledJobId): void {
    const timer = timers.get(id);
    if (timer) clearTimeout(timer);
    timers.delete(id);
  }

  const zoneOf = (job: ScheduledJobState): SchedulerTimeZone => job.timezone ?? "Asia/Shanghai";
  const slotsOf = (job: ScheduledJobState): string[] =>
    Array.from(new Set([job.time, ...(job.extraTimes ?? [])].filter(Boolean)));

  function nextJobOccurrence(job: ScheduledJobState, fromMs: number): number {
    const tz = zoneOf(job);
    let next = Infinity;
    for (const slot of slotsOf(job)) {
      let at = nextOccurrenceInZone(slot, tz, fromMs);
      // Multi-slot jobs (Midtown) only use the extra slots while today's batch
      // has not succeeded yet. Once lastRunDate == today, go to tomorrow.
      if ((job.extraTimes?.length ?? 0) > 0 && job.lastRunAt && dateInTimeZone(at, tz) === job.lastRunDate) {
        at = nextOccurrenceInZone(slot, tz, at);
      }
      if (at < next) next = at;
    }
    return Number.isFinite(next) ? next : nextOccurrenceInZone(job.time, tz, fromMs);
  }

  function schedule(id: ScheduledJobId): void {
    if (stopped) return;
    clearTimer(id);
    const job = state.jobs[id];
    if (!job.enabled) return;
    const next = nextJobOccurrence(job, Date.now());
    job.nextRunAt = new Date(next).toISOString();
    const delay = Math.max(1000, Math.min(next - Date.now(), 2_147_000_000));
    const timer = setTimeout(() => {
      void runJob(id);
    }, delay);
    timers.set(id, timer);
  }

  async function runJob(id: ScheduledJobId): Promise<void> {
    if (stopped) return;
    if (running.has(id)) {
      log(`[scheduler] ${state.jobs[id].label} 仍在运行，跳过本次`);
      return;
    }
    running.add(id);
    const job = state.jobs[id];
    const startedAt = new Date().toISOString();
    job.lastStatus = "running";
    job.lastRunAt = new Date().toISOString();
    job.lastMessage = "running";
    persist();
    clearTimer(id);
    try {
      let result: any;
      if (id === "midtown") {
        result = await syncMidtown(rt, packageRoot, {}, log);
      } else {
        result = await fetchLocgCovers(rt, packageRoot, { limit: 12 }, log);
      }
      job.lastStatus = result?.ok === false ? "error" : "ok";
      // For Midtown a failed/stale attempt must leave lastRunDate untouched so
      // the next slot (00:35 / 01:05 ET) can retry the same day.
      if (id === "midtown") {
        if (job.lastStatus === "ok") job.lastRunDate = dateInTimeZone(Date.now(), zoneOf(job));
      } else {
        job.lastRunDate = shanghaiDate();
      }
      job.lastMessage = sanitizeSchedulerMessage(result?.message ?? "").slice(0, 1200);
      log(`[scheduler] ${job.label}: ${job.lastStatus} — ${job.lastMessage}`);
    } catch (error: any) {
      if (id !== "midtown") job.lastRunDate = shanghaiDate();
      job.lastStatus = "error";
      job.lastMessage = sanitizeSchedulerMessage(error?.message ?? error).slice(0, 1200);
      log(`[scheduler] ${job.label} 失败：${job.lastMessage}`);
    } finally {
      running.delete(id);
      job.lastRunAt = new Date().toISOString();
      state.history = [
        ...(state.history ?? []),
        {
          id,
          label: job.label,
          startedAt,
          finishedAt: job.lastRunAt,
          status: job.lastStatus === "ok" ? "ok" : "error",
          message: String(job.lastMessage ?? "").slice(0, 1200),
        },
      ].slice(-30);
      schedule(id);
      // Persist after scheduling so nextRunAt in scheduler.json reflects the
      // new next occurrence, not the firing time that just passed.
      persist();
    }
  }

  // Initial scheduling. First-ever initialization marks today as "seen" so
  // installing the scheduler doesn't immediately launch every job. On later
  // launches, if today's time has passed and the job did not run today, run
  // it once as a catch-up.
  const catchUp: ScheduledJobId[] = [];
  if (existing) {
    for (const def of JOB_DEFAULTS) {
      const job = state.jobs[def.id];
      if (!job.enabled) continue;
      const tz = zoneOf(job);
      const p = partsInZone(nowMs, tz);
      const [h, m] = parseTime(job.time);
      const firstSlotPassed = p.hour * 60 + p.minute >= h * 60 + m;
      if (firstSlotPassed && job.lastRunDate !== dateInTimeZone(nowMs, tz) && job.lastRunDate !== undefined) {
        catchUp.push(def.id);
      }
    }
  }
  persist();
  for (const def of JOB_DEFAULTS) {
    const job = state.jobs[def.id];
    if (!job.enabled) continue;
    if (catchUp.includes(def.id)) {
      job.nextRunAt = new Date(Date.now() + 2500).toISOString();
      const timer = setTimeout(() => {
        void runJob(def.id);
      }, 2500);
      timers.set(def.id, timer);
    } else {
      schedule(def.id);
    }
  }
  // Persist the freshly computed nextRunAt (including catch-up timers).
  persist();

  return {
    stop() {
      stopped = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
    status() {
      return {
        ...state,
        running: [...running],
        now: new Date().toISOString(),
        note: "Host scripts run while DSH Desktop is open. Cover debt uses Asia/Shanghai 08:55; Midtown uses America/New_York 00:05 with stale-page retries at 00:35 / 01:05 (DST-aware). The three AI tasks are registered and kept active by the plugin through DSH ctx.schedule (new DSH session per run); the scheduler itself makes no model calls.",
        future_jobs: [
          "每日推荐 08:22（插件托管，通过 DSH ctx.schedule；每日新会话）",
          "每日窗口 / 讨论度 / 升值 09:15（插件托管，通过 DSH ctx.schedule；每日新会话）",
          "周四选书周报 14:32（插件托管，通过 DSH ctx.schedule；每周四新会话）",
        ],
      };
    },
    runNow(id: ScheduledJobId) {
      return runJob(id);
    },
  };
}
