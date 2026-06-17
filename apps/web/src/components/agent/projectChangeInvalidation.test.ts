import { describe, expect, it, vi } from "vitest";
import { invalidateProjectChanges } from "./projectChangeInvalidation";

describe("project change invalidation", () => {
  it("invalidates production-page structured queries from sync changes", () => {
    const invalidated: unknown[] = [];
    const queryClient = {
      invalidateQueries: vi.fn((input: { queryKey: unknown[] }) => {
        invalidated.push(input.queryKey);
      }),
    };

    invalidateProjectChanges(queryClient, "p1", [
      {
        domain: "episode_workspace",
        projectId: "p1",
        scriptEpisodeId: "ep1",
        workspaceKind: "shooting_plan",
      },
      { domain: "storyboards", projectId: "p1", scriptEpisodeId: "ep1" },
      { domain: "assets", projectId: "p1", scriptEpisodeId: "ep1" },
      { domain: "video_tracks", projectId: "p1", scriptEpisodeId: "ep1" },
      { domain: "agent_history", projectId: "p1" },
    ]);

    expect(invalidated).toContainEqual(["episode-workspace", "p1", "ep1", "shooting_plan"]);
    expect(invalidated).toContainEqual(["episode-storyboard-table", "p1", "ep1"]);
    expect(invalidated).toContainEqual(["episode-storyboards", "p1", "ep1"]);
    expect(invalidated).toContainEqual(["episode-assets", "p1", "ep1"]);
    expect(invalidated).toContainEqual(["episode-tracks", "p1", "ep1"]);
    expect(invalidated).toContainEqual(["agent-history", "p1"]);
    expect(invalidated).toContainEqual(["overview", "p1"]);
  });
});
