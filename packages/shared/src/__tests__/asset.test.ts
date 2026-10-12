import { describe, expect, it } from "vitest";
import {
  AssetVisualSpecSchema,
  CharacterVisualSpecSchema,
  SceneVisualSpecSchema,
  characterSheetLocation,
  isCharacterSheetUnconfirmed,
  truncatedVisualListPaths,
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

describe("视觉文本列表超上限截取", () => {
  const base = {
    version: 1 as const,
    kind: "character" as const,
    canonicalName: "林砚",
  };

  it("keeps the first 64 of 80 immutableTraits instead of failing", () => {
    const traits = Array.from({ length: 80 }, (_, index) => `特征${index}`);
    const parsed = AssetVisualSpecSchema.parse({ ...base, immutableTraits: traits });
    if (parsed.kind !== "character") throw new Error("kind");
    expect(parsed.immutableTraits).toHaveLength(64);
    expect(parsed.immutableTraits[0]).toBe("特征0");
    expect(parsed.immutableTraits[63]).toBe("特征63");
  });

  it("drops blank entries before truncating and clamps aliases too", () => {
    const traits = ["", ...Array.from({ length: 70 }, (_, index) => `t${index}`)];
    const aliases = Array.from({ length: 65 }, (_, index) => `a${index}`);
    const parsed = AssetVisualSpecSchema.parse({ ...base, immutableTraits: traits, aliases });
    if (parsed.kind !== "character") throw new Error("kind");
    expect(parsed.immutableTraits[0]).toBe("t0");
    expect(parsed.aliases).toHaveLength(64);
  });

  it("reports truncated field paths with original counts", () => {
    const raw = {
      ...base,
      immutableTraits: Array.from({ length: 80 }, (_, index) => `x${index}`),
      aliases: ["a"],
      palette: Array.from({ length: 65 }, (_, index) => `p${index}`),
    };
    expect(truncatedVisualListPaths(raw, "visualSpec.")).toEqual([
      { path: "visualSpec.immutableTraits", originalCount: 80, keptCount: 64 },
      { path: "visualSpec.palette", originalCount: 65, keptCount: 64 },
    ]);
    expect(truncatedVisualListPaths("nope")).toEqual([]);
  });
});

describe("character sheet confirmation", () => {
  const sheet = { generatedImagePath: "a.png", referenceImagePath: null };
  it("only characters are gated, and only until the current image is confirmed", () => {
    expect(
      isCharacterSheetUnconfirmed({ ...sheet, type: "scene", sheetConfirmedImagePath: null }),
    ).toBe(false);
    expect(
      isCharacterSheetUnconfirmed({ ...sheet, type: "character", sheetConfirmedImagePath: null }),
    ).toBe(true);
    expect(
      isCharacterSheetUnconfirmed({
        ...sheet,
        type: "character",
        sheetConfirmedImagePath: "a.png",
      }),
    ).toBe(false);
  });
  it("regenerating the sheet invalidates the confirmation", () => {
    expect(
      isCharacterSheetUnconfirmed({
        type: "character",
        generatedImagePath: "b.png",
        referenceImagePath: null,
        sheetConfirmedImagePath: "a.png",
      }),
    ).toBe(true);
  });
  it("falls back to the reference image when nothing was generated", () => {
    expect(characterSheetLocation({ generatedImagePath: null, referenceImagePath: "r.png" })).toBe(
      "r.png",
    );
  });
});
