import { describe, expect, it } from "vitest";
import { ProjectCreateSchema } from "../project.js";

describe("ProjectCreateSchema", () => {
  it("normalizes a complete comic-drama project package from minimal creation input", () => {
    const parsed = ProjectCreateSchema.parse({ name: "Mirror City" });

    expect(parsed).toMatchObject({
      name: "Mirror City",
      intro: "",
      projectType: "comic_drama",
      genre: "",
      artStyle: "",
      directorStyleId: null,
      episodeCount: 60,
      episodeDurationSec: 90,
      videoRatio: "9:16",
      imageQuality: "standard",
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
      genre: "mystery",
      artStyle: "photoreal urban noir",
      directorStyleId: "dst_real",
      episodeCount: 24,
      episodeDurationSec: 75,
      videoRatio: "16:9",
      imageQuality: "high",
      defaultTextModel: "deepseek-chat",
      defaultImageModel: "seedream",
      defaultVideoModel: "seedance",
      defaultTtsModel: "voice-pro",
    });

    expect(parsed.genre).toBe("mystery");
    expect(parsed.artStyle).toBe("photoreal urban noir");
    expect(parsed.directorStyleId).toBe("dst_real");
    expect(parsed.episodeCount).toBe(24);
    expect(parsed.episodeDurationSec).toBe(75);
    expect(parsed.videoRatio).toBe("16:9");
    expect(parsed.imageQuality).toBe("high");
    expect(parsed.defaultTextModel).toBe("deepseek-chat");
    expect(parsed.defaultImageModel).toBe("seedream");
    expect(parsed.defaultVideoModel).toBe("seedance");
    expect(parsed.defaultTtsModel).toBe("voice-pro");
  });
});
