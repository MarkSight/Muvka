import { describe, expect, it } from "vitest";
import {
  assetPreviewRailStyle,
  mediaGridMinColumn,
  previewAspect,
  stageFrameSize,
} from "./mediaPreviewLayout";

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

describe("mediaGridMinColumn (B4, §7.4)", () => {
  it("returns the desktop column value for desktop/laptop/tablet tiers", () => {
    for (const tier of ["desktop", "laptop", "tablet"] as const) {
      expect(mediaGridMinColumn("9:16", tier)).toEqual({ minPx: 168, singleColumn: false });
      expect(mediaGridMinColumn("3:4", tier)).toEqual({ minPx: 184, singleColumn: false });
      expect(mediaGridMinColumn("1:1", tier)).toEqual({ minPx: 200, singleColumn: false });
      expect(mediaGridMinColumn("4:3", tier)).toEqual({ minPx: 232, singleColumn: false });
      expect(mediaGridMinColumn("16:9", tier)).toEqual({ minPx: 264, singleColumn: false });
      expect(mediaGridMinColumn("21:9", tier)).toEqual({ minPx: 320, singleColumn: false });
    }
  });

  it("returns the mobile column value, marking 16:9/21:9 as single column", () => {
    expect(mediaGridMinColumn("9:16", "mobile")).toEqual({ minPx: 140, singleColumn: false });
    expect(mediaGridMinColumn("3:4", "mobile")).toEqual({ minPx: 150, singleColumn: false });
    expect(mediaGridMinColumn("1:1", "mobile")).toEqual({ minPx: 156, singleColumn: false });
    expect(mediaGridMinColumn("4:3", "mobile")).toEqual({ minPx: 160, singleColumn: false });
    expect(mediaGridMinColumn("16:9", "mobile")).toEqual({ minPx: 264, singleColumn: true });
    expect(mediaGridMinColumn("21:9", "mobile")).toEqual({ minPx: 320, singleColumn: true });
  });

  it("falls back to the 1:1 row for unknown or illegal ratios", () => {
    expect(mediaGridMinColumn("adaptive", "desktop")).toEqual({ minPx: 200, singleColumn: false });
    expect(mediaGridMinColumn("0:0", "desktop")).toEqual({ minPx: 200, singleColumn: false });
    expect(mediaGridMinColumn("not-a-ratio", "mobile")).toEqual({
      minPx: 156,
      singleColumn: false,
    });
  });

  it("maps a non-catalog ratio to the nearest catalog aspect by aspect value", () => {
    // 2:3 = 0.667, distance to 3:4 (0.75) is 0.083 vs 9:16 (0.5625) is 0.104 -> nearest is 3:4.
    expect(mediaGridMinColumn("2:3", "desktop")).toEqual({ minPx: 184, singleColumn: false });
    // 8:5 = 1.6, distance to 16:9 (1.778) is 0.178 vs 4:3 (1.333) is 0.267 -> nearest is 16:9.
    expect(mediaGridMinColumn("8:5", "desktop")).toEqual({ minPx: 264, singleColumn: false });
  });
});

describe("stageFrameSize (§7.5)", () => {
  it("constrains a portrait aspect by the box height", () => {
    // aspect 9/16 = 0.5625; width = min(400, 0.5625*800) = 450 -> clamped to 400 by box width;
    // so width stays 400 and height = 400/0.5625 = 711.11 -> 711.
    expect(stageFrameSize(9 / 16, { width: 400, height: 800 })).toEqual({
      width: 400,
      height: 711,
    });
  });

  it("constrains a landscape aspect by the box width", () => {
    // aspect 16/9 = 1.778; width = min(800, 1.778*300) = min(800, 533.3) = 533 -> height = 533/1.778 = 300.
    expect(stageFrameSize(16 / 9, { width: 800, height: 300 })).toEqual({
      width: 533,
      height: 300,
    });
  });

  it("treats non-finite or non-positive aspect as 16:9", () => {
    expect(stageFrameSize(Number.NaN, { width: 800, height: 300 })).toEqual(
      stageFrameSize(16 / 9, { width: 800, height: 300 }),
    );
    expect(stageFrameSize(0, { width: 800, height: 300 })).toEqual(
      stageFrameSize(16 / 9, { width: 800, height: 300 }),
    );
    expect(stageFrameSize(-2, { width: 800, height: 300 })).toEqual(
      stageFrameSize(16 / 9, { width: 800, height: 300 }),
    );
  });

  it("returns a zero box for non-positive box dimensions", () => {
    expect(stageFrameSize(16 / 9, { width: 0, height: 300 })).toEqual({ width: 0, height: 0 });
    expect(stageFrameSize(16 / 9, { width: 800, height: -5 })).toEqual({ width: 0, height: 0 });
  });
});
