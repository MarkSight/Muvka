"use client";

import { createContext, useCallback, useContext, useEffect, useState } from "react";
import {
  type ResolvedTheme,
  type ThemeMode,
  parseThemeMode,
  resolveThemeMode,
  themeIdFor,
} from "./themes";

/** @deprecated kept for existing call sites; equals the resolved palette. */
export type Theme = ResolvedTheme;

interface ThemeValue {
  /** The user's persisted choice: "system" | "dark" | "light". */
  mode: ThemeMode;
  /** The concrete palette currently applied ("dark" | "light"). */
  resolved: ResolvedTheme;
  /** The registered theme id for `resolved` (e.g. "mal-dark"). */
  themeId: string;
  setMode: (mode: ThemeMode) => void;
  /** @deprecated use `resolved`. */
  theme: Theme;
  /** @deprecated use `setMode`; accepts only "dark" | "light". */
  setTheme: (theme: Theme) => void;
  /** @deprecated use `setMode`; toggles between dark and light only. */
  toggleTheme: () => void;
}

const ThemeContext = createContext<ThemeValue>({
  mode: "dark",
  resolved: "dark",
  themeId: themeIdFor("dark"),
  setMode: () => {},
  theme: "dark",
  setTheme: () => {},
  toggleTheme: () => {},
});

function prefersDarkMedia(): MediaQueryList | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return null;
  return window.matchMedia("(prefers-color-scheme: dark)");
}

/** Reflect the active theme onto <html> so CSS variables resolve correctly. */
function applyTheme(resolved: ResolvedTheme) {
  const root = document.documentElement;
  root.classList.toggle("dark", resolved === "dark");
  root.classList.toggle("light", resolved === "light");
  root.setAttribute("data-theme", themeIdFor(resolved));
  root.style.colorScheme = resolved;
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [mode, setModeState] = useState<ThemeMode>("dark");
  const [resolved, setResolved] = useState<ResolvedTheme>("dark");

  useEffect(() => {
    const saved = window.localStorage.getItem("mal_theme");
    const initialMode = parseThemeMode(saved);
    const media = prefersDarkMedia();
    const initialResolved = resolveThemeMode(initialMode, media ? media.matches : true);
    setModeState(initialMode);
    setResolved(initialResolved);
    applyTheme(initialResolved);
  }, []);

  // "system" tracks the live OS preference and re-resolves on every change.
  useEffect(() => {
    if (mode !== "system") return;
    const media = prefersDarkMedia();
    if (!media) return;
    const handleChange = (event: MediaQueryListEvent) => {
      const next = resolveThemeMode("system", event.matches);
      setResolved(next);
      applyTheme(next);
    };
    media.addEventListener("change", handleChange);
    return () => media.removeEventListener("change", handleChange);
  }, [mode]);

  const setMode = useCallback((next: ThemeMode) => {
    setModeState(next);
    window.localStorage.setItem("mal_theme", next);
    const media = prefersDarkMedia();
    const nextResolved = resolveThemeMode(next, media ? media.matches : true);
    setResolved(nextResolved);
    applyTheme(nextResolved);
  }, []);

  const setTheme = useCallback(
    (next: Theme) => {
      setMode(next);
    },
    [setMode],
  );

  const toggleTheme = useCallback(() => {
    setMode(resolved === "dark" ? "light" : "dark");
  }, [resolved, setMode]);

  return (
    <ThemeContext.Provider
      value={{
        mode,
        resolved,
        themeId: themeIdFor(resolved),
        setMode,
        theme: resolved,
        setTheme,
        toggleTheme,
      }}
    >
      {children}
    </ThemeContext.Provider>
  );
}

export function useTheme(): ThemeValue {
  return useContext(ThemeContext);
}
