// Portable replacement for @hatch/space-sdk (server side).
// defineAction just records {description, request, response, handler};
// index.ts exposes each as REST POST /api/actions/:name and validates
// input/output with the same zod schemas. Ctx is built in index.ts:
// ctx.db() -> drizzle(better-sqlite3), ctx.blobs -> public/covers files,
// ctx.agent.spawnTask -> writes a prompt file under prompts/pending/
// (no agent runtime here; run it with any AI, then import its JSON),
// ctx.invalidateQueries -> no-op (client refetches via react-query).
import { z } from "zod";
export { z };

export interface Ctx {
  db<T = unknown>(): any;
  blobs: {
    put(key: string, bytes: Uint8Array, opts?: { contentType?: string }): Promise<void>;
    getUrl(key: string): Promise<string>;
    delete(key: string): Promise<void>;
  };
  invalidateQueries(_arg?: unknown): void;
  agent: {
    spawnTask(
      message: string,
      opts?: { expectsAction?: string; dedupeKey?: string },
    ): Promise<{ ok: boolean; taskFile?: string }>;
  };
}

export function defineAction<Req extends z.ZodTypeAny, Res extends z.ZodTypeAny>(def: {
  description: string;
  request: Req;
  response: Res;
  handler: (ctx: Ctx, args: z.infer<Req>) => Promise<z.infer<Res>>;
}) {
  return def;
}

export type ActionsModule = Record<
  string,
  ReturnType<typeof defineAction<any, any>>
>;
