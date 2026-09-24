import { describe, expect, it } from "vitest";
import { assetPreviewRailStyle, previewAspect } from "./mediaPreviewLayout";

describe("media preview geometry", () => {
  it("accepts landscape, portrait and square ratios without distorting them", () => {
    expect(previewAspect("16:9")).toBeCloseTo(16 / 9);
    expect(previewAspect("9:16")).toBeCloseTo(9 / 16);
    expect(previewAspect("1:1")).toBe(1);
  });

  it("bounds malformed ratios and tall card rails", () => {
    expect(previewAspect("Infinity:1")).toBeCloseTo(16 / 9);
    expect(previewAspect("0:0")).toBeCloseTo(16 / 9);
    expect(previewAspect("1:1000")).toBeCloseTo(16 / 9);
    expect(assetPreviewRailStyle("9:16").width).toBe("min(42%, 10.125rem)");
  });
});
