// DSH Client entry for 漫画推荐墙.
//
// This file is bundled by esbuild into client.js using the DSH module-loader
// wrapper. It renders the original 原版/portable App as a first-class DSH
// page inside the `main` slot and exposes it from the left panel through
// `sidebar.panellist` — no iframe, no separate window, no extra server.
import { Component, type ReactNode, useEffect, useRef } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { App } from "./App";
import scopedCss from "../../build/theme.scoped.css";

const PANEL = "man-hua-wall";
const LABEL = { zh: "漫画推荐墙", en: "Comic wall" };
const zh = typeof navigator !== "undefined" && String(navigator.language || "").toLowerCase().startsWith("zh");

// Shared across mounts of this page (same lifetime as the browser module):
// switching away and back keeps query data in memory as well as localStorage.
const queryClient = new QueryClient();

// DSH-specific integration kept outside the original Tailwind stylesheet.
// The page is a bounded main-panel surface, so it owns its vertical scroll.
// `position: fixed` overlays are aligned to the panel rectangle measured from
// the root element, rather than to the whole DSH window (which includes the
// sidebar and conversation chrome).
const HOST_CSS = `
.mhw-scope {
  height: 100%;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  position: relative;
  overscroll-behavior: contain;
  isolation: isolate;
  background: var(--bg);
  color: var(--text);
  color-scheme: light;
  font-family: "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", system-ui, sans-serif;
  scrollbar-width: thin;
  scrollbar-color: var(--line) transparent;
  -webkit-overflow-scrolling: touch;
}
body[data-ds-dark-theme] .mhw-scope { color-scheme: dark; }
.mhw-scope .min-h-dvh-safe { min-height: 100%; }
.mhw-scope .fixed.inset-0 {
  left: var(--mhw-left, 0px);
  top: var(--mhw-top, 0px);
  right: auto;
  bottom: auto;
  width: var(--mhw-width, 100vw);
  height: var(--mhw-height, 100vh);
}
.mhw-scope .fixed[class~="right-4"] {
  right: calc(100vw - var(--mhw-left, 0px) - var(--mhw-width, 100vw) + 1rem);
}
.mhw-scope .fixed[class~="left-1/2"] {
  left: calc(var(--mhw-left, 0px) + var(--mhw-width, 100vw) / 2);
}
.mhw-scope ::selection { background: var(--ink); color: var(--on-accent); }
`;

const THEME_STORAGE_KEY = "manhua-wall-theme-v1";
const SELF_HEAL_STAMP = "manhua-wall-self-heal-at";

function clearAppLocalState() {
  try {
    const doomed: string[] = [];
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (key && key !== THEME_STORAGE_KEY) doomed.push(key);
    }
    for (const key of doomed) window.localStorage.removeItem(key);
  } catch {
    /* storage denied — the reload path still runs */
  }
}

function reopenFresh() {
  const url = new URL(window.location.href);
  url.searchParams.set("mhw-fresh", String(Date.now()));
  window.location.replace(url.toString());
}

class WallErrorBoundary extends Component<
  { children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch() {
    try {
      const now = Date.now();
      const last = Number(window.sessionStorage.getItem(SELF_HEAL_STAMP) ?? "0");
      if (now - last > 15_000) {
        window.sessionStorage.setItem(SELF_HEAL_STAMP, String(now));
        clearAppLocalState();
        reopenFresh();
      }
    } catch {
      /* show the fallback panel below */
    }
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div
        className="mhw-scope"
        style={{ padding: "2rem 1.25rem", textAlign: "center" }}
      >
        <p style={{ fontWeight: 700 }}>漫画墙刚遇到错误，本地缓存已清理。</p>
        <p style={{ marginTop: "0.5rem", fontSize: "0.8rem", opacity: 0.75 }}>
          收藏、标记和偏好在服务器上，不受影响。
        </p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          style={{
            marginTop: "1rem",
            minHeight: "44px",
            padding: "0 1rem",
            borderRadius: "999px",
            border: "1px solid currentColor",
            background: "transparent",
            color: "inherit",
            fontWeight: 700,
          }}
        >
          重新打开漫画墙
        </button>
      </div>
    );
  }
}

function ManHuaWall() {
  const rootRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const rect = el.getBoundingClientRect();
      el.style.setProperty("--mhw-left", `${rect.left}px`);
      el.style.setProperty("--mhw-top", `${rect.top}px`);
      el.style.setProperty("--mhw-width", `${rect.width}px`);
      el.style.setProperty("--mhw-height", `${rect.height}px`);
    };
    const schedule = () => {
      if (!frame) frame = window.requestAnimationFrame(update);
    };
    update();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    ro?.observe(el);
    window.addEventListener("resize", schedule);
    // The sidebar collapse/expand shifts the panel without always resizing the
    // window; observing the body catches those layout changes too.
    const mo = typeof MutationObserver !== "undefined" ? new MutationObserver(schedule) : null;
    mo?.observe(document.body, { attributes: true, attributeFilter: ["class", "style", "data-ds-dark-theme"] });
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      ro?.disconnect();
      mo?.disconnect();
      window.removeEventListener("resize", schedule);
    };
  }, []);

  return (
    <div ref={rootRef} className="mhw-scope hatch-space-root" data-mhw-root="">
      <style>{scopedCss + HOST_CSS}</style>
      <WallErrorBoundary>
        <QueryClientProvider client={queryClient}>
          <App />
        </QueryClientProvider>
      </WallErrorBoundary>
    </div>
  );
}

function WallIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" style={{ display: "block" }}>
      <rect x="4" y="3" width="16" height="18" rx="2.4" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <path d="M8 3v18" stroke="currentColor" strokeWidth="1.3" opacity="0.55" />
      <path d="m13.1 6.9 1.25 2.7 2.95.35-2.2 1.95.6 2.9-2.6-1.5-2.6 1.5.6-2.9-2.2-1.95 2.95-.35z" fill="currentColor" opacity="0.9" />
    </svg>
  );
}

function apply(ctx: any) {
  ctx.slots.inject("sidebar.panellist", () =>
    ctx.slots.register(
      { name: "sidebar.panellist", id: PANEL, order: 8, label: () => LABEL[zh ? "zh" : "en"] },
      WallIcon,
    ),
  );
  ctx.slots.inject("main", () =>
    ctx.slots.register({ name: "main", key: PANEL }, ManHuaWall),
  );
}

export const inject = ["slots"];
export { apply, PANEL, ManHuaWall, WallIcon };
