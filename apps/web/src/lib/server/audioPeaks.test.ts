/**
 * 音频波形峰值（D-1216）：分桶与量化、档位向上取整、空输入零桶；缓存命中不再解码，
 * 进程内同时解码不超过 2 个，超长与解码失败映射成稳定错误码。
 *
 * Data Root 只建在 `CALLIOPE_TEMP_ROOT` 或 R: 下；解码用注入的假实现，不依赖本地媒体处理。
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { afterAll, describe, expect, it, vi } from "vitest";

const isolated = await vi.hoisted(async () => {
  const { mkdirSync, mkdtempSync } = await import("node:fs");
  const { join } = await import("node:path");
  const previous = process.env.MUVKA_DATA_DIR;
  const base = process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude/MarkArtLand/audio-peaks-test";
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, "root-"));
  process.env.MUVKA_DATA_DIR = root;
  return { previous, root };
});

const { rmSync } = await import("node:fs");
const { join } = await import("node:path");
const { AudioTooLongError } = await import("./ffmpeg");
const { PEAK_BUCKET_TIERS, AudioPeaksError, computeWaveformPeaks, getAudioPeaks, peakBucketTier } =
  await import("./audioPeaks");

afterAll(() => {
  if (isolated.previous === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = isolated.previous;
  rmSync(isolated.root, { recursive: true, force: true });
});

describe("computeWaveformPeaks", () => {
  it("每桶 [min, max] 交错，量化到 -127～127", () => {
    // 4 个样本分 2 桶：[-32768, 0] 与 [16384, 32767]。
    const peaks = computeWaveformPeaks(Int16Array.from([-32768, 0, 16384, 32767]), 2);
    expect(Array.from(peaks)).toEqual([-127, 0, 64, 127]);
    expect(peaks).toBeInstanceOf(Int8Array);
  });

  it("空输入返回全零桶；样本少于桶数时空桶为 0", () => {
    expect(Array.from(computeWaveformPeaks(new Int16Array(0), 4))).toEqual([
      0, 0, 0, 0, 0, 0, 0, 0,
    ]);
    const sparse = computeWaveformPeaks(Int16Array.from([32767]), 4);
    expect(sparse).toHaveLength(8);
    expect(Array.from(sparse).filter((value) => value !== 0)).toEqual([127, 127]);
  });

  it("单桶内正负峰值都保留", () => {
    const peaks = computeWaveformPeaks(Int16Array.from([100, -200, 300, -400]), 1);
    expect(peaks[0]).toBe(Math.round((-400 / 32768) * 127));
    expect(peaks[1]).toBe(Math.round((300 / 32768) * 127));
  });
});

describe("peakBucketTier", () => {
  it("请求值向上取到固定档位；超过最大档取最大档；非法值取默认档", () => {
    expect(PEAK_BUCKET_TIERS).toEqual([256, 512, 1024, 2048, 4096]);
    expect(peakBucketTier(1)).toBe(256);
    expect(peakBucketTier(256)).toBe(256);
    expect(peakBucketTier(257)).toBe(512);
    expect(peakBucketTier(1500)).toBe(2048);
    expect(peakBucketTier(99999)).toBe(4096);
    expect(peakBucketTier(Number.NaN)).toBe(1024);
    expect(peakBucketTier(-5)).toBe(1024);
    expect(peakBucketTier(undefined)).toBe(1024);
  });
});

describe("getAudioPeaks", () => {
  const samples = (n: number) => Int16Array.from({ length: n }, (_, i) => (i % 2 ? 1000 : -1000));

  it("解码一次后写永久缓存，命中缓存不再解码；时长按 8 kHz 取整", async () => {
    const decode = vi.fn(async () => samples(8000));
    const first = await getAudioPeaks(
      { filePath: "storage/audio/a.wav", buckets: 256 },
      { decode },
    );
    expect(first.durationMs).toBe(1000);
    expect(first.buckets).toBe(256);
    expect(first.peaks).toHaveLength(512);
    expect(decode).toHaveBeenCalledTimes(1);
    expect(decode).toHaveBeenCalledWith(
      expect.stringContaining("a.wav"),
      expect.objectContaining({ sampleRateHz: 8000, timeoutMs: 30_000 }),
    );

    const second = await getAudioPeaks(
      { filePath: "storage/audio/a.wav", buckets: 256 },
      { decode },
    );
    expect(second).toEqual(first);
    expect(decode).toHaveBeenCalledTimes(1);
    // 不同档位是另一份缓存。
    await getAudioPeaks({ filePath: "storage/audio/a.wav", buckets: 512 }, { decode });
    expect(decode).toHaveBeenCalledTimes(2);

    const cacheDir = join(isolated.root, "cache", "audio-peaks");
    expect(existsSync(cacheDir)).toBe(true);
    const cached = JSON.parse(
      readFileSync(join(cacheDir, `${cacheFileFor("storage/audio/a.wav", 256)}`), "utf8"),
    );
    expect(cached.durationMs).toBe(1000);
  });

  it("超长音频 audio_too_long；解码失败 peaks_unavailable；失败不写缓存", async () => {
    const tooLong = vi.fn(async () => {
      throw new AudioTooLongError();
    });
    await expect(
      getAudioPeaks({ filePath: "storage/audio/long.wav", buckets: 256 }, { decode: tooLong }),
    ).rejects.toMatchObject({ code: "audio_too_long" });
    const broken = vi.fn(async () => {
      throw new Error("ffmpeg exploded");
    });
    const error = await getAudioPeaks(
      { filePath: "storage/audio/broken.wav", buckets: 256 },
      { decode: broken },
    ).catch((e) => e);
    expect(error).toBeInstanceOf(AudioPeaksError);
    expect(error.code).toBe("peaks_unavailable");
    expect(error.message).not.toContain("ffmpeg exploded");
    await getAudioPeaks(
      { filePath: "storage/audio/broken.wav", buckets: 256 },
      { decode: broken },
    ).catch(() => {});
    expect(broken).toHaveBeenCalledTimes(2);
  });

  it("进程内同时解码不超过 2 个", async () => {
    let active = 0;
    let peak = 0;
    const decode = vi.fn(async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active--;
      return samples(800);
    });
    await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        getAudioPeaks({ filePath: `storage/audio/c${i}.wav`, buckets: 256 }, { decode }),
      ),
    );
    expect(decode).toHaveBeenCalledTimes(6);
    expect(peak).toBe(2);
  });
});

function cacheFileFor(filePath: string, buckets: number): string {
  // 与实现约定一致：sha256(filePath) + "-" + buckets + ".json"。
  return `${createHash("sha256").update(filePath).digest("hex")}-${buckets}.json`;
}
