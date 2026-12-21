// Compile the 墨线画廊 stylesheet with Tailwind v4's Node compiler.
// Vite's dev/build pipeline is not required: @tailwindcss/node compiles the
// same CSS and @tailwindcss/oxide scans the same React sources.
import { compile } from "@tailwindcss/node";
import { Scanner } from "@tailwindcss/oxide";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scopeCss, retargetDarkToHost } from "./scope-css.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = path.join(root, "client", "src");
const cssFile = path.join(srcDir, "theme.css");
const outDir = path.join(root, "build");
fs.mkdirSync(outDir, { recursive: true });

const css = fs.readFileSync(cssFile, "utf8");
const compiler = await compile(css, {
  base: srcDir,
  from: cssFile,
  onDependency() {},
});
const scanner = new Scanner({
  sources: [
    { base: srcDir, pattern: "**/*.{tsx,ts}", negated: false },
    { base: path.join(root, "client"), pattern: "index.html", negated: false },
  ],
});
const candidates = scanner.scan();
const out = compiler.build(candidates);
const scoped = retargetDarkToHost(scopeCss(out, ".mhw-scope"), ".mhw-scope");
fs.writeFileSync(path.join(outDir, "theme.css"), out, "utf8");
fs.writeFileSync(path.join(outDir, "theme.scoped.css"), scoped, "utf8");
console.log(`[css] candidates=${candidates.length} raw=${Buffer.byteLength(out)} scoped=${Buffer.byteLength(scoped)}`);
