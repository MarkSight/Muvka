/**
 * 兼容预览判定与缓存键（D-1118）：浏览器能否直接播放的保守白名单、缓存键敏感度、缓存回收。
 *
 * 判定是纯函数，事实用最小结构手写；回收用 R: 下的真实临时目录。
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { DeliveryMediaFacts } from "./deliveryMediaProbe";
import {
  COMPAT_PREVIEW_RECIPE_VERSION,
  browserPlaybackCompat,
  compatKindOfPath,
  compatPreviewCacheKey,
  evictPreviewCache,
} from "./mediaCompat";

const tempBase = process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude\\MarkArtLand\\E06-media-compat";
mkdirSync(tempBase, { recursive: true });
const workDir = mkdtempSync(join(tempBase, "case-"));
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

function facts(input: {
  container?: string[];
  video?: { codec: string; pixelFormat: string } | null;
  audio?: string | null;
}): DeliveryMediaFacts {
  return {
    container: input.container ?? ["mov", "mp4", "m4a", "3gp", "3g2", "mj2"],
    durationSec: 2,
    bitrateBps: null,
    streams: [],
    video: {
      present: Boolean(input.video),
      codec: input.video?.codec ?? null,
      pixelFormat: input.video?.pixelFormat ?? null,
      resolution: null,
      framesPerSecond: null,
      sampleAspectRatio: null,
      displayAspectRatio: null,
      rotationDegrees: null,
      bitrateBps: null,
    },
    audio: {
      present: input.audio !== null && input.audio !== undefined,
      codec: input.audio ?? null,
      channels: null,
      sampleRateHz: null,
      bitrateBps: null,
      loudness: null,
    },
  } as unknown as DeliveryMediaFacts;
}

const video = (f: DeliveryMediaFacts) =>
  browserPlaybackCompat({ kind: "video", sniffedType: null, facts: f });

describe("browserPlaybackCompat", () => {
  it("accepts safe 8-bit 4:2:0 video in the allowed containers and codecs", () => {
    expect(
      video(facts({ video: { codec: "h264", pixelFormat: "yuv420p" }, audio: "aac" })),
    ).toEqual({
      compatible: true,
    });
    expect(video(facts({ video: { codec: "h264", pixelFormat: "yuvj420p" } }))).toEqual({
      compatible: true,
    });
    expect(
      video(
        facts({
          container: ["matroska", "webm"],
          video: { codec: "vp9", pixelFormat: "yuv420p" },
          audio: "opus",
        }),
      ),
    ).toEqual({ compatible: true });
    expect(video(facts({ video: { codec: "av1", pixelFormat: "yuv420p" }, audio: "aac" }))).toEqual(
      { compatible: true },
    );
  });

  it("rejects 10-bit and 4:2:2 video as a pixel format problem", () => {
    expect(video(facts({ video: { codec: "h264", pixelFormat: "yuv420p10le" } }))).toEqual({
      compatible: false,
      reason: "pixel_format",
    });
    expect(video(facts({ video: { codec: "h264", pixelFormat: "yuv422p" } }))).toEqual({
      compatible: false,
      reason: "pixel_format",
    });
    expect(video(facts({ video: { codec: "vp9", pixelFormat: "yuv444p" } }))).toEqual({
      compatible: false,
      reason: "pixel_format",
    });
  });

  it("rejects unsupported codecs, containers, audio and a missing video stream", () => {
    expect(video(facts({ video: { codec: "hevc", pixelFormat: "yuv420p" } }))).toEqual({
      compatible: false,
      reason: "video_codec",
    });
    expect(
      video(facts({ video: { codec: "prores", pixelFormat: "yuv422p10le" }, audio: "pcm_s16le" })),
    ).toEqual({ compatible: false, reason: "video_codec" });
    expect(
      video(facts({ container: ["avi"], video: { codec: "h264", pixelFormat: "yuv420p" } })),
    ).toEqual({ compatible: false, reason: "container" });
    expect(
      video(facts({ video: { codec: "h264", pixelFormat: "yuv420p" }, audio: "ac3" })),
    ).toEqual({ compatible: false, reason: "audio_codec" });
    expect(video(facts({ video: null, audio: "aac" }))).toEqual({
      compatible: false,
      reason: "video_codec",
    });
  });

  it("judges images by the sniffed type: tiff and bmp need a preview", () => {
    const image = (sniffedType: string | null) =>
      browserPlaybackCompat({ kind: "image", sniffedType, facts: null });
    for (const type of ["png", "jpeg", "webp", "gif"]) {
      expect(image(type)).toEqual({ compatible: true });
    }
    expect(image("tiff")).toEqual({ compatible: false, reason: "image_format" });
    expect(image("bmp")).toEqual({ compatible: false, reason: "image_format" });
    expect(image(null)).toEqual({ compatible: false, reason: "image_format" });
  });

  it("accepts pcm wav and common compressed audio, rejects the rest", () => {
    const audio = (container: string[], codec: string) =>
      browserPlaybackCompat({
        kind: "audio",
        sniffedType: null,
        facts: facts({ container, video: null, audio: codec }),
      });
    expect(audio(["wav"], "pcm_s16le")).toEqual({ compatible: true });
    expect(audio(["mp3"], "mp3")).toEqual({ compatible: true });
    expect(audio(["mov", "mp4", "m4a"], "aac")).toEqual({ compatible: true });
    expect(audio(["ogg"], "vorbis")).toEqual({ compatible: true });
    expect(audio(["flac"], "flac")).toEqual({ compatible: false, reason: "container" });
    expect(audio(["wav"], "adpcm_ms")).toEqual({ compatible: false, reason: "audio_codec" });
  });

  it("cannot judge without probe facts and says so conservatively", () => {
    expect(browserPlaybackCompat({ kind: "video", sniffedType: null, facts: null })).toEqual({
      compatible: false,
      reason: "container",
    });
  });
});

describe("compatKindOfPath and compatPreviewCacheKey", () => {
  it("maps extensions to kinds and ignores unknown ones", () => {
    expect(compatKindOfPath("a/b.MOV")).toBe("video");
    expect(compatKindOfPath("a/b.tiff")).toBe("image");
    expect(compatKindOfPath("a/b.wav")).toBe("audio");
    expect(compatKindOfPath("a/b.xyz")).toBeNull();
  });

  it("changes with the source ref, size, mtime and recipe version", () => {
    const base = { dataRef: "storage/videos/a.mov", size: 10, mtimeMs: 1000 };
    const key = compatPreviewCacheKey(base);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(compatPreviewCacheKey({ ...base })).toBe(key);
    expect(compatPreviewCacheKey({ ...base, dataRef: "storage/videos/b.mov" })).not.toBe(key);
    expect(compatPreviewCacheKey({ ...base, size: 11 })).not.toBe(key);
    expect(compatPreviewCacheKey({ ...base, mtimeMs: 1001 })).not.toBe(key);
    expect(COMPAT_PREVIEW_RECIPE_VERSION).toBeGreaterThanOrEqual(1);
  });

  it("hashes the NUL-separated byte sequence, so existing cache files keep their keys", () => {
    const base = { dataRef: "storage/videos/a.mov", size: 10, mtimeMs: 1000 };
    const expected = createHash("sha256")
      .update(
        `${base.dataRef}\u0000${base.size}\u0000${base.mtimeMs}\u0000${String(COMPAT_PREVIEW_RECIPE_VERSION)}`,
      )
      .digest("hex");
    expect(compatPreviewCacheKey(base)).toBe(expected);
  });
});

describe("evictPreviewCache", () => {
  it("removes the oldest files down to 80% of the cap and never the kept one", () => {
    const dir = mkdtempSync(join(workDir, "evict-"));
    const make = (name: string, bytes: number, ageSec: number) => {
      const path = join(dir, name);
      writeFileSync(path, Buffer.alloc(bytes));
      const at = new Date(Date.now() - ageSec * 1000);
      utimesSync(path, at, at);
      return path;
    };
    const oldest = make("a.mp4", 40, 300);
    const middle = make("b.mp4", 40, 200);
    const keep = make("c.mp4", 40, 400);
    const newest = make("d.mp4", 40, 10);
    // 总量 160，上限 100 → 目标 80：按 mtime 最旧优先，keep 虽然最旧也不删
    const removed = evictPreviewCache(dir, { maxBytes: 100, keep });
    expect(removed).toEqual([oldest, middle]);
    expect(evictPreviewCache(dir, { maxBytes: 100, keep })).toEqual([]);
    expect(removed).not.toContain(newest);
  });

  it("does nothing below the cap or when the directory is missing", () => {
    const dir = mkdtempSync(join(workDir, "small-"));
    writeFileSync(join(dir, "a.mp4"), Buffer.alloc(10));
    expect(evictPreviewCache(dir, { maxBytes: 100 })).toEqual([]);
    expect(evictPreviewCache(join(workDir, "missing"), { maxBytes: 1 })).toEqual([]);
  });
});
