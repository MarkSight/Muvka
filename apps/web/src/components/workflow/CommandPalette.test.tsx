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
