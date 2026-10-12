/**
 * 音效素材入库校验的判定部分（D-414）：把 `measureSoundFile` 的测量结果判成 `passed` 或 `failed` 加错误码。
 *
 * 纯函数：只吃 `SoundMeasurement`，不跑 ffmpeg、不读文件；测量与规范化（48 kHz / 16-bit、按层响度归一）由调用方做，
 * 这里判的是规范化之后的结果。阈值都是自评初值，必须用真实素材校准，因此全部可注入。
 */

import type { SoundLoopMeasurement, SoundMeasurement } from "./soundMeasure";

export type SoundAssetLayer = "ambient" | "sfx" | "music";

/** 待判定素材：层、是否声明可循环，以及 `measureSoundFile` 的测量结果。 */
export interface SoundAssetInput {
  layer: SoundAssetLayer;
  loopable: boolean;
  /** D-415 类别 id；只用于集尾重音（`music.hook_sting`）的时长例外，其余判定不看它。 */
  category?: string;
  measurement: SoundMeasurement;
}

export type SoundAssetQaCode =
  | "format_mismatch"
  | "too_short"
  | "too_long"
  | "not_loopable"
  | "loudness_out_of_range"
  | "true_peak_too_high"
  | "clipping"
  | "dc_offset"
  | "leading_silence"
  | "loop_seam_discontinuous";

const STING_CATEGORY = "music.hook_sting";

export interface SoundAssetQaThresholds {
  sampleRateHz: number;
  durationMs: Record<SoundAssetLayer, { min: number; max: number | null }>;
  /** D-419 例外：集尾重音是 2～4 s 的短促配乐，不套 music 的 30 s 下限；只放宽时长，其余判定照常。 */
  stingDurationMs: { min: number; max: number };
  /** ambient / music 的参考综合响度（LUFS）及容差（LU）。 */
  referenceLufs: { ambient: number; music: number };
  lufsToleranceLu: number;
  /** sfx 以采样峰值归一到该值（dBFS，与 `soundNormalize` 一致），容差 dB。 */
  sfxReferencePeakDb: number;
  sfxPeakToleranceDb: number;
  maxTruePeakDb: number;
  maxClippedSamples: number;
  maxAbsDcOffset: number;
  maxSfxLeadingSilenceMs: number;
  loopRmsDiffDb: number;
  /** 循环两窗频谱质心相对差上限（较大者的比例，与测量结构一致）。 */
  loopCentroidRelDiff: number;
  loopSeamPeakJumpDb: number;
}

export const DEFAULT_SOUND_ASSET_QA_THRESHOLDS: SoundAssetQaThresholds = {
  sampleRateHz: 48_000,
  durationMs: {
    ambient: { min: 20_000, max: null },
    sfx: { min: 100, max: 8_000 },
    music: { min: 30_000, max: 180_000 },
  },
  stingDurationMs: { min: 2_000, max: 4_000 },
  referenceLufs: { ambient: -28, music: -20 },
  lufsToleranceLu: 3,
  sfxReferencePeakDb: -6,
  sfxPeakToleranceDb: 1.5,
  maxTruePeakDb: -1,
  maxClippedSamples: 0,
  maxAbsDcOffset: 0.01,
  maxSfxLeadingSilenceMs: 30,
  loopRmsDiffDb: 2,
  loopCentroidRelDiff: 0.15,
  loopSeamPeakJumpDb: 1,
};

export interface SoundAssetQaResult {
  state: "passed" | "failed";
  /** 按固定顺序列出全部不通过原因；`passed` 时为空。 */
  codes: SoundAssetQaCode[];
}

function loopSeamOk(loop: SoundLoopMeasurement, t: SoundAssetQaThresholds): boolean {
  return (
    loop.rmsDiffDb <= t.loopRmsDiffDb &&
    loop.centroidDiffRatio <= t.loopCentroidRelDiff &&
    loop.seamPeakJumpDb <= t.loopSeamPeakJumpDb
  );
}

export function judgeSoundAsset(
  input: SoundAssetInput,
  options: Partial<SoundAssetQaThresholds> = {},
): SoundAssetQaResult {
  const t = { ...DEFAULT_SOUND_ASSET_QA_THRESHOLDS, ...options };
  const { layer, loopable, measurement: m } = input;
  const codes: SoundAssetQaCode[] = [];

  if (m.sampleRateHz !== t.sampleRateHz || (layer === "sfx" && m.channels !== 1)) {
    codes.push("format_mismatch");
  }

  const range = input.category === STING_CATEGORY ? t.stingDurationMs : t.durationMs[layer];
  if (m.durationMs < range.min) codes.push("too_short");
  if (range.max !== null && m.durationMs > range.max) codes.push("too_long");

  if (layer === "ambient" && (!loopable || !m.loop)) codes.push("not_loopable");

  if (layer === "sfx") {
    if (Math.abs(m.samplePeakDb - t.sfxReferencePeakDb) > t.sfxPeakToleranceDb) {
      codes.push("loudness_out_of_range");
    }
  } else if (
    m.integratedLufs === null ||
    Math.abs(m.integratedLufs - t.referenceLufs[layer]) > t.lufsToleranceLu
  ) {
    codes.push("loudness_out_of_range");
  }
  if (m.truePeakDb > t.maxTruePeakDb) codes.push("true_peak_too_high");
  if (m.clippedSamples > t.maxClippedSamples) codes.push("clipping");
  if (Math.abs(m.dcOffset) > t.maxAbsDcOffset) codes.push("dc_offset");
  if (layer === "sfx" && m.leadingSilenceMs > t.maxSfxLeadingSilenceMs) {
    codes.push("leading_silence");
  }
  if (layer !== "sfx" && loopable && m.loop && !loopSeamOk(m.loop, t)) {
    codes.push("loop_seam_discontinuous");
  }
  return { state: codes.length === 0 ? "passed" : "failed", codes };
}
