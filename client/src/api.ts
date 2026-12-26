// REST client: every former platform "action" is POST /manhua/api/actions/:name
// with a JSON body; the response is the action's return value as JSON.
// The /manhua prefix is the Host plugin's webServer prefix route in DSH.
import type { Actions } from "../../server/src/actions";

type Handler<K extends keyof Actions> = Actions[K]["handler"];
export type ApiResponse<_T, K extends keyof Actions> = Awaited<ReturnType<Handler<K>>>;
export type ApiRequest<_T, K extends keyof Actions> = Parameters<Handler<K>>[1];

async function call(name: string, args: unknown) {
  const res = await fetch(`/manhua/api/actions/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(args ?? {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as any)?.error || `${name} 请求失败 (${res.status})`);
  return data;
}

export const api = new Proxy({} as { [K in keyof Actions]: (args: ApiRequest<unknown, K>) => Promise<ApiResponse<unknown, K>> }, {
  get: (_t, prop: string) => (args: unknown) => call(prop, args),
});

export type AiScheduleTask = {
  id: string;
  title: string;
  status: string;
  scheduledAt: string | null;
  updatedAt: string | null;
};

export type AiSchedulesData = {
  optIn: boolean;
  allActive: boolean;
  tasks: AiScheduleTask[];
};

async function readJsonResponse(res: Response) {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as any)?.error || `请求失败 (${res.status})`);
  }
  return data;
}

export async function getAiSchedules(): Promise<AiSchedulesData> {
  return readJsonResponse(await fetch("/manhua/api/ai-schedules")) as Promise<AiSchedulesData>;
}

export async function toggleAiSchedule(input: {
  id?: string;
  all?: boolean;
  active: boolean;
}): Promise<AiSchedulesData> {
  const res = await fetch("/manhua/api/ai-schedules/toggle", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  return readJsonResponse(res) as Promise<AiSchedulesData>;
}

export type LocgEnrichResult = {
  ok: boolean;
  message: string;
  artists_added?: number;
  creators_set?: number;
  errors?: string[];
  missing_metadata?: Array<{ title: string; note: string }>;
};

export async function enrichLocgTitle(title: string): Promise<LocgEnrichResult> {
  const res = await fetch("/manhua/api/locg-enrich", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title }),
  });
  return readJsonResponse(res) as Promise<LocgEnrichResult>;
}

export type TaskHistoryJob = {
  id: string;
  label: string;
  enabled: boolean;
  lastStatus: string | null;
  lastRunAt: string | null;
  nextRunAt: string | null;
  lastMessage: string | null;
};

export type TaskHistoryRun = {
  id: string;
  label: string;
  startedAt: string;
  finishedAt: string;
  status: "ok" | "error";
  message: string;
};

export type TaskHistoryData = {
  running: string[];
  jobs: TaskHistoryJob[];
  history: TaskHistoryRun[];
  note: string;
};

export async function getTaskHistory(): Promise<TaskHistoryData> {
  return readJsonResponse(await fetch("/manhua/api/task-history")) as Promise<TaskHistoryData>;
}
