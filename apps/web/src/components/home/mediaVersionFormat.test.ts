import { describe, expect, it } from "vitest";
import {
  formatAspectRatioLabel,
  frameOrientationRatio,
  mediaRatioForOutput,
} from "./mediaVersionFormat";

describe("frameOrientationRatio (2026-09-25 requested-aspect fallback)", () => {
  it("uses the real pixel size when both sides are known, ignoring the requested aspect", () => {
    expect(frameOrientationRatio(1920, 1080, "9:16")).toBe("4:3");
    expect(frameOrientationRatio(1080, 1920, "16:9")).toBe("3:4");
  });

  it("falls back to the requested aspect while no pixel size exists yet — the actual bug", () => {
    // A landscape (16:9) video request, still generating: no width/height on
    // the output yet. Must NOT default to the portrait box.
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
