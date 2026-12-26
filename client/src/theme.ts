import { useCallback, useEffect, useState } from "react";

/**
 * 漫画墙自己的白天 / 黑夜切换（只影响 .mhw-scope，不切换 DSH 整体主题）。
 *
 * 自动：跟随 DSH 的 body[data-ds-dark-theme]；手动：在 .mhw-scope 上以内联
 * CSS 变量覆盖 theme.css 的两套 token。theme.css 保留为默认/首屏样式，这里
 * 的 token 必须与 theme.css 的 light / dark 两套值保持一致。
 */
export type MhwThemeMode = "auto" | "light" | "dark";
export type MhwResolvedTheme = "light" | "dark";

const STORAGE_KEY = "manhua-wall-theme-v1";

const LIGHT: Record<string, string> = {
  "--bg": "#f3e7cf",
  "--surface": "#fff8e8",
  "--text": "#19140c",
  "--dim": "#635543",
  "--line": "#c2ad86",
  "--ink": "#19140c",
  "--shadow": "#19140c",
  "--border": "#c2ad86",
  "--control-border": "#847252",
  "--overlay": "rgba(25, 20, 12, 0.56)",
  "--accent": "#c62020",
  "--on-accent": "#fffaf0",
  "--radius": "4px",
  "--dc": "#1f6fd6",
  "--marvel": "#d7263d",
  "--dc-badge": "#1f6fd6",
  "--marvel-badge": "#d7263d",
  "--dc-soft": "#dce8fa",
  "--dc-soft-text": "#1a4f88",
  "--marvel-soft": "#f6d9d7",
  "--marvel-soft-text": "#9d1f23",
  "--pref-character": "#0f766e",
  "--pref-artist": "#7c3aed",
  "--pref-character-badge": "#0f766e",
  "--pref-artist-badge": "#7c3aed",
  "--pref-series": "#be185d",
  "--pref-series-badge": "#be185d",
  "--preorder": "#b45309",
  "--preorder-badge": "#b45309",
  "--preorder-soft": "#f6e4a6",
  "--preorder-soft-text": "#6f3a05",
  "--appreciation": "#166534",
  "--appreciation-badge": "#166534",
  "--appreciation-soft": "#dceaca",
  "--appreciation-soft-text": "#21572f",
  "--foc-critical-badge": "#b91c1c",
  "--foc-critical-soft": "#f4d6d1",
  "--foc-critical-soft-text": "#8f1f1a",
  "--foc-warn-badge": "#c2410c",
  "--foc-warn-soft": "#f8e0bf",
  "--foc-warn-soft-text": "#87420d",
  "--dot": "rgba(25, 20, 12, 0.16)",
  "--chip": "#fff2d2",
};

const DARK: Record<string, string> = {
  "--bg": "#171512",
  "--surface": "#211f1a",
  "--text": "#f4ecd8",
  "--dim": "#b7aa90",
  "--line": "#4b4438",
  "--ink": "#d8ccb1",
  "--shadow": "#000000",
  "--border": "#4b4438",
  "--control-border": "#9c8f79",
  "--overlay": "rgba(0, 0, 0, 0.70)",
  "--accent": "#ffd447",
  "--on-accent": "#1a160d",
  "--radius": "4px",
  "--dc": "#63a9ff",
  "--marvel": "#ff6170",
  "--dc-badge": "#1f6fd6",
  "--marvel-badge": "#d7263d",
  "--dc-soft": "#1b2c40",
  "--dc-soft-text": "#73b6ff",
  "--marvel-soft": "#3c1a1a",
  "--marvel-soft-text": "#ff6b77",
  "--pref-character": "#2dd4bf",
  "--pref-artist": "#a78bfa",
  "--pref-character-badge": "#0f766e",
  "--pref-artist-badge": "#7c3aed",
  "--pref-series": "#f472b6",
  "--pref-series-badge": "#be185d",
  "--preorder": "#ffd44a",
  "--preorder-badge": "#b45309",
  "--preorder-soft": "#3a2c10",
  "--preorder-soft-text": "#ffd44a",
  "--appreciation": "#8ce38e",
  "--appreciation-badge": "#166534",
  "--appreciation-soft": "#16321e",
  "--appreciation-soft-text": "#9ee7a1",
  "--foc-critical-badge": "#b91c1c",
  "--foc-critical-soft": "#3b1518",
  "--foc-critical-soft-text": "#fca5a5",
  "--foc-warn-badge": "#c2410c",
  "--foc-warn-soft": "#3a2110",
  "--foc-warn-soft-text": "#fdba74",
  "--dot": "rgba(244, 236, 216, 0.12)",
  "--chip": "#2a261f",
};

export const THEME_LABELS: Record<MhwThemeMode, string> = {
  auto: "自动",
  light: "白天",
  dark: "黑夜",
};

export const THEME_NEXT: Record<MhwThemeMode, MhwThemeMode> = {
  auto: "light",
  light: "dark",
  dark: "auto",
};

function initialMode(): MhwThemeMode {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === "auto" || raw === "light" || raw === "dark") return raw;
  } catch {
    /* private mode / storage disabled */
  }
  return "auto";
}

function hostIsDark(): boolean {
  return (
    typeof document !== "undefined" &&
    document.body.hasAttribute("data-ds-dark-theme")
  );
}

export function useMhwTheme() {
  const [mode, setMode] = useState<MhwThemeMode>(initialMode);
  const [hostDark, setHostDark] = useState<boolean>(hostIsDark);
  const resolved: MhwResolvedTheme =
    mode === "auto" ? (hostDark ? "dark" : "light") : mode;

  useEffect(() => {
    if (mode !== "auto") return;
    const sync = () => setHostDark(hostIsDark());
    sync();
    const mo =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(sync)
        : null;
    mo?.observe(document.body, {
      attributes: true,
      attributeFilter: ["data-ds-dark-theme", "class", "style"],
    });
    return () => mo?.disconnect();
  }, [mode]);

  useEffect(() => {
    const root = document.querySelector<HTMLElement>("[data-mhw-root]");
    if (!root) return;
    const tokens = resolved === "dark" ? DARK : LIGHT;
    for (const [key, value] of Object.entries(tokens)) {
      root.style.setProperty(key, value);
    }
    root.style.colorScheme = resolved;
    root.dataset.mhwTheme = resolved;
    root.dataset.mhwThemeMode = mode;
    root.dataset.mhwResolvedTheme = resolved;
  }, [mode, resolved]);

  useEffect(() => {
    try {
      window.localStorage.setItem(STORAGE_KEY, mode);
    } catch {
      /* ignore */
    }
  }, [mode]);

  const cycle = useCallback(() => {
    setMode((prev) => THEME_NEXT[prev]);
  }, []);

  const setThemeMode = useCallback((next: MhwThemeMode) => {
    setMode(next);
  }, []);

  return { mode, resolved, cycle, setMode: setThemeMode };
}
