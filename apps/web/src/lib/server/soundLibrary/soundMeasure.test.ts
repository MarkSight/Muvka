/**
 * 音效素材测量（D-414）：解析函数用固定日志文本断言；真实测量用 ffmpeg 现场合成的夹具
 * （正弦、带削波的方波、首部静音、循环点不连续），沿用 `ffmpegMixLoudness.test.ts` 的跳过做法。
 * 结果结构 `SoundMeasurement` 是 `soundAssetQa` 判定函数的入参。
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  measureSoundFile,
  parseAstatsOverall,
  parseEbur128Summary,
  parseSilenceEdges,
  parseSpectralStats,
} from "./soundMeasure";

describe("日志解析", () => {
  it("ebur128 Summary", () => {
    const log =
      "noise\n  Summary:\n\n  Integrated loudness:\n    I:         -27.9 LUFS\n    Threshold: -38.0 LUFS\n\n  Loudness range:\n    LRA:         1.5 LU\n\n  True peak:\n    Peak:       -3.2 dBFS\n";
    expect(parseEbur128Summary(log)).toEqual({
      integratedLufs: -27.9,
      loudnessRangeLu: 1.5,
      truePeakDb: -3.2,
    });
    expect(() => parseEbur128Summary("nothing")).toThrow("ebur128_unparsed");
  });

  it("astats Overall：Crest factor 线性比换算成 dB", () => {
    const log =
      "Channel: 1\nPeak level dB: -1\nOverall\nDC offset: 0.01\nPeak level dB: -6.0\nRMS level dB: -26.0\nCrest factor: 10.0\nPeak count: 3\n";
    const stats = parseAstatsOverall(log);
    expect(stats.samplePeakDb).toBe(-6);
    expect(stats.rmsDb).toBe(-26);
    expect(stats.crestFactorDb).toBeCloseTo(20, 5);
    expect(stats.dcOffset).toBe(0.01);
    expect(stats.peakCount).toBe(3);
  });

  it("silencedetect：首部与尾部静音", () => {
    const log = "silence_start: 0\nsilence_end: 0.3 | silence_duration: 0.3\nsilence_start: 1.5\n";
    expect(parseSilenceEdges(log, 2000)).toEqual({ leadingSilenceMs: 300, trailingSilenceMs: 500 });
    expect(parseSilenceEdges("", 2000)).toEqual({ leadingSilenceMs: 0, trailingSilenceMs: 0 });
  });

  it("aspectralstats：静音帧（质心 0）不计入均值", () => {
    const out =
      "lavfi.aspectralstats.1.centroid=0\nlavfi.aspectralstats.1.spread=0\nlavfi.aspectralstats.1.flatness=0\n" +
      "lavfi.aspectralstats.1.centroid=1000\nlavfi.aspectralstats.1.spread=200\nlavfi.aspectralstats.1.flatness=0.5\n" +
      "lavfi.aspectralstats.1.centroid=3000\nlavfi.aspectralstats.1.spread=400\nlavfi.aspectralstats.1.flatness=0.7\n";
    expect(parseSpectralStats(out)).toEqual({ centroidHz: 2000, spreadHz: 300, flatness: 0.6 });
  });
});

function hasFfmpeg(): boolean {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const dir = mkdtempSync(join(tmpdir(), "sound-measure-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function render(name: string, filter: string, seconds: number): string {
  const out = join(dir, name);
  execFileSync("ffmpeg", [
    "-hide_banner",
    "-v",
    "error",
    "-y",
    "-filter_complex",
    `${filter}[o]`,
    "-map",
    "[o]",
    "-t",
    String(seconds),
    "-ar",
    "48000",
    "-c:a",
    "pcm_s16le",
    out,
  ]);
  return out;
}

describe.skipIf(!hasFfmpeg())("真实 ffmpeg 测量", () => {
  it("1 kHz 正弦（峰值 -20 dBFS；sine 源默认幅度已是 -18 dB）：时长 / 采样率 / 质心 / 无削波", async () => {
    const file = render("sine.wav", "sine=f=1000:d=1,volume=-2dB", 1);
    const m = await measureSoundFile(file);
    expect(m.durationMs).toBeGreaterThan(990);
    expect(m.durationMs).toBeLessThan(1010);
    expect(m.sampleRateHz).toBe(48000);
    expect(m.channels).toBe(1);
    expect(m.samplePeakDb).toBeGreaterThan(-20.5);
    expect(m.samplePeakDb).toBeLessThan(-19.5);
    expect(m.spectralCentroidHz).toBeGreaterThan(900);
    expect(m.spectralCentroidHz).toBeLessThan(1100);
    expect(m.spectralFlatness).toBeLessThan(0.05);
    expect(m.clippedSamples).toBe(0);
    expect(m.loop).toBeNull();
  });

  it("满幅方波：触顶采样数 > 0", async () => {
    const file = render("clip.wav", "aevalsrc='sgn(sin(2*PI*200*t))':s=48000:d=1", 1);
    const m = await measureSoundFile(file);
    expect(m.samplePeakDb).toBeGreaterThanOrEqual(-0.01);
    expect(m.clippedSamples).toBeGreaterThan(0);
  });

  it("首部静音 300 ms 被量出", async () => {
    const file = render(
      "lead.wav",
      "sine=f=500:d=1,volume=-12dB,adelay=300,apad=whole_dur=1.3",
      1.3,
    );
    const m = await measureSoundFile(file);
    expect(m.leadingSilenceMs).toBeGreaterThan(250);
    expect(m.leadingSilenceMs).toBeLessThan(350);
  });

  it("循环点：连续的正弦接缝平滑；首尾频率 / 电平突变则接缝差大", async () => {
    const smooth = render("loop-ok.wav", "sine=f=400:d=2,volume=-20dB", 2);
    const jump = render(
      "loop-bad.wav",
      "sine=f=300:d=1,volume=-30dB[a];sine=f=2000:d=1,volume=-10dB[b];[a][b]concat=n=2:v=0:a=1",
      2,
    );
    const ok = await measureSoundFile(smooth, { loop: true });
    const bad = await measureSoundFile(jump, { loop: true });
    expect(ok.loop?.rmsDiffDb ?? 99).toBeLessThan(0.5);
    expect(ok.loop?.centroidDiffRatio ?? 1).toBeLessThan(0.05);
    expect(bad.loop?.rmsDiffDb ?? 0).toBeGreaterThan(10);
    expect(bad.loop?.centroidDiffRatio ?? 0).toBeGreaterThan(0.5);
  });
});
