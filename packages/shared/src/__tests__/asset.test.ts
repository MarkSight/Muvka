import { describe, expect, it } from "vitest";
import {
  AssetVisualSpecSchema,
  CharacterVisualSpecSchema,
  SceneVisualSpecSchema,
} from "../asset.js";

const sourceRef = {
  sourceType: "script" as const,
  sourceId: "episode-18",
  contentHash: "a".repeat(64),
  episodeNumber: 18,
};

const character = {
  version: 1 as const,
  kind: "character" as const,
  canonicalName: "林砚",
  sourceRefs: [sourceRef],
  immutableTraits: ["右眼下泪痣"],
};

const scene = {
  version: 1 as const,
  kind: "scene" as const,
  canonicalName: "旧火车站",
  sourceRefs: [sourceRef],
  anchors: ["东侧挂钟"],
};

describe("visualSpec 可选文本空串", () => {
  it("treats blank optional text fields as absent (real EP18 failure shape)", () => {
    const parsed = SceneVisualSpecSchema.parse({
      ...scene,
      defaultTimeOfDay: "",
      defaultWeather: "   ",
      topology: "",
    });
    expect(parsed.defaultTimeOfDay).toBeUndefined();
    expect(parsed.defaultWeather).toBeUndefined();
    expect(parsed.topology).toBeUndefined();
    const parsedCharacter = CharacterVisualSpecSchema.parse({
      ...character,
      face: "",
      silhouette: " ",
    });
    expect(parsedCharacter.face).toBeUndefined();
    expect(parsedCharacter.silhouette).toBeUndefined();
  });

  it("still rejects blank required text fields", () => {
    expect(AssetVisualSpecSchema.safeParse({ ...scene, canonicalName: "" }).success).toBe(false);
    expect(AssetVisualSpecSchema.safeParse({ ...character, immutableTraits: [""] }).success).toBe(
      false,
    );
  });
});
