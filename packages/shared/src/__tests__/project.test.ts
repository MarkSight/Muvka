import { describe, expect, it } from "vitest";
import { ProjectCreateSchema } from "../project.js";

describe("ProjectCreateSchema", () => {
  it("normalizes a complete comic-drama project package from minimal creation input", () => {
    const parsed = ProjectCreateSchema.parse({ name: "Mirror City" });

    expect(parsed).toMatchObject({
      name: "Mirror City",
      intro: "",
      projectType: "comic_drama",
      genre: "comedy_humor",
      artStyle: "2d_90s_japanese_anime",
      directorStyleId: null,
      episodeCount: 60,
      episodeDurationSec: 90,
      videoRatio: "9:16",
      imageQuality: "720p",
      defaultTextModel: null,
      defaultImageModel: null,
      defaultVideoModel: null,
      defaultTtsModel: null,
    });
  });

  it("accepts explicit project-level production settings at creation time", () => {
    const parsed = ProjectCreateSchema.parse({
      name: "Mirror City",
      intro: "A revenge comic drama.",
      genre: "mystery_thriller",
      artStyle: "realpeople_urban_modern",
      directorStyleId: "dst_real",
      episodeCount: 24,
      episodeDurationSec: 75,
      videoRatio: "16:9",
      imageQuality: "1080p",
      defaultTextModel: "deepseek-chat",
      defaultImageModel: "seedream",
      defaultVideoModel: "seedance",
      defaultTtsModel: "voice-pro",
    });

    expect(parsed.genre).toBe("mystery_thriller");
    expect(parsed.artStyle).toBe("realpeople_urban_modern");
    expect(parsed.directorStyleId).toBe("dst_real");
    expect(parsed.episodeCount).toBe(24);
    expect(parsed.episodeDurationSec).toBe(75);
    expect(parsed.videoRatio).toBe("16:9");
    expect(parsed.imageQuality).toBe("1080p");
    expect(parsed.defaultTextModel).toBe("deepseek-chat");
    expect(parsed.defaultImageModel).toBe("seedream");
    expect(parsed.defaultVideoModel).toBe("seedance");
    expect(parsed.defaultTtsModel).toBe("voice-pro");
  });
});
