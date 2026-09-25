/**
 * Theme registry and pure resolution logic (D-002, D-019).
 *
 * `ThemeMode` is what the user picks and what is persisted under `mal_theme`.
 * `ResolvedTheme` is the concrete palette that ends up applied to `<html>`.
 * `system` resolves against the OS `prefers-color-scheme` media query and is
 * re-resolved whenever that preference changes; `dark`/`light` are fixed.
 *
 * See docs/designs/2026-09-25-视觉规范.md §11.2/§11.3/§11.4 and 逻辑分支 B1.
 */

export type ThemeMode = "system" | "dark" | "light";
export type ResolvedTheme = "dark" | "light";

export interface ThemeDefinition {
  /** Stable id written to `<html data-theme>`. */
  id: string;
  /** Which palette family this theme belongs to. */
  type: ResolvedTheme;
  /** i18n dictionary key for the theme's display name. */
  labelKey: string;
}

/**
 * Built-in theme registry (§11.2/§11.4). New themes register here with a
 * unique `id`; the guard tests in designSystemDiscipline/themeTokens verify
 * tokens.css only overrides Tier-1 slots for each registered id.
 */
export const BUILTIN_THEMES: readonly ThemeDefinition[] = [
  { id: "mal-dark", type: "dark", labelKey: "themeDark" },
  { id: "mal-light", type: "light", labelKey: "themeLight" },
];

/**
 * B1 (missing/invalid branch): anything other than the three known mode
 * strings falls back to "dark" — this covers `null`, `undefined`, legacy
 * garbage values, and any non-string localStorage content.
 */
export function parseThemeMode(raw: unknown): ThemeMode {
  if (raw === "system" || raw === "dark" || raw === "light") return raw;
  return "dark";
}

/**
 * B1: resolves a mode to a concrete palette. `dark`/`light` are fixed;
 * `system` follows `prefersDark` (the live `prefers-color-scheme: dark`
 * match), so the caller re-invokes this on every media-query change.
 */
export function resolveThemeMode(mode: ThemeMode, prefersDark: boolean): ResolvedTheme {
  if (mode === "system") return prefersDark ? "dark" : "light";
  return mode;
}

/** Looks up the registered built-in theme id for a resolved palette. */
export function themeIdFor(resolved: ResolvedTheme): string {
  const found = BUILTIN_THEMES.find((theme) => theme.type === resolved);
  return found ? found.id : "mal-dark";
}
