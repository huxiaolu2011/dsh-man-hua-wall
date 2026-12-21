// Build the DSH client bundle from the original React App.
// 1. bundling with esbuild (React + JSX runtime stay external -> DSH's shared
//    module table supplies the one React instance);
// 2. wrap the CJS output into window.__ModuleLoader__.load(...).
//
// `scripts/build-css.mjs` must have produced build/theme.scoped.css first
// (`npm run build:css`). The repo's `client.js` is the checked-in product of
// these two steps.
import { build } from "esbuild";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
await build({
  absWorkingDir: root,
  entryPoints: ["client/src/plugin.tsx"],
  outfile: "build/client.bundle.cjs",
  bundle: true,
  format: "cjs",
  platform: "browser",
  target: "chrome120",
  jsx: "automatic",
  loader: { ".css": "text", ".webp": "dataurl", ".jpg": "dataurl", ".jpeg": "dataurl", ".png": "dataurl" },
  external: ["react", "react/jsx-runtime"],
  define: { "process.env.NODE_ENV": '"production"' },
  legalComments: "none",
  logLevel: "info",
});
await import("./wrap-client.mjs");
