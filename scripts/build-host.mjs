// Bundle the DSH Host runtime (actions + Drizzle + zod + node:sqlite adapter)
// into one ESM file. Node builtins stay external; pure-JS npm deps are inlined,
// so the installed plugin only needs Node >= 22.5 (node:sqlite).
import { build } from "esbuild";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
await build({
  absWorkingDir: root,
  entryPoints: ["server/src/runtime.ts"],
  outfile: "dist/runtime.mjs",
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  sourcemap: false,
  legalComments: "none",
  logLevel: "info",
});
