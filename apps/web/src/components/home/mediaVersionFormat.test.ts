/**
 * `mediaVersionFormat` 的比例与画幅格式化回归测试（2026-09-25 requested-aspect 回退修复）。
 *
 * 守护的契约：媒体版本还没有像素尺寸时（生成中的候选必经此路径，`width`/`height` 要等媒体版本行
 * 出现才有），比例与徽标回退到用户实际请求的画幅（配方冻结的 `output.video.aspect` /
 * `output.image.aspect`），不能固定落到默认竖框；`"adaptive"` 与无法解析的值算未知——
 * `mediaRatioForOutput` 回退应用级默认比例，`formatAspectRatioLabel` 返回 null 表示没有可展示值；
 * `frameOrientationRatio` 只输出 `4:3` / `3:4` 两个方向桶。
 * 断言值是纯函数输出，不是实测截图；`1920x1080 → "16:9"`、`1344x768 → "7:4"` 是约分后的最简整数比。
 */
import { describe, expect, it } from "vitest";
import {
  formatAspectRatioLabel,
  formatDurationMs,
  formatDurationSeconds,
  frameOrientationRatio,
  mediaRatioForOutput,
} from "./mediaVersionFormat";

describe("duration formatting (2026-10-20 fractional shot duration)", () => {
  it("rounds float seconds to 0.1s so a generated 5.1666… cannot overflow a fixed column", () => {
    expect(formatDurationSeconds(5.166666666666667)).toBe("5.2s");
    expect(formatDurationSeconds(5)).toBe("5s");
    expect(formatDurationSeconds(12.04)).toBe("12s");
    expect(formatDurationSeconds(0.25)).toBe("0.3s");
  });

  it("keeps the existing millisecond contract by delegating to the seconds formatter", () => {
    expect(formatDurationMs(5166.666666666667)).toBe("5.2s");
    expect(formatDurationMs(5000)).toBe("5s");
    expect(formatDurationMs(null)).toBeNull();
    expect(formatDurationMs(Number.NaN)).toBeNull();
  });
});

describe("frameOrientationRatio (2026-09-25 requested-aspect fallback)", () => {
  it("uses the real pixel size when both sides are known, ignoring the requested aspect", () => {
    expect(frameOrientationRatio(1920, 1080, "9:16")).toBe("4:3");
    expect(frameOrientationRatio(1080, 1920, "16:9")).toBe("3:4");
  });

  it("falls back to the requested aspect while no pixel size exists yet — the actual bug", () => {
    // 横向（16:9）视频请求、还在生成中：输出上暂时没有宽高，绝不能默认成竖框。
    expect(frameOrientationRatio(null, null, "16:9")).toBe("4:3");
    expect(frameOrientationRatio(undefined, undefined, "21:9")).toBe("4:3");
    expect(frameOrientationRatio(null, null, "9:16")).toBe("3:4");
    expect(frameOrientationRatio(null, null, "1:1")).toBe("4:3");
  });

  it("treats 'adaptive' and malformed aspects as unknown, defaulting to portrait", () => {
    expect(frameOrientationRatio(null, null, "adaptive")).toBe("3:4");
    expect(frameOrientationRatio(null, null, "not-a-ratio")).toBe("3:4");
    expect(frameOrientationRatio(null, null, "")).toBe("3:4");
    expect(frameOrientationRatio(null, null, null)).toBe("3:4");
    expect(frameOrientationRatio(null, null, undefined)).toBe("3:4");
  });
});

describe("mediaRatioForOutput (2026-09-25 requested-aspect fallback)", () => {
  it("uses the real pixel size when both sides are known", () => {
    expect(mediaRatioForOutput({ width: 1344, height: 768 }, "9:16")).toBe("1344:768");
  });

  it("falls back to the exact requested aspect (not just its orientation bucket)", () => {
    expect(mediaRatioForOutput({ width: null, height: null }, "21:9")).toBe("21:9");
  });

  it("treats 'adaptive' as unknown and falls back to the app-wide default", () => {
    expect(mediaRatioForOutput({ width: null, height: null }, "adaptive")).toBe("9:16");
    expect(mediaRatioForOutput({ width: null, height: null })).toBe("9:16");
  });
});

describe("formatAspectRatioLabel (2026-09-25 candidate metadata badge)", () => {
  it("reduces the real pixel size to lowest terms", () => {
    expect(formatAspectRatioLabel(1920, 1080, "9:16")).toBe("16:9");
    expect(formatAspectRatioLabel(1344, 768, null)).toBe("7:4");
    expect(formatAspectRatioLabel(1024, 1024, null)).toBe("1:1");
  });

  it("falls back to the requested aspect while no pixel size exists yet", () => {
    expect(formatAspectRatioLabel(null, null, "21:9")).toBe("21:9");
    expect(formatAspectRatioLabel(undefined, undefined, "9:16")).toBe("9:16");
  });

  it("returns null when neither a pixel size nor a usable requested aspect exists", () => {
    expect(formatAspectRatioLabel(null, null, "adaptive")).toBeNull();
    expect(formatAspectRatioLabel(null, null, "not-a-ratio")).toBeNull();
    expect(formatAspectRatioLabel(null, null, null)).toBeNull();
    expect(formatAspectRatioLabel(null, null, undefined)).toBeNull();
  });
});
