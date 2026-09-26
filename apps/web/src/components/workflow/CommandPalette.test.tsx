/**
 * 全局命令面板的接线 tripwire：短查询不请求、按键防抖、检索打到 `workflow/search`，
 * 以及 `Escape`、`ArrowUp`、`ArrowDown` 键盘分支、最近访问项与分组结果标签还在。
 *
 * 为什么用源码断言而不是运行时断言：守护的是面板内部的判定式与按键分支；运行时验证要用真实计时器
 * 驱动防抖、mock 检索接口才能间接看到，这里只确认接线没被删——常量的值仍由下面的运行时断言把关。
 *
 * 守护的契约与来源：docs/designs/2026-08-12-工作流引导与续接定位.md（最小查询长度 2；空查询只显示
 * 最近访问，不请求接口）。
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MIN_QUERY_LENGTH, SEARCH_DEBOUNCE_MS } from "./CommandPalette";

describe("command palette contract", () => {
  it("does not query for short input and debounces project search", () => {
    const source = readFileSync(new URL("./CommandPalette.tsx", import.meta.url), "utf8");
    expect(MIN_QUERY_LENGTH).toBe(2);
    expect(SEARCH_DEBOUNCE_MS).toBeGreaterThan(0);
    expect(source).toContain("normalized.length < MIN_QUERY_LENGTH");
    expect(source).toContain("window.setTimeout");
    expect(source).toContain("workflow/search");
  });

  it("supports keyboard navigation, escape, recent destinations, and grouped results", () => {
    const source = readFileSync(new URL("./CommandPalette.tsx", import.meta.url), "utf8");
    expect(source).toContain('event.key === "Escape"');
    expect(source).toContain('event.key === "ArrowDown"');
    expect(source).toContain('event.key === "ArrowUp"');
    expect(source).toContain("recentItems");
    expect(source).toContain("groupLabelKey");
  });
});
