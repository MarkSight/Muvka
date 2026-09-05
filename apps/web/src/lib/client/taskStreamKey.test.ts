import { describe, expect, it } from "vitest";
import { taskStreamKey } from "./taskStreamKey";

describe("taskStreamKey", () => {
  it("maps text-generation task types to their worker's stream key", () => {
    expect(
      taskStreamKey({
        type: "story_bible_generation",
        projectId: "p1",
        relatedObject: { kind: "novel", id: "nov_1" },
      }),
    ).toBe("bible:nov_1");
    expect(
      taskStreamKey({
        type: "chapter_outline_generation",
        projectId: "p1",
        relatedObject: { kind: "novel", id: "nov_1" },
      }),
    ).toBe("outline:nov_1");
    expect(
      taskStreamKey({
        type: "chapter_writing",
        projectId: "p1",
        relatedObject: { kind: "chapter", id: "chp_1" },
      }),
    ).toBe("chapter:chp_1");
    expect(
      taskStreamKey({
        type: "chapter_event_extraction",
        projectId: "p1",
        relatedObject: { kind: "chapter", id: "chp_1" },
      }),
    ).toBe("events:chp_1");
    expect(taskStreamKey({ type: "asset_extraction", projectId: "p1", relatedObject: null })).toBe(
      "assets:p1",
    );
  });

  it("splits creative_document_generation by relatedObject.kind", () => {
    expect(
      taskStreamKey({
        type: "creative_document_generation",
        projectId: "p1",
        relatedObject: { kind: "script_workspace", id: "p1:skeleton" },
      }),
    ).toBe("skeleton:p1");
    expect(
      taskStreamKey({
        type: "creative_document_generation",
        projectId: "p1",
        relatedObject: { kind: "script_workspace", id: "p1:strategy" },
      }),
    ).toBe("strategy:p1");
    expect(
      taskStreamKey({
        type: "creative_document_generation",
        projectId: "p1",
        relatedObject: { kind: "script_episode", id: "sep_1" },
      }),
    ).toBe("episode_script:sep_1");
    expect(
      taskStreamKey({
        type: "creative_document_generation",
        projectId: "p1",
        relatedObject: { kind: "episode_workspace", id: "sep_1:shooting_plan" },
      }),
    ).toBe("shooting_plan:sep_1");
    expect(
      taskStreamKey({
        type: "creative_document_generation",
        projectId: "p1",
        relatedObject: { kind: "storyboard_table", id: "sep_1" },
      }),
    ).toBe("storyboard:sep_1");
    expect(
      taskStreamKey({
        type: "creative_document_generation",
        projectId: "p1",
        relatedObject: { kind: "clip_plan", id: "p1:clip_plan" },
      }),
    ).toBeNull();
  });

  it("returns null for task types that never stream text", () => {
    expect(
      taskStreamKey({
        type: "video_generation",
        projectId: "p1",
        relatedObject: { kind: "video_track", id: "trk_1" },
      }),
    ).toBeNull();
  });
});
