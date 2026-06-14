import { describe, expect, it } from "vitest";
import {
  calculateVideoDimensions,
  normalizeResolution,
  pickEditableProjectPatch,
} from "../projectOptions.js";

describe("project production options", () => {
  it("derives concrete dimensions from ratio and resolution", () => {
    expect(calculateVideoDimensions("9:16", "1080p")).toEqual({ width: 1080, height: 1920 });
    expect(calculateVideoDimensions("16:9", "720p")).toEqual({ width: 1280, height: 720 });
    expect(calculateVideoDimensions("1:1", "480p")).toEqual({ width: 480, height: 480 });
    expect(calculateVideoDimensions("4:3", "1080p")).toEqual({ width: 1440, height: 1080 });
  });

  it("normalizes legacy quality values to a resolution tier", () => {
    expect(normalizeResolution("high")).toBe("1080p");
    expect(normalizeResolution("standard")).toBe("720p");
    expect(normalizeResolution("480p")).toBe("480p");
  });

  it("keeps only editable project fields after creation", () => {
    expect(
      pickEditableProjectPatch({
        name: "Renamed",
        intro: "Updated intro",
        genre: "xianxia_fantasy",
        artStyle: "2d_chinese_guofeng",
        episodeCount: 12,
        defaultTextModel: "deepseek-chat",
      }),
    ).toEqual({
      name: "Renamed",
      intro: "Updated intro",
      defaultTextModel: "deepseek-chat",
    });
  });
});
