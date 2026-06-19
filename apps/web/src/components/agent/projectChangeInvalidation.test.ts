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

  it("invalidates storyboard panel queries even when the episode scope is missing", () => {
    const invalidated: unknown[] = [];
    const queryClient = {
      invalidateQueries: vi.fn((input: { queryKey: unknown[] }) => {
        invalidated.push(input.queryKey);
      }),
    };

    invalidateProjectChanges(queryClient, "p1", [{ domain: "storyboards", projectId: "p1" }]);

    expect(invalidated).toContainEqual(["episode-storyboard-table", "p1"]);
    expect(invalidated).toContainEqual(["episode-storyboards", "p1"]);
  });

  it("invalidates novel-page queries from sync changes", () => {
    const invalidated: unknown[] = [];
    const queryClient = {
      invalidateQueries: vi.fn((input: { queryKey: unknown[] }) => {
        invalidated.push(input.queryKey);
      }),
    };

    invalidateProjectChanges(queryClient, "p1", [
      { domain: "novels", projectId: "p1" },
      { domain: "story_bible", projectId: "p1" },
      { domain: "novel_memory", projectId: "p1" },
      { domain: "chapters", projectId: "p1", objectId: "chp_1" },
      { domain: "chapter_events", projectId: "p1" },
    ]);

    expect(invalidated).toContainEqual(["novels", "p1"]);
    expect(invalidated).toContainEqual(["bible", "p1"]);
    expect(invalidated).toContainEqual(["novelMemory", "p1"]);
    expect(invalidated).toContainEqual(["chapters", "p1"]);
    expect(invalidated).toContainEqual(["chapter", "p1", "chp_1"]);
    expect(invalidated).toContainEqual(["events", "p1"]);
  });
});
