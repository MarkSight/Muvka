import { describe, expect, it } from "vitest";
import { type SoundAssetInput, judgeSoundAsset } from "./soundAssetQa";
import type { SoundLoopMeasurement, SoundMeasurement } from "./soundMeasure";

const loop: SoundLoopMeasurement = {
  windowMs: 200,
  rmsDiffDb: 0.5,
  centroidDiffRatio: 0.05,
  seamPeakJumpDb: 0.2,
};
const baseMeasurement: SoundMeasurement = {
  durationMs: 30_000,
  sampleRateHz: 48_000,
  channels: 2,
  codec: "pcm_s16le",
  integratedLufs: -28,
  loudnessRangeLu: 3,
  truePeakDb: -3,
  samplePeakDb: -3.5,
  rmsDb: -30,
  crestFactorDb: 20,
  dcOffset: 0,
  clippedSamples: 0,
  leadingSilenceMs: 0,
  trailingSilenceMs: 0,
  spectralCentroidHz: 1000,
  spectralSpreadHz: 500,
  spectralFlatness: 0.5,
  loop,
};

function make(
  layer: SoundAssetInput["layer"],
  patch: Partial<SoundMeasurement> = {},
  loopable = layer !== "sfx",
): SoundAssetInput {
  const defaults: Partial<SoundMeasurement> =
    layer === "sfx"
      ? {
          durationMs: 800,
          channels: 1,
          integratedLufs: null,
          samplePeakDb: -6,
          truePeakDb: -5.5,
          leadingSilenceMs: 10,
          loop: null,
        }
      : layer === "music"
        ? { durationMs: 60_000, integratedLufs: -20 }
        : {};
  return { layer, loopable, measurement: { ...baseMeasurement, ...defaults, ...patch } };
}

describe("judgeSoundAsset（D-414 判定部分）", () => {
  it("合格的 ambient / sfx / music 通过且没有错误码", () => {
    for (const layer of ["ambient", "sfx", "music"] as const) {
      const r = judgeSoundAsset(make(layer));
      expect(r.codes, layer).toEqual([]);
      expect(r.state).toBe("passed");
    }
  });

  it("D-419 例外：集尾重音（music.hook_sting）2～4 s 合格，其余 music 仍要求 30 s 以上", () => {
    const sting = { ...make("music", { durationMs: 3_000 }), category: "music.hook_sting" };

    expect(judgeSoundAsset(sting).codes).toEqual([]);
    expect(judgeSoundAsset({ ...sting, category: "music.suspense" }).codes).toContain("too_short");
    expect(judgeSoundAsset(make("music", { durationMs: 3_000 })).codes).toContain("too_short");
    // 例外只放宽时长：太短 / 太长的重音仍然不合格。
    expect(
      judgeSoundAsset({ ...sting, measurement: { ...sting.measurement, durationMs: 1_000 } }).codes,
    ).toContain("too_short");
    expect(
      judgeSoundAsset({ ...sting, measurement: { ...sting.measurement, durationMs: 9_000 } }).codes,
    ).toContain("too_long");
  });

  it("B-414-loop-seam：首尾电平差 8 dB 的 ambient 判 loop_seam_discontinuous", () => {
    const r = judgeSoundAsset(make("ambient", { loop: { ...loop, rmsDiffDb: 8 } }));
    expect(r.state).toBe("failed");
    expect(r.codes).toEqual(["loop_seam_discontinuous"]);
  });

  it("循环缝：质心差超过 15% 或拼接段峰值跳变都判不连续；2 dB 内且质心近则通过", () => {
    expect(
      judgeSoundAsset(make("ambient", { loop: { ...loop, centroidDiffRatio: 0.3 } })).codes,
    ).toContain("loop_seam_discontinuous");
    expect(
      judgeSoundAsset(make("ambient", { loop: { ...loop, seamPeakJumpDb: 3 } })).codes,
    ).toContain("loop_seam_discontinuous");
    expect(judgeSoundAsset(make("ambient", { loop: { ...loop, rmsDiffDb: 1.9 } })).codes).toEqual(
      [],
    );
  });

  it("B-414-clip：存在削波样本判 clipping；阈值可放宽", () => {
    expect(judgeSoundAsset(make("sfx", { clippedSamples: 120 })).codes).toEqual(["clipping"]);
    expect(
      judgeSoundAsset(make("sfx", { clippedSamples: 3 }), { maxClippedSamples: 5 }).codes,
    ).toEqual([]);
  });

  it("dc_offset：直流偏移绝对值超限", () => {
    expect(judgeSoundAsset(make("sfx", { dcOffset: -0.05 })).codes).toEqual(["dc_offset"]);
  });

  it("B-414-sfx-lead：sfx 首部静音超过 30 ms 判 leading_silence，恰好 30 ms 通过", () => {
    expect(judgeSoundAsset(make("sfx", { leadingSilenceMs: 300 })).codes).toEqual([
      "leading_silence",
    ]);
    expect(judgeSoundAsset(make("sfx", { leadingSilenceMs: 30 })).codes).toEqual([]);
  });

  it("ambient / music 不检查首部静音", () => {
    expect(judgeSoundAsset(make("ambient", { leadingSilenceMs: 500 })).codes).toEqual([]);
  });

  it("时长：ambient ≥ 20 s、sfx 0.1～8 s、music 30～180 s", () => {
    expect(judgeSoundAsset(make("ambient", { durationMs: 10_000 })).codes).toContain("too_short");
    expect(judgeSoundAsset(make("sfx", { durationMs: 50 })).codes).toContain("too_short");
    expect(judgeSoundAsset(make("sfx", { durationMs: 9_000 })).codes).toContain("too_long");
    expect(judgeSoundAsset(make("music", { durationMs: 20_000 })).codes).toContain("too_short");
    expect(judgeSoundAsset(make("music", { durationMs: 200_000 })).codes).toContain("too_long");
    expect(judgeSoundAsset(make("sfx", { durationMs: 100 })).codes).toEqual([]);
    expect(judgeSoundAsset(make("sfx", { durationMs: 8_000 })).codes).toEqual([]);
  });

  it("ambient 必须声明 loopable 且有循环点测量", () => {
    expect(judgeSoundAsset(make("ambient", {}, false)).codes).toContain("not_loopable");
    expect(judgeSoundAsset(make("ambient", { loop: null })).codes).toContain("not_loopable");
  });

  it("music 不可循环时不查循环缝，可循环时查", () => {
    const bad = { loop: { ...loop, rmsDiffDb: 9 } };
    expect(judgeSoundAsset(make("music", bad, false)).codes).toEqual([]);
    expect(judgeSoundAsset(make("music", bad)).codes).toEqual(["loop_seam_discontinuous"]);
  });

  it("loudness_out_of_range：ambient −28 / music −20 LUFS 容差 3 LU，sfx 以采样峰值 −6 dBFS 为准", () => {
    expect(judgeSoundAsset(make("ambient", { integratedLufs: -20 })).codes).toEqual([
      "loudness_out_of_range",
    ]);
    expect(judgeSoundAsset(make("ambient", { integratedLufs: null })).codes).toEqual([
      "loudness_out_of_range",
    ]);
    expect(judgeSoundAsset(make("music", { integratedLufs: -27 })).codes).toEqual([
      "loudness_out_of_range",
    ]);
    expect(judgeSoundAsset(make("sfx", { samplePeakDb: -2, truePeakDb: -1.5 })).codes).toEqual([
      "loudness_out_of_range",
    ]);
    expect(judgeSoundAsset(make("sfx", { samplePeakDb: -7 })).codes).toEqual([]);
  });

  it("true_peak_too_high：真峰值高于 −1.0 dBTP", () => {
    expect(judgeSoundAsset(make("ambient", { truePeakDb: -0.5 })).codes).toContain(
      "true_peak_too_high",
    );
  });

  it("sfx 必须单声道，所有层必须 48 kHz，否则 format_mismatch；ambient 单声道允许", () => {
    expect(judgeSoundAsset(make("sfx", { channels: 2 })).codes).toEqual(["format_mismatch"]);
    expect(judgeSoundAsset(make("ambient", { sampleRateHz: 44_100 })).codes).toEqual([
      "format_mismatch",
    ]);
    expect(judgeSoundAsset(make("ambient", { channels: 1 })).codes).toEqual([]);
  });

  it("多个问题同时出现时错误码按固定顺序全部列出", () => {
    const r = judgeSoundAsset(
      make("sfx", { clippedSamples: 9, dcOffset: 0.2, leadingSilenceMs: 500 }),
    );
    expect(r.codes).toEqual(["clipping", "dc_offset", "leading_silence"]);
  });
});
