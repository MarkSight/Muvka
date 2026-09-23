import { describe, expect, it } from "vitest";
import {
  AssetStructuredSchema,
  AssetVisualSpecSchema,
  mergeAssetVisualSourceRefs,
  readAssetVisualSpec,
  writeAssetVisualSpec,
} from "../asset.js";

const sourceRef = {
  sourceType: "script" as const,
  sourceId: "episode-1",
  contentHash: "a".repeat(64),
  episodeNumber: 1,
};

const specs = [
  {
    version: 1 as const,
    kind: "character" as const,
    canonicalName: "林砚",
    aliases: ["阿砚"],
    sourceRefs: [sourceRef],
    lockedFields: ["face"],
    negativeTraits: ["圆脸"],
    immutableTraits: ["右眼下泪痣"],
    silhouette: "瘦高，长风衣",
    face: "窄脸",
    bodyProportions: "长腿",
    defaultCostume: ["深蓝风衣"],
    signatureMarks: ["银色耳骨夹"],
  },
  {
    version: 1 as const,
    kind: "scene" as const,
    canonicalName: "旧火车站",
    aliases: ["旧站台"],
    sourceRefs: [sourceRef],
    lockedFields: ["topology"],
    negativeTraits: ["现代广告牌"],
    topology: "单侧站台，铁轨位于北侧",
    anchors: ["东侧挂钟"],
    zones: ["候车区"],
    entrances: ["西侧检票口"],
    cameraAxes: ["沿铁轨东西轴"],
    defaultTimeOfDay: "day",
    defaultWeather: "overcast",
  },
  {
    version: 1 as const,
    kind: "prop" as const,
    canonicalName: "黄铜钥匙",
    aliases: ["站长钥匙"],
    sourceRefs: [sourceRef],
    lockedFields: ["geometry", "scale"],
    negativeTraits: ["塑料质感"],
    geometry: "圆形齿环，长柄",
    material: "黄铜",
    palette: ["旧金色"],
    scale: "手掌长度",
    ownerCharacterIds: ["char_lin"],
    interactionConstraints: ["只能由林砚开启站长室"],
  },
];

describe("AssetVisualSpec", () => {
  it.each(specs)("round-trips a strict $kind visual specification", (spec) => {
    const parsed = AssetVisualSpecSchema.parse(spec);
    expect(readAssetVisualSpec({ visualSpec: parsed })).toEqual({
      status: "available",
      value: parsed,
    });
  });

  it("keeps arbitrary legacy structured keys when writing a visual spec", () => {
    const legacy = AssetStructuredSchema.parse({
      provenance: "imported",
      customPluginState: { keep: true },
    });
    const next = writeAssetVisualSpec(legacy, AssetVisualSpecSchema.parse(specs[0]));
    expect(next).toMatchObject({
      provenance: "imported",
      customPluginState: { keep: true },
      visualSpec: { kind: "character", canonicalName: "林砚" },
    });
  });

  it("reports future versions and malformed values as unavailable without rewriting them", () => {
    const future = { visualSpec: { version: 2, kind: "character", opaque: true } };
    expect(readAssetVisualSpec(future)).toEqual({
      status: "unavailable",
      reason: "unsupported_version",
    });
    expect(readAssetVisualSpec({ visualSpec: "bad" })).toEqual({
      status: "unavailable",
      reason: "invalid",
    });
    expect(future.visualSpec).toEqual({ version: 2, kind: "character", opaque: true });
  });

  it("rejects unknown and duplicate locked field paths", () => {
    expect(
      AssetVisualSpecSchema.safeParse({ ...specs[0], lockedFields: ["face.color"] }).success,
    ).toBe(false);
    expect(
      AssetVisualSpecSchema.safeParse({ ...specs[0], lockedFields: ["face", "face"] }).success,
    ).toBe(false);
  });

  it("deduplicates identical source references while retaining distinct revisions", () => {
    expect(mergeAssetVisualSourceRefs([sourceRef], [sourceRef])).toEqual([sourceRef]);
    expect(
      mergeAssetVisualSourceRefs([sourceRef], [{ ...sourceRef, contentHash: "b".repeat(64) }]),
    ).toHaveLength(2);
    expect(
      AssetVisualSpecSchema.parse({ ...specs[0], sourceRefs: [sourceRef, sourceRef] }).sourceRefs,
    ).toEqual([sourceRef]);
  });

  it("rejects unknown keys inside the versioned visualSpec envelope", () => {
    expect(AssetVisualSpecSchema.safeParse({ ...specs[2], vendorGuess: "unsafe" }).success).toBe(
      false,
    );
  });
});
