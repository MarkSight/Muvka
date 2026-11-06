import { describe, expect, it, vi } from "vitest";
import {
  FAVICON_BADGE_MAX_DIGIT,
  formatDocumentBadgeTitle,
  formatFaviconBadgeCount,
  resolveBadgeFontFamily,
} from "./documentBadge";

describe("document badges", () => {
  it("caps favicon numbers at nine plus", () => {
    expect(formatFaviconBadgeCount(0)).toBe("0");
    expect(formatFaviconBadgeCount(1)).toBe("1");
    expect(formatFaviconBadgeCount(FAVICON_BADGE_MAX_DIGIT)).toBe("9");
    expect(formatFaviconBadgeCount(FAVICON_BADGE_MAX_DIGIT + 1)).toBe("9+");
  });

  it("normalizes negative unread counts before rendering a badge", () => {
    expect(formatFaviconBadgeCount(-1)).toBe("0");
  });

  it("keeps the original title when there are no unread tasks", () => {
    expect(formatDocumentBadgeTitle("Muvka", 0, { queueTitleBadge: "({count}) Muvka" })).toBe(
      "Muvka",
    );
  });

  it("prefixes the original title once for unread tasks", () => {
    expect(formatDocumentBadgeTitle("Muvka", 3, { queueTitleBadge: "({count}) Muvka" })).toBe(
      "(3) Muvka",
    );
  });

  it("preserves localized badge templates", () => {
    expect(formatDocumentBadgeTitle("アプリ", 2, { queueTitleBadge: "({count}) アプリ" })).toBe(
      "(2) アプリ",
    );
  });

  it("reads the badge font family from --font-ui and trims it", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("document", { documentElement: {} });
    vi.stubGlobal("getComputedStyle", () => ({
      getPropertyValue: (name: string) =>
        name === "--font-ui" ? '  "MAL Inter", sans-serif ' : "",
    }));
    expect(resolveBadgeFontFamily()).toBe('"MAL Inter", sans-serif');
    vi.unstubAllGlobals();
  });

  it("falls back to sans-serif when --font-ui is empty or unreadable", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("document", { documentElement: {} });
    vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "" }));
    expect(resolveBadgeFontFamily()).toBe("sans-serif");
    vi.stubGlobal("getComputedStyle", () => {
      throw new Error("blocked");
    });
    expect(resolveBadgeFontFamily()).toBe("sans-serif");
    vi.unstubAllGlobals();
    expect(resolveBadgeFontFamily()).toBe("sans-serif");
  });
});
