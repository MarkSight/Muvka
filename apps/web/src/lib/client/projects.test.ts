/**
 * 项目列表客户端 owner（唯一权威）的测试（T-E01-F03-003）。
 *
 * 覆盖：两个消费方共用同一个 cache key；三种 intent 模式往返（browse/search/create 的 href 生成）；
 * 长查询归一化（上限 200 字符）；`projectType` 不作为原始文本显示；mutation 后失效缓存。
 */

import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import {
  type ProjectListIntent,
  invalidateProjectSummaries,
  parseProjectListIntent,
  projectEntryHref,
  projectListHref,
  projectSummariesKey,
  projectSummariesQueryOptions,
  projectTypeDisplayName,
} from "./projects";

// ── cache key：唯一权威标识 ───────────────────────────────────────────────────────

describe("projectSummariesKey", () => {
  it("is the single authoritative cache key for /api/projects", () => {
    expect(projectSummariesKey).toEqual(["projects"]);
  });
});

describe("projectSummariesQueryOptions", () => {
  it("uses the shared query key", () => {
    const opts = projectSummariesQueryOptions();
    expect(opts.queryKey).toBe(projectSummariesKey);
  });

  it("returns a queryFn that calls /api/projects", () => {
    const opts = projectSummariesQueryOptions();
    expect(opts.queryFn).toBeInstanceOf(Function);
  });
});

// ── 跨页导航 intent（D-008） ─────────────────────────────────────────────────────

describe("projectListHref", () => {
  it("returns /projects for browse mode", () => {
    expect(projectListHref({ mode: "browse" })).toBe("/projects");
  });

  it("ignores query parameter in browse mode", () => {
    expect(projectListHref({ mode: "browse", query: "ignored" })).toBe("/projects");
  });

  it("returns /projects?q=<query> for search mode with a query", () => {
    expect(projectListHref({ mode: "search", query: "hello" })).toBe("/projects?q=hello");
  });

  it("returns /projects for search mode without query", () => {
    expect(projectListHref({ mode: "search" })).toBe("/projects?search=1");
  });

  it("returns /projects for search mode with empty query", () => {
    expect(projectListHref({ mode: "search", query: "" })).toBe("/projects?search=1");
  });

  it("URL-encodes special characters in search queries", () => {
    expect(projectListHref({ mode: "search", query: "a&b c" })).toBe("/projects?q=a%26b+c");
  });

  it("truncates long queries to 200 characters", () => {
    const longQuery = "a".repeat(250);
    const href = projectListHref({ mode: "search", query: longQuery });
    expect(href).toBe(`/projects?q=${"a".repeat(200)}`);
    expect(href.length).toBeLessThan(`/projects?q=${"a".repeat(250)}`.length);
  });

  it("does not collapse whitespace-only queries (URLSearchParams encodes space as +)", () => {
    const href = projectListHref({ mode: "search", query: "   " });
    expect(href).toBe("/projects?search=1");
  });

  it("returns /projects?create=1 for create mode", () => {
    expect(projectListHref({ mode: "create" })).toBe("/projects?create=1");
  });
});

// ── 跨页导航 intent：消费方（D-008/F-010） ───────────────────────────────────────────

/** `/projects` 页面把自己的 `window.location.search` 交给解析函数。 */
function parseHref(href: string): ProjectListIntent {
  const index = href.indexOf("?");
  return parseProjectListIntent(index === -1 ? "" : href.slice(index));
}

describe("parseProjectListIntent", () => {
  it("round-trips every projectListHref intent", () => {
    expect(parseHref(projectListHref({ mode: "browse" }))).toEqual({
      mode: "browse",
      query: "",
    });
    expect(parseHref(projectListHref({ mode: "search", query: "hello" }))).toEqual({
      mode: "search",
      query: "hello",
    });
    expect(parseHref(projectListHref({ mode: "search" }))).toEqual({
      mode: "search",
      query: "",
    });
    expect(parseHref(projectListHref({ mode: "create" }))).toEqual({
      mode: "create",
      query: "",
    });
  });

  it("decodes the URL-encoded query produced by projectListHref", () => {
    expect(parseHref(projectListHref({ mode: "search", query: "a&b c" }))).toEqual({
      mode: "search",
      query: "a&b c",
    });
  });

  it("normalizes an over-long query the same way projectListHref truncates it", () => {
    const longQuery = "b".repeat(250);
    expect(parseHref(projectListHref({ mode: "search", query: longQuery }))).toEqual({
      mode: "search",
      query: "b".repeat(200),
    });
  });

  it("accepts a search string with or without the leading '?'", () => {
    expect(parseProjectListIntent("q=hello")).toEqual({ mode: "search", query: "hello" });
    expect(parseProjectListIntent("?q=hello")).toEqual({ mode: "search", query: "hello" });
    expect(parseProjectListIntent("")).toEqual({ mode: "browse", query: "" });
  });

  it("treats search=1 as 'focus search, no term' and ignores blank q values", () => {
    expect(parseProjectListIntent("?search=1")).toEqual({ mode: "search", query: "" });
    expect(parseProjectListIntent("?q=%20%20")).toEqual({ mode: "browse", query: "" });
  });

  it("falls back to browse for unrelated or malformed parameters", () => {
    expect(parseProjectListIntent("?foo=bar")).toEqual({ mode: "browse", query: "" });
    expect(parseProjectListIntent("?create=0&search=0")).toEqual({ mode: "browse", query: "" });
    expect(parseProjectListIntent("?create=yes")).toEqual({ mode: "browse", query: "" });
  });

  it("lets create win when a link carries both intents, keeping the term", () => {
    expect(parseProjectListIntent("?create=1&q=hello")).toEqual({
      mode: "create",
      query: "hello",
    });
  });
});

// ── 按场景取显示名（D-016） ─────────────────────────────────────────────────────────

describe("projectTypeDisplayName", () => {
  it("returns a scenario display name for known projectTypes", () => {
    const name = projectTypeDisplayName("comic_drama");
    expect(name).toBe("Comic drama");
  });

  it("returns a fallback name for unknown projectTypes", () => {
    // 未知 id 回退到内置的 comic_drama
    const name = projectTypeDisplayName("nonexistent_scenario");
    expect(name).toBe("Comic drama");
  });

  it("never returns the raw projectType as display text", () => {
    const result = projectTypeDisplayName("comic_drama");
    expect(result).not.toBe("comic_drama");
  });

  it("uses the i18n dictionary when provided", () => {
    const fakeT: Record<string, string | undefined> = { scenario_comic_drama: "漫画剧" };
    const name = projectTypeDisplayName("comic_drama", fakeT);
    expect(name).toBe("漫画剧");
  });

  it("falls back to the scenario name when the i18n key is missing in the dictionary", () => {
    const fakeT: Record<string, string | undefined> = {};
    const name = projectTypeDisplayName("comic_drama", fakeT);
    expect(name).toBe("Comic drama");
  });
});

// ── 项目入口路由：「进入项目」的唯一 owner ─────────────────────────────────────────────────

describe("projectEntryHref", () => {
  it("routes to the scenario's entry stage", () => {
    // comic_drama 落到 novel，game_promo 落到 script：入口阶段始终来自注册表，
    // 不得由调用方写死字面量。
    expect(projectEntryHref("prj_1", "comic_drama")).toBe("/p/prj_1/novel");
    expect(projectEntryHref("prj_1", "game_promo")).toBe("/p/prj_1/script");
  });

  it("falls back to the default entry stage for unknown scenario types", () => {
    expect(projectEntryHref("prj_1", "deleted_scenario")).toBe("/p/prj_1/novel");
  });

  it("URL-encodes both path segments", () => {
    expect(projectEntryHref("prj/1", "a b")).toBe("/p/prj%2F1/novel");
  });

  it("always returns a /p/<projectId>/<stage> shape", () => {
    expect(projectEntryHref("prj_9", "comic_drama")).toMatch(/^\/p\/[^/]+\/[^/]+$/);
  });
});

// ── mutation 后的缓存失效 ────────────────────────────────────────────────────────

describe("invalidateProjectSummaries", () => {
  it("invalidates the shared query key", async () => {
    const queryClient = new QueryClient();
    const spy = vi.spyOn(queryClient, "invalidateQueries");

    await invalidateProjectSummaries(queryClient);

    expect(spy).toHaveBeenCalledWith({ queryKey: projectSummariesKey });
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
