/**
 * `mediaPreviewLayout` 的几何 golden 对照测试：比例解析、卡片栏宽度、网格最小列宽与舞台画框尺寸。
 *
 * golden 来源：`docs/designs/2026-09-25-视觉规范.md` §7.4（各比例网格最小列宽表）与 §7.5
 * （舞台画框公式），数值同时落在 `mediaPreviewLayout.ts` 的 `MEDIA_GRID_TABLE` 里；本文件是那张表
 * 的对照断言，改数值要先改规范。只测纯函数的输入输出，不测 DOM 尺寸；真实渲染见
 * `MediaPreviewFrame.test.tsx`。
 */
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
    // 2:3 = 0.667，与 3:4（0.75）差 0.083，与 9:16（0.5625）差 0.104，取更近的 3:4。
    expect(mediaGridMinColumn("2:3", "desktop")).toEqual({ minPx: 184, singleColumn: false });
    // 8:5 = 1.6，与 16:9（1.778）差 0.178，与 4:3（1.333）差 0.267，取更近的 16:9。
    expect(mediaGridMinColumn("8:5", "desktop")).toEqual({ minPx: 264, singleColumn: false });
  });
});

describe("stageFrameSize (§7.5)", () => {
  it("constrains a portrait aspect by the box height", () => {
    // 比例 9/16 = 0.5625；宽 = min(400, 0.5625×800) = 450，被盒宽 400 夹住，宽保持 400；
    // 高 = 400 / 0.5625 ≈ 711.11，四舍五入成 711。
    expect(stageFrameSize(9 / 16, { width: 400, height: 800 })).toEqual({
      width: 400,
      height: 711,
    });
  });

  it("constrains a landscape aspect by the box width", () => {
    // 比例 16/9 = 1.778；宽 = min(800, 1.778×300) = min(800, 533.3) = 533；高 = 533 / 1.778 = 300。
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
