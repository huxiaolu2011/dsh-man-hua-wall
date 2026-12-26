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
  "--bg": "#eef0f4",
  "--surface": "#ffffff",
  "--text": "#171922",
  "--dim": "#5d6373",
  "--line": "#d8dce6",
  "--ink": "#171922",
  "--shadow": "#171922",
  "--border": "#d8dce6",
  "--control-border": "#8a90a3",
  "--overlay": "rgba(23, 25, 34, 0.45)",
  "--accent": "#171922",
  "--on-accent": "#ffffff",
  "--dc": "#1f6fd6",
  "--marvel": "#d7263d",
  "--dc-badge": "#1f6fd6",
  "--marvel-badge": "#d7263d",
  "--dc-soft": "#e2edfb",
  "--dc-soft-text": "#185aa9",
  "--marvel-soft": "#fbe7ea",
  "--marvel-soft-text": "#b81f33",
  "--pref-character": "#0f766e",
  "--pref-artist": "#7c3aed",
  "--pref-character-badge": "#0f766e",
  "--pref-artist-badge": "#7c3aed",
  "--pref-series": "#be185d",
  "--pref-series-badge": "#be185d",
  "--preorder": "#b45309",
  "--preorder-badge": "#b45309",
  "--preorder-soft": "#fef3c7",
  "--preorder-soft-text": "#92400e",
  "--appreciation": "#166534",
  "--appreciation-badge": "#166534",
  "--appreciation-soft": "#dcfce7",
  "--appreciation-soft-text": "#166534",
  "--foc-critical-badge": "#b91c1c",
  "--foc-critical-soft": "#fee2e2",
  "--foc-critical-soft-text": "#991b1b",
  "--foc-warn-badge": "#c2410c",
  "--foc-warn-soft": "#ffedd5",
  "--foc-warn-soft-text": "#9a3412",
  "--dot": "rgba(23, 25, 34, 0.13)",
  "--chip": "#ffffff",
};

const DARK: Record<string, string> = {
  "--bg": "#12131a",
  "--surface": "#1c1e28",
  "--text": "#f2f0e9",
  "--dim": "#9aa0b4",
  "--line": "#2c2f3d",
  "--ink": "#4a4f66",
  "--shadow": "rgba(0, 0, 0, 0.55)",
  "--border": "#2c2f3d",
  "--control-border": "#6f7890",
  "--overlay": "rgba(0, 0, 0, 0.62)",
  "--accent": "#f2f0e9",
  "--on-accent": "#12131a",
  "--dc": "#4d9bff",
  "--marvel": "#ff4d5e",
  "--dc-badge": "#1f6fd6",
  "--marvel-badge": "#d7263d",
  "--dc-soft": "#1a2a42",
  "--dc-soft-text": "#4d9bff",
  "--marvel-soft": "#3a1d24",
  "--marvel-soft-text": "#ff4d5e",
  "--pref-character": "#2dd4bf",
  "--pref-artist": "#a78bfa",
  "--pref-character-badge": "#0f766e",
  "--pref-artist-badge": "#7c3aed",
  "--pref-series": "#f472b6",
  "--pref-series-badge": "#be185d",
  "--preorder": "#fbbf24",
  "--preorder-badge": "#b45309",
  "--preorder-soft": "#3a2c10",
  "--preorder-soft-text": "#fcd34d",
  "--appreciation": "#4ade80",
  "--appreciation-badge": "#166534",
  "--appreciation-soft": "#14301d",
  "--appreciation-soft-text": "#86efac",
  "--foc-critical-badge": "#b91c1c",
  "--foc-critical-soft": "#3b1518",
  "--foc-critical-soft-text": "#fca5a5",
  "--foc-warn-badge": "#c2410c",
  "--foc-warn-soft": "#3a2110",
  "--foc-warn-soft-text": "#fdba74",
  "--dot": "rgba(242, 240, 233, 0.11)",
  "--chip": "#232633",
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
