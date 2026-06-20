import { describe, expect, it, vi } from "vitest";
import { invalidateProjectChanges } from "./projectChangeInvalidation";

interface QueryLike {
  queryKey: unknown[];
}

/**
 * Records explicit queryKey invalidations and exposes the predicate so a test
 * can ask "would this page's query have been invalidated?" — which is how the
 * broad, drift-proof sweep actually refreshes the UI.
 */
function makeQueryClient() {
  const explicitKeys: unknown[][] = [];
  const predicates: ((query: QueryLike) => boolean)[] = [];
  const queryClient = {
    invalidateQueries: vi.fn(
      (input: { queryKey?: unknown[]; predicate?: (query: QueryLike) => boolean }) => {
        if (input.queryKey) explicitKeys.push(input.queryKey);
        if (input.predicate) predicates.push(input.predicate);
      },
    ),
  };
  const wouldInvalidate = (queryKey: unknown[]) =>
    explicitKeys.some((key) => JSON.stringify(key) === JSON.stringify(queryKey)) ||
    predicates.some((predicate) => predicate({ queryKey }));
  return { queryClient, explicitKeys, wouldInvalidate };
}

describe("project change invalidation", () => {
  it("refreshes every project-scoped page query, including ones with no domain mapping", () => {
    const { queryClient, wouldInvalidate } = makeQueryClient();

    invalidateProjectChanges(queryClient, "p1", [
      { domain: "storyboards", projectId: "p1", scriptEpisodeId: "ep1" },
    ]);

    // Production page.
    expect(wouldInvalidate(["episode-storyboard-table", "p1", "ep1"])).toBe(true);
    expect(wouldInvalidate(["episode-assets", "p1", "ep1"])).toBe(true);
    expect(wouldInvalidate(["episode-tracks", "p1", "ep1"])).toBe(true);
    // Canvas page — these keys were never in the old domain map and so never
    // refreshed live. The broad sweep covers them now.
    expect(wouldInvalidate(["canvas-storyboards", "p1", "ep1"])).toBe(true);
    expect(wouldInvalidate(["canvas-assets", "p1", "ep1"])).toBe(true);
    expect(wouldInvalidate(["canvas-tracks", "p1", "ep1"])).toBe(true);
    // Overview / episodes / novel pages.
    expect(wouldInvalidate(["overview", "p1"])).toBe(true);
    expect(wouldInvalidate(["episodes", "p1"])).toBe(true);
    expect(wouldInvalidate(["chapters", "p1"])).toBe(true);
  });

  it("refreshes the visible page even when no specific changes are provided", () => {
    const { queryClient, wouldInvalidate } = makeQueryClient();

    invalidateProjectChanges(queryClient, "p1", undefined);

    expect(wouldInvalidate(["episode-storyboard-table", "p1", "ep1"])).toBe(true);
    expect(wouldInvalidate(["overview", "p1"])).toBe(true);
  });

  it("always invalidates the global usage query", () => {
    const { queryClient, wouldInvalidate } = makeQueryClient();

    invalidateProjectChanges(queryClient, "p1", []);

    expect(wouldInvalidate(["usage"])).toBe(true);
  });

  it("does not sweep another project's queries", () => {
    const { queryClient, wouldInvalidate } = makeQueryClient();

    invalidateProjectChanges(queryClient, "p1", []);

    expect(wouldInvalidate(["overview", "p2"])).toBe(false);
    expect(wouldInvalidate(["episode-assets", "p2", "ep1"])).toBe(false);
  });

  it("leaves the agent chat's own queries to the chat lifecycle", () => {
    const { queryClient, wouldInvalidate } = makeQueryClient();

    // A plain content change must not disturb an in-flight stream's queries.
    invalidateProjectChanges(queryClient, "p1", [{ domain: "storyboards", projectId: "p1" }]);

    expect(wouldInvalidate(["agent-history", "p1", "active"])).toBe(false);
    expect(wouldInvalidate(["agent-conversations", "p1"])).toBe(false);
  });

  it("refreshes the conversation list when agent_history changes", () => {
    const { queryClient, wouldInvalidate } = makeQueryClient();

    invalidateProjectChanges(queryClient, "p1", [{ domain: "agent_history", projectId: "p1" }]);

    expect(wouldInvalidate(["agent-history", "p1"])).toBe(true);
    expect(wouldInvalidate(["agent-conversations", "p1"])).toBe(true);
  });
});
