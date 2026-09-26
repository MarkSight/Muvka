import { describe, expect, it } from "vitest";
import { BUILTIN_THEMES, parseThemeMode, resolveThemeMode, themeIdFor } from "./themes";

// B1 主题解析 (docs/designs/2026-09-25-视觉规范.md 逻辑分支):
// mal_theme = "dark" -> mal-dark; "light" -> mal-light; "system" -> 按
// prefers-color-scheme (dark -> mal-dark, light -> mal-light); 缺失/非法 -> dark.
describe("resolveThemeMode (B1)", () => {
  it("resolves a stored dark mode to dark regardless of system preference", () => {
    expect(resolveThemeMode("dark", true)).toBe("dark");
    expect(resolveThemeMode("dark", false)).toBe("dark");
  });

  it("resolves a stored light mode to light regardless of system preference", () => {
    expect(resolveThemeMode("light", true)).toBe("light");
    expect(resolveThemeMode("light", false)).toBe("light");
  });

  it("resolves system mode to dark when the OS prefers dark", () => {
    expect(resolveThemeMode("system", true)).toBe("dark");
  });

  it("resolves system mode to light when the OS prefers light", () => {
    expect(resolveThemeMode("system", false)).toBe("light");
  });
});

describe("parseThemeMode (B1 missing/invalid branch)", () => {
  it("falls back to dark for a missing (null) stored value", () => {
    expect(parseThemeMode(null)).toBe("dark");
  });

  it("falls back to dark for a missing (undefined) stored value", () => {
    expect(parseThemeMode(undefined)).toBe("dark");
  });

  it("falls back to dark for an invalid string value", () => {
    expect(parseThemeMode("solarized")).toBe("dark");
    expect(parseThemeMode("")).toBe("dark");
  });

  it("accepts the three known mode strings unchanged", () => {
    expect(parseThemeMode("system")).toBe("system");
    expect(parseThemeMode("dark")).toBe("dark");
    expect(parseThemeMode("light")).toBe("light");
  });

  it("combines with resolveThemeMode to satisfy the full B1 table", () => {
    expect(resolveThemeMode(parseThemeMode(null), true)).toBe("dark");
    expect(resolveThemeMode(parseThemeMode("garbage"), false)).toBe("dark");
    expect(resolveThemeMode(parseThemeMode("system"), true)).toBe("dark");
    expect(resolveThemeMode(parseThemeMode("system"), false)).toBe("light");
    expect(resolveThemeMode(parseThemeMode("light"), true)).toBe("light");
  });
});

describe("theme registry", () => {
  it("registers exactly the two built-in themes with the documented shape", () => {
    expect(BUILTIN_THEMES).toEqual([
      { id: "mal-dark", type: "dark", labelKey: "themeDark" },
      { id: "mal-light", type: "light", labelKey: "themeLight" },
    ]);
  });

  it("looks up the registered theme id for each resolved palette", () => {
    expect(themeIdFor("dark")).toBe("mal-dark");
    expect(themeIdFor("light")).toBe("mal-light");
  });

  it("every built-in theme id is reachable via themeIdFor for its own type", () => {
    for (const theme of BUILTIN_THEMES) {
      expect(themeIdFor(theme.type)).toBe(theme.id);
    }
  });
});
