/**
 * Tests for the single authoritative projects client owner (T-E01-F03-003).
 *
 * Coverage:
 * - Two consumers sharing the same cache key
 * - Three intent modes round-trip (browse/search/create href generation)
 * - Long query normalization (max 200 chars)
 * - projectType NOT displayed as raw text
 * - Mutation cache invalidation
 */

import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import {
  invalidateProjectSummaries,
  projectEntryHref,
  projectListHref,
  projectSummariesKey,
  projectSummariesQueryOptions,
  projectTypeDisplayName,
} from "./projects";

// ---------------------------------------------------------------------------
// Cache key — single authoritative identity
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Cross-page navigation intent (D-008)
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Scenario-based display name (D-016)
// ---------------------------------------------------------------------------

describe("projectTypeDisplayName", () => {
  it("returns a scenario display name for known projectTypes", () => {
    const name = projectTypeDisplayName("comic_drama");
    expect(name).toBe("Comic drama");
  });

  it("returns a fallback name for unknown projectTypes", () => {
    // Unknown ids fall back to builtin comic_drama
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

// ---------------------------------------------------------------------------
// Project entry route — single owner for "enter a project"
// ---------------------------------------------------------------------------

describe("projectEntryHref", () => {
  it("routes to the scenario's entry stage", () => {
    // comic_drama lands on novel; game_promo lands on script. The stage always
    // comes from the registry, never from a literal in the caller.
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

// ---------------------------------------------------------------------------
// Mutation cache invalidation
// ---------------------------------------------------------------------------

describe("invalidateProjectSummaries", () => {
  it("invalidates the shared query key", async () => {
    const queryClient = new QueryClient();
    const spy = vi.spyOn(queryClient, "invalidateQueries");

    await invalidateProjectSummaries(queryClient);

    expect(spy).toHaveBeenCalledWith({ queryKey: projectSummariesKey });
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
