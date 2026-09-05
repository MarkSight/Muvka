import { describe, expect, it } from "vitest";
import { threeViewDerivationEntry, threeViewReferenceHint } from "./AssetDerivedRows";
import {
  type DerivedAssetRow,
  derivedAssetPreviewItem,
  derivedCandidatePreviewItem,
} from "./assetDerivedRowsModel";

const derived: DerivedAssetRow = {
  id: "drv_1",
  kind: "costume",
  name: "雨夜披风版",
  prompt: "深蓝披风，湿润布料，高对比轮廓",
  usageScenario: "第三集雨夜追逐",
  generationState: "succeeded",
  generatedImagePath: "media/derived.png",
};

describe("AssetDerivedRows preview contract", () => {
  it("B2.2 hides the derivation entry for non-three-view assets", () => {
    expect(
      threeViewDerivationEntry({ type: "character", sheetKind: "single", referenceImagePath: "x" }),
    ).toBeNull();
  });

  it("returns dictionary keys (not locale-bound strings) for the three-view derivation entry", () => {
    expect(
      threeViewDerivationEntry({
        type: "character",
        sheetKind: "three_view",
        referenceImagePath: "x",
      }),
    ).toBe("threeViewDerivePoses");
    expect(
      threeViewDerivationEntry(
        { type: "character", sheetKind: "three_view", referenceImagePath: "x" },
        true,
      ),
    ).toBe("threeViewRederive");
  });

  it("B2.4 distinguishes pose references from the three-view fallback hint", () => {
    expect(threeViewReferenceHint({ sheetKind: "three_view", poseCount: 3 })).toBe(
      "derived_pose_reference",
    );
    expect(threeViewReferenceHint({ sheetKind: "three_view", poseCount: 0 })).toBe(
      "three_view_sheet_reference_warning",
    );
  });

  it("regression: derived image previews include usage scenario and prompt（2026-06-29）", () => {
    expect(derivedAssetPreviewItem(derived, "16:9")).toEqual({
      kind: "image",
      src: "media/derived.png",
      ratio: "16:9",
      title: "雨夜披风版",
      prompt: "第三集雨夜追逐\n\n深蓝披风，湿润布料，高对比轮廓",
    });
  });

  it("regression: derived candidate previews reuse the same prompt text（2026-06-29）", () => {
    expect(
      derivedCandidatePreviewItem({ filePath: "media/candidate.png" }, derived, "16:9"),
    ).toMatchObject({
      src: "media/candidate.png",
      title: "雨夜披风版",
      prompt: "第三集雨夜追逐\n\n深蓝披风，湿润布料，高对比轮廓",
    });
  });

  it("regression: missing derived images do not open empty previews（2026-06-29）", () => {
    expect(derivedAssetPreviewItem({ ...derived, generatedImagePath: null }, "16:9")).toBeNull();
    expect(derivedCandidatePreviewItem({ filePath: null }, derived, "16:9")).toBeNull();
  });
});
