import { describe, expect, it } from "vitest";
import {
  DURATION_ORDER,
  MEDIA_ASPECT_CATALOG,
  RESOLUTION_ORDER,
  UPLOAD_LIMITS,
  UPLOAD_MIME_KIND,
  aspectPixels,
  formatDuration,
  sortAspects,
  sortDurations,
  sortResolutions,
} from "./mediaFormat.js";

describe("MEDIA_ASPECT_CATALOG", () => {
  it("declares exactly the eight catalog aspects in spec order with even pixel dimensions", () => {
    expect(MEDIA_ASPECT_CATALOG.map((entry) => entry.value)).toEqual([
      "21:9",
      "16:9",
      "4:3",
      "1:1",
      "3:4",
      "9:16",
      "2:3",
      "3:2",
    ]);
    expect(MEDIA_ASPECT_CATALOG.map((entry) => entry.order)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    for (const entry of MEDIA_ASPECT_CATALOG) {
      expect(entry.labelKey).toBe(`mediaAspect_${entry.value.replace(":", "_")}`);
      for (const tier of ["480p", "720p", "1080p"] as const) {
        const size = entry.pixels[tier];
        expect(size.width % 2).toBe(0);
        expect(size.height % 2).toBe(0);
      }
    }
  });

  it("matches the exact pixel table from the spec (§7.1, 20260926 即梦 order)", () => {
    const byValue = Object.fromEntries(MEDIA_ASPECT_CATALOG.map((entry) => [entry.value, entry]));
    expect(byValue["1:1"].pixels).toEqual({
      "480p": { width: 480, height: 480 },
      "720p": { width: 720, height: 720 },
      "1080p": { width: 1080, height: 1080 },
    });
    expect(byValue["3:4"].pixels).toEqual({
      "480p": { width: 480, height: 640 },
      "720p": { width: 720, height: 960 },
      "1080p": { width: 1080, height: 1440 },
    });
    expect(byValue["16:9"].pixels).toEqual({
      "480p": { width: 854, height: 480 },
      "720p": { width: 1280, height: 720 },
      "1080p": { width: 1920, height: 1080 },
    });
    expect(byValue["4:3"].pixels).toEqual({
      "480p": { width: 640, height: 480 },
      "720p": { width: 960, height: 720 },
      "1080p": { width: 1440, height: 1080 },
    });
    expect(byValue["9:16"].pixels).toEqual({
      "480p": { width: 480, height: 854 },
      "720p": { width: 720, height: 1280 },
      "1080p": { width: 1080, height: 1920 },
    });
    expect(byValue["2:3"].pixels).toEqual({
      "480p": { width: 480, height: 720 },
      "720p": { width: 720, height: 1080 },
      "1080p": { width: 1080, height: 1620 },
    });
    expect(byValue["3:2"].pixels).toEqual({
      "480p": { width: 720, height: 480 },
      "720p": { width: 1080, height: 720 },
      "1080p": { width: 1620, height: 1080 },
    });
    expect(byValue["21:9"].pixels).toEqual({
      "480p": { width: 1120, height: 480 },
      "720p": { width: 1680, height: 720 },
      "1080p": { width: 2520, height: 1080 },
    });
  });
});

describe("sortAspects (B2)", () => {
  it("orders known aspects by catalog order", () => {
    expect(sortAspects(["1:1", "9:16", "21:9", "16:9"])).toEqual(["21:9", "16:9", "1:1", "9:16"]);
  });

  it("keeps unknown aspects after known ones, in original relative order", () => {
    expect(sortAspects(["5:7", "16:9", "6:5", "9:16"])).toEqual(["16:9", "9:16", "5:7", "6:5"]);
  });

  it("puts adaptive first when present, ahead of all known aspects", () => {
    expect(sortAspects(["16:9", "adaptive", "9:16"])).toEqual(["adaptive", "16:9", "9:16"]);
  });

  it("returns an empty array for an empty input", () => {
    expect(sortAspects([])).toEqual([]);
  });

  it("does not dedupe beyond preserving input", () => {
    expect(sortAspects(["16:9", "16:9", "9:16"])).toEqual(["16:9", "16:9", "9:16"]);
  });
});

describe("aspectPixels (B3)", () => {
  it("returns pixel dimensions for a known aspect and known tier", () => {
    expect(aspectPixels("9:16", "720p")).toEqual({ width: 720, height: 1280 });
    expect(aspectPixels("4:3", "1080p")).toEqual({ width: 1440, height: 1080 });
    expect(aspectPixels("2:3", "720p")).toEqual({ width: 720, height: 1080 });
    expect(aspectPixels("3:2", "1080p")).toEqual({ width: 1620, height: 1080 });
  });

  it("returns null for a vendor-native tier not in the pixel table", () => {
    expect(aspectPixels("9:16", "768P")).toBeNull();
    expect(aspectPixels("9:16", "2K")).toBeNull();
  });

  it("returns null for an unknown aspect", () => {
    expect(aspectPixels("5:7", "720p")).toBeNull();
  });
});

describe("RESOLUTION_ORDER / sortResolutions", () => {
  it("declares the spec order", () => {
    expect(RESOLUTION_ORDER).toEqual(["480p", "720p", "1080p", "768P", "1K", "1.5K", "2K", "4K"]);
  });

  it("orders known resolutions by spec order", () => {
    expect(sortResolutions(["480p", "1080p", "720p"])).toEqual(["480p", "720p", "1080p"]);
  });

  it("orders the image K ladder 1K → 1.5K → 2K → 4K instead of trailing 1K as unknown", () => {
    expect(sortResolutions(["4K", "1K", "2K", "1.5K"])).toEqual(["1K", "1.5K", "2K", "4K"]);
  });

  it("matches known resolutions case-insensitively while preserving original casing in output", () => {
    expect(sortResolutions(["768p", "720P"])).toEqual(["720P", "768p"]);
  });

  it("keeps unknown resolutions after known ones, in original relative order", () => {
    expect(sortResolutions(["8K", "720p", "3K"])).toEqual(["720p", "8K", "3K"]);
  });
});

describe("DURATION_ORDER / sortDurations", () => {
  it("declares the spec order", () => {
    expect(DURATION_ORDER).toEqual([5, 10, 8, 6, 4]);
  });

  it("orders known durations by spec order", () => {
    expect(sortDurations([4, 8, 5, 10, 6])).toEqual([5, 10, 8, 6, 4]);
  });

  it("appends unknown durations ascending after known ones", () => {
    expect(sortDurations([15, 5, 3, 10, 12])).toEqual([5, 10, 3, 12, 15]);
  });

  it("returns an empty array for an empty input", () => {
    expect(sortDurations([])).toEqual([]);
  });
});

describe("formatDuration (B8)", () => {
  it("formats sub-hour durations as m:ss", () => {
    expect(formatDuration(0)).toBe("0:00");
    expect(formatDuration(8)).toBe("0:08");
    expect(formatDuration(65)).toBe("1:05");
    expect(formatDuration(3599)).toBe("59:59");
  });

  it("formats hour-plus durations as h:mm:ss", () => {
    expect(formatDuration(3600)).toBe("1:00:00");
    expect(formatDuration(3665)).toBe("1:01:05");
    expect(formatDuration(7325)).toBe("2:02:05");
  });

  it("rounds down fractional seconds", () => {
    expect(formatDuration(8.9)).toBe("0:08");
    expect(formatDuration(3599.9)).toBe("59:59");
  });

  it("returns an em dash for non-finite or negative durations", () => {
    expect(formatDuration(Number.NaN)).toBe("—");
    expect(formatDuration(Number.POSITIVE_INFINITY)).toBe("—");
    expect(formatDuration(-1)).toBe("—");
  });
});

describe("上传上限与 MIME 表", () => {
  it("各种类上限单位为 bytes，视频大于图片与音频", () => {
    expect(UPLOAD_LIMITS).toEqual({
      image: 50 * 1024 * 1024,
      audio: 50 * 1024 * 1024,
      video: 500 * 1024 * 1024,
    });
  });

  it("MIME 表只含图片 / 视频 / 音频三类，且每类至少一项", () => {
    const kinds = new Set(Object.values(UPLOAD_MIME_KIND));
    expect([...kinds].sort()).toEqual(["audio", "image", "video"]);
    expect(UPLOAD_MIME_KIND["image/png"]).toBe("image");
    expect(UPLOAD_MIME_KIND["application/pdf"]).toBeUndefined();
  });
});
