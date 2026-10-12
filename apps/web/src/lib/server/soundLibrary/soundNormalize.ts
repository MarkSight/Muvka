/**
 * 音效素材入库规范化（D-414）：按层把素材拉到参考电平，让同层素材可互换；最终混音电平仍由
 * `AudioMixLayers` 的层增益决定。
 *
 * 流程：渲染 / 上传 → `measureSoundFile` → {@link computeNormalizeGainDb} 求增益 →
 * {@link buildNormalizeFfmpegArgs} 渲染规范化文件 → 再测一次交 `soundAssetQa` 判定。
 * 参考电平（设计稿自评初值）：ambient -28 LUFS、music -20 LUFS、sfx 采样峰值 -6 dBFS；
 * 真峰值上限 -1.0 dBTP，由规范化尾部的限幅器兜底。
 */
import type { SoundMeasurement } from "./soundMeasure";

export type SoundLayer = "ambient" | "sfx" | "music";

export const SOUND_LEVEL_TARGETS = {
  ambientLufs: -28,
  musicLufs: -20,
  sfxPeakDb: -6,
} as const;

/** 真峰值上限，dBTP。 */
export const SOUND_TRUE_PEAK_CEILING_DB = -1.0;

/** 单次增益的绝对上限，dB；超出说明素材本身有问题（近乎静音），宁可让入库校验去拒绝它。 */
const MAX_GAIN_DB = 40;

/** 求把素材拉到本层参考电平所需的增益（dB）；整体响度不可测（静音）时返回 0。 */
export function computeNormalizeGainDb(layer: SoundLayer, measurement: SoundMeasurement): number {
  let gain: number;
  if (layer === "sfx") {
    // 音效很短，积分响度窗口（400 ms）不可靠，按采样峰值对齐。
    gain = SOUND_LEVEL_TARGETS.sfxPeakDb - measurement.samplePeakDb;
  } else if (measurement.integratedLufs === null) {
    return 0;
  } else {
    const target =
      layer === "ambient" ? SOUND_LEVEL_TARGETS.ambientLufs : SOUND_LEVEL_TARGETS.musicLufs;
    gain = target - measurement.integratedLufs;
  }
  if (!Number.isFinite(gain)) return 0;
  return Math.max(-MAX_GAIN_DB, Math.min(MAX_GAIN_DB, gain));
}

/**
 * 规范化的 ffmpeg 参数：`volume` 施加增益；`alimiter` 把采样峰值压在 -1.5 dBFS 以下
 * （10^(-1.5/20)=0.841），给真峰值 -1.0 dBTP 留余量；输出统一 48 kHz / 16-bit wav，声道数保持。
 */
export function buildNormalizeFfmpegArgs(
  inputPath: string,
  outputPath: string,
  gainDb: number,
): string[] {
  if (!Number.isFinite(gainDb)) throw new Error("sound_gain_db_invalid");
  return [
    "-y",
    "-i",
    inputPath,
    "-af",
    `volume=${gainDb.toFixed(3)}dB,alimiter=limit=0.841:level=disabled:attack=5:release=50`,
    "-ar",
    "48000",
    "-c:a",
    "pcm_s16le",
    outputPath,
  ];
}
