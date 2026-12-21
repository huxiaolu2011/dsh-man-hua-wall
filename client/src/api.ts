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
