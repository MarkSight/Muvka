/**
 * 音频波形峰值：服务端从媒体解码并分桶缓存，前端只按数组绘制（设计 D-1216）。
 *
 * 数据通道：候选音频文件 → `decodeMonoPcm16`（8 kHz 单声道 16-bit）→ {@link computeWaveformPeaks}
 * → `dataPath("cache", "audio-peaks", sha256(filePath)-<桶数>.json)`。候选文件不可变，缓存永久有效；
 * 缓存是可再生的派生物，不是业务数据，原子写（临时名 + rename）。
 * 约束：进程内同时解码不超过 2 个，防止大量候选同时请求压满 CPU；单次解码 30 秒超时，
 * 输入超过 `AUDIO_EDIT_MAX_SOURCE_MS` 抛 `audio_too_long`；失败对外只给稳定错误码，不透内部错误文本。
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dataPath, resolveDataPath } from "@muvka/db";
import { AUDIO_EDIT_MAX_SOURCE_MS } from "@muvka/shared";
import { AudioTooLongError, decodeMonoPcm16 } from "./ffmpeg";

/** 请求桶数向上取到的固定档位。 */
export const PEAK_BUCKET_TIERS = [256, 512, 1024, 2048, 4096] as const;
/** 请求没给或非法时用的档位。 */
const DEFAULT_PEAK_BUCKETS = 1024;
/** 解码采样率，单位 Hz；波形只需轮廓，8 kHz 足够。 */
const PEAK_SAMPLE_RATE_HZ = 8000;
/** 单次解码超时，单位 ms。 */
const PEAK_DECODE_TIMEOUT_MS = 30_000;
/** 进程内同时解码的上限。 */
const MAX_CONCURRENT_DECODES = 2;
/** 解码字节上限：最长允许时长的 16-bit PCM，外加一点余量。 */
const MAX_DECODE_BYTES = (AUDIO_EDIT_MAX_SOURCE_MS / 1000) * PEAK_SAMPLE_RATE_HZ * 2 + 16_000;

export class AudioPeaksError extends Error {
  constructor(readonly code: "audio_too_long" | "peaks_unavailable") {
    super(code);
    this.name = "AudioPeaksError";
  }
}

export interface AudioPeaks {
  durationMs: number;
  buckets: number;
  /** 每桶 `[min, max]` 交错，量化到 -127～127，长度 `buckets × 2`。 */
  peaks: number[];
}

/** 请求值向上取档；超过最大档取最大档；非法或缺省取默认档。 */
export function peakBucketTier(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested) || requested <= 0) {
    return DEFAULT_PEAK_BUCKETS;
  }
  return PEAK_BUCKET_TIERS.find((tier) => tier >= requested) ?? PEAK_BUCKET_TIERS[4];
}

/** 分桶时「还没有样本」的哨兵：比任何 16-bit 样本更大 / 更小。 */
const EMPTY_MIN = 32768;
const EMPTY_MAX = -32769;

/** 把 16-bit 样本量化到 -127～127。 */
function quantize(sample: number): number {
  return Math.max(-127, Math.min(127, Math.round((sample / 32768) * 127)));
}

/**
 * 把 PCM 分成 `buckets` 个等宽桶，每桶取 `[min, max]` 交错写入；空桶（样本少于桶数）与空输入为 0。
 * 样本 `i` 属于第 `floor(i × buckets / n)` 桶。
 */
export function computeWaveformPeaks(pcm: Int16Array, buckets: number): Int8Array {
  const out = new Int8Array(buckets * 2);
  const n = pcm.length;
  if (n === 0) return out;
  // 哨兵必须落在 Int32 范围内且越出 16-bit 样本的取值域。
  const mins = new Int32Array(buckets).fill(EMPTY_MIN);
  const maxs = new Int32Array(buckets).fill(EMPTY_MAX);
  for (let i = 0; i < n; i++) {
    const bucket = Math.min(buckets - 1, Math.floor((i * buckets) / n));
    const sample = pcm[i] as number;
    if (sample < (mins[bucket] as number)) mins[bucket] = sample;
    if (sample > (maxs[bucket] as number)) maxs[bucket] = sample;
  }
  for (let bucket = 0; bucket < buckets; bucket++) {
    if ((maxs[bucket] as number) === EMPTY_MAX) continue;
    out[bucket * 2] = quantize(mins[bucket] as number);
    out[bucket * 2 + 1] = quantize(maxs[bucket] as number);
  }
  return out;
}

let active = 0;
const waiting: Array<() => void> = [];

/** 进程内信号量：同时进行的解码不超过 {@link MAX_CONCURRENT_DECODES}。 */
async function withDecodeSlot<T>(run: () => Promise<T>): Promise<T> {
  if (active >= MAX_CONCURRENT_DECODES) {
    await new Promise<void>((resolve) => waiting.push(resolve));
  } else {
    active++;
  }
  try {
    return await run();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}

function cachePath(filePath: string, buckets: number): string {
  const key = createHash("sha256").update(filePath).digest("hex");
  return dataPath("cache", "audio-peaks", `${key}-${buckets}.json`);
}

function readCache(path: string): AudioPeaks | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<AudioPeaks>;
    if (
      typeof parsed.durationMs === "number" &&
      typeof parsed.buckets === "number" &&
      Array.isArray(parsed.peaks)
    ) {
      return parsed as AudioPeaks;
    }
  } catch {
    // 缓存损坏当作没有，重新解码覆盖。
  }
  return null;
}

/**
 * 取一个音频文件（data ref）的波形峰值：命中缓存直接返回，否则解码、分桶、写缓存。
 * `deps.decode` 只给测试注入；默认是本地媒体处理封装的解码。
 *
 * @throws {AudioPeaksError} `audio_too_long` 音频超过剪辑支持的最长时长；`peaks_unavailable` 解码失败或超时。
 */
export async function getAudioPeaks(
  input: { filePath: string; buckets?: number },
  deps: { decode?: typeof decodeMonoPcm16 } = {},
): Promise<AudioPeaks> {
  const buckets = peakBucketTier(input.buckets);
  const path = cachePath(input.filePath, buckets);
  const cached = readCache(path);
  if (cached) return cached;
  const decode = deps.decode ?? decodeMonoPcm16;
  let pcm: Int16Array;
  try {
    pcm = await withDecodeSlot(() =>
      decode(resolveDataPath(input.filePath), {
        sampleRateHz: PEAK_SAMPLE_RATE_HZ,
        maxBytes: MAX_DECODE_BYTES,
        timeoutMs: PEAK_DECODE_TIMEOUT_MS,
      }),
    );
  } catch (error) {
    throw new AudioPeaksError(
      error instanceof AudioTooLongError ? "audio_too_long" : "peaks_unavailable",
    );
  }
  const result: AudioPeaks = {
    durationMs: Math.round((pcm.length / PEAK_SAMPLE_RATE_HZ) * 1000),
    buckets,
    peaks: Array.from(computeWaveformPeaks(pcm, buckets)),
  };
  writeCache(path, result);
  return result;
}

/** 原子写缓存；写失败不影响本次返回（下次请求重新解码）。 */
function writeCache(path: string, value: AudioPeaks): void {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    mkdirSync(dataPath("cache", "audio-peaks"), { recursive: true });
    writeFileSync(temporary, JSON.stringify(value), "utf8");
    renameSync(temporary, path);
  } catch {
    rmSync(temporary, { force: true });
  }
}
