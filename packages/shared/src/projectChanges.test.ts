import { describe, expect, it } from "vitest";
import { collectProjectChanges, projectChange, projectChangeResult } from "./projectChanges.js";

describe("project change contract", () => {
  it("collects nested changes from tool and capture results", () => {
    const changes = collectProjectChanges({
      ok: true,
      routed: {
        plan: projectChangeResult([
          projectChange("episode_workspace", {
            projectId: "p1",
            scriptEpisodeId: "ep1",
            workspaceKind: "shooting_plan",
          }),
        ]),
      },
      direct: {
        changes: [
          projectChange("storyboards", {
            projectId: "p1",
            scriptEpisodeId: "ep1",
          }),
        ],
      },
    });

    expect(changes).toEqual([
      {
        domain: "episode_workspace",
        projectId: "p1",
        scriptEpisodeId: "ep1",
        workspaceKind: "shooting_plan",
      },
      {
        domain: "storyboards",
        projectId: "p1",
        scriptEpisodeId: "ep1",
      },
    ]);
  });

  it("deduplicates repeated changes by domain and target", () => {
    const change = projectChange("assets", {
      projectId: "p1",
      scriptEpisodeId: "ep1",
    });

    expect(collectProjectChanges({ changes: [change, change] })).toEqual([change]);
  });

  it("accepts novel, planning, and revision review domains used by state operations", () => {
    expect(
      collectProjectChanges({
        changes: [
          projectChange("novels", { projectId: "p1" }),
          projectChange("story_bible", { projectId: "p1" }),
          projectChange("chapters", { projectId: "p1", objectId: "chp_1" }),
          projectChange("chapter_events", { projectId: "p1" }),
          projectChange("character_bios", { projectId: "p1" }),
          projectChange("worldbuilding", { projectId: "p1" }),
          projectChange("episode_outlines", { projectId: "p1" }),
          projectChange("creative_memory", { projectId: "p1" }),
          projectChange("episode_revision", { projectId: "p1", scriptEpisodeId: "ep1" }),
          projectChange("review_annotations", { projectId: "p1", objectId: "ann_1" }),
        ],
      }),
    ).toHaveLength(10);
  });
});
