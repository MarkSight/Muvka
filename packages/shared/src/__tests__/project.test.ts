import { describe, expect, it } from "vitest";
import {
  DEFAULT_PROMO_PURPOSE,
  ProjectCreateSchema,
  ProjectSchema,
  PromoPurposeSchema,
  getPromoPurposePolicy,
  resolvePromoPurpose,
  validatePromoPurposeContent,
} from "../project.js";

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
    });

    expect(parsed.genre).toBe("mystery_thriller");
    expect(parsed.artStyle).toBe("realpeople_urban_modern");
    expect(parsed.directorStyleId).toBe("dst_real");
    expect(parsed.episodeCount).toBe(24);
    expect(parsed.episodeDurationSec).toBe(75);
    expect(parsed.videoRatio).toBe("16:9");
    expect(parsed.imageQuality).toBe("1080p");
  });
});

describe("promo purpose policy", () => {
  it("defaults legacy and new projects to ua_creative", () => {
    expect(DEFAULT_PROMO_PURPOSE).toBe("ua_creative");
    expect(ProjectCreateSchema.parse({ name: "Legacy" }).promoPurpose).toBe("ua_creative");
    expect(resolvePromoPurpose()).toBe("ua_creative");
    expect(resolvePromoPurpose({ projectPurpose: "social_short" })).toBe("social_short");
    expect(
      resolvePromoPurpose({ projectPurpose: "ua_creative", loopPurpose: "official_trailer" }),
    ).toBe("official_trailer");
  });

  it("applies purpose-specific proof, gate, and disclosure policies", () => {
    expect(getPromoPurposePolicy("ua_creative")).toEqual({
      gameplayProofRequired: true,
      uncertainGate: "manual",
      disclosureRequired: false,
    });
    expect(getPromoPurposePolicy("social_short")).toEqual({
      gameplayProofRequired: false,
      uncertainGate: "manual",
      disclosureRequired: true,
    });
    expect(getPromoPurposePolicy("official_trailer")).toEqual({
      gameplayProofRequired: true,
      uncertainGate: "fail",
      disclosureRequired: true,
    });
  });

  it("rejects all hard-prohibited content regardless of purpose", () => {
    expect(validatePromoPurposeContent("ua_creative", { fakePlayerTestimonial: true })).toEqual([
      "fake_player_testimonial",
    ]);
    expect(validatePromoPurposeContent("social_short", { impersonatedPerson: true })).toEqual([
      "impersonated_person",
    ]);
    expect(
      validatePromoPurposeContent("official_trailer", { syntheticFootageAsGameplay: true }),
    ).toEqual(["synthetic_footage_as_gameplay"]);
    expect(PromoPurposeSchema.safeParse("unknown").success).toBe(false);
  });
});

describe("ProjectSchema narratorVoiceProfileId", () => {
  const base = { id: "p", userId: "u", name: "n", createdAt: 1, updatedAt: 1 };
  it("defaults to null when the stored row has no narrator voice", () => {
    expect(ProjectSchema.parse(base).narratorVoiceProfileId).toBeNull();
  });
  it("keeps a bound narrator voice id", () => {
    expect(
      ProjectSchema.parse({ ...base, narratorVoiceProfileId: "vivian" }).narratorVoiceProfileId,
    ).toBe("vivian");
  });
});
