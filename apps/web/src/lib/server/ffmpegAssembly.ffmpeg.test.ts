/**
 * 成片装配参数的真实 ffmpeg 实跑（D-501 / D-504 / D-508 / D-511）：每个新参数构造跑一遍，用 ffprobe / ebur128 断言。
 * 没有本机 ffmpeg / ffprobe 时整组跳过（纯参数断言在 `ffmpegAssembly.test.ts`，不跳过）。
 * 夹具全部现场合成（testsrc2 / sine），不提交二进制。
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  buildCompositeFfmpegArgs,
  buildSeriesCompilationFfmpegArgs,
  buildTrackMasterFfmpegArgs,
  computeSeriesGainDb,
  seriesEpisodeOffsetsMs,
} from "./ffmpeg";
import { parseEbur128Summary } from "./soundLibrary/soundMeasure";

function hasFfmpeg(): boolean {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const dir = mkdtempSync(join(tmpdir(), "assembly-ffmpeg-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const ffmpeg = (args: string[]) =>
  execFileSync("ffmpeg", ["-hide_banner", "-v", "error", "-y", ...args], { stdio: "pipe" });

interface ProbeStream {
  codec_type: string;
  codec_name: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  sample_aspect_ratio?: string;
  sample_rate?: string;
  channels?: number;
  tags?: { language?: string };
}

function probe(file: string): { streams: ProbeStream[]; duration: number } {
  const out = execFileSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "stream:format=duration", "-of", "json", file],
    { encoding: "utf8" },
  );
  const parsed = JSON.parse(out) as { streams: ProbeStream[]; format: { duration: string } };
  return { streams: parsed.streams, duration: Number(parsed.format.duration) };
}

function loudness(file: string, filter = ""): { lufs: number | null; truePeak: number } {
  const result = spawnSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-nostats",
      "-i",
      file,
      "-af",
      `${filter}ebur128=peak=true`,
      "-f",
      "null",
      "-",
    ],
    { encoding: "utf8" },
  );
  const parsed = parseEbur128Summary(result.stderr);
  return { lufs: parsed.integratedLufs, truePeak: parsed.truePeakDb };
}

function meanVolumeDb(file: string, start: number, length: number): number {
  const result = spawnSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-nostats",
      "-i",
      file,
      "-af",
      `atrim=start=${start}:duration=${length},volumedetect`,
      "-f",
      "null",
      "-",
    ],
    { encoding: "utf8" },
  );
  const mean = /mean_volume:\s+(-?[\d.]+|-inf) dB/.exec(result.stderr)?.[1];
  if (mean === undefined) throw new Error("volumedetect_unparsed");
  return mean === "-inf" ? Number.NEGATIVE_INFINITY : Number(mean);
}

const SIZE_W = 270;
const SIZE_H = 480;

describe.skipIf(!hasFfmpeg())("成片装配参数（真实 ffmpeg + ffprobe）", () => {
  it("B-501 轨成片：768×1344 / 25 fps / 带 sine 音轨 → 画框精确、24 fps、SAR 1、无音轨", () => {
    const source = join(dir, "src.mp4");
    ffmpeg([
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=768x1344:r=25:d=2",
      "-f",
      "lavfi",
      "-i",
      "sine=f=440:d=2",
      "-c:v",
      "libx264",
      "-c:a",
      "aac",
      "-shortest",
      source,
    ]);
    const out = join(dir, "master-portrait.mp4");
    ffmpeg(
      buildTrackMasterFfmpegArgs({
        sourcePath: source,
        outputPath: out,
        frame: { width: 1080, height: 1920 },
        source: { width: 768, height: 1344 },
      }),
    );
    const info = probe(out);
    const video = info.streams.find((s) => s.codec_type === "video");
    expect(video).toMatchObject({ codec_name: "h264", width: 1080, height: 1920 });
    expect(video?.r_frame_rate).toBe("24/1");
    expect(video?.sample_aspect_ratio).toBe("1:1");
    expect(info.streams.some((s) => s.codec_type === "audio")).toBe(false);
    expect(info.duration).toBeGreaterThan(1.9);
    expect(info.duration).toBeLessThan(2.2);
  });

  it("B-501 横屏轨成片：480×270 → 1920×1080（放大），24 fps", () => {
    const source = join(dir, "src-land.mp4");
    ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=480x270:r=30:d=1", "-c:v", "libx264", source]);
    const out = join(dir, "master-land.mp4");
    ffmpeg(
      buildTrackMasterFfmpegArgs({
        sourcePath: source,
        outputPath: out,
        frame: { width: 1920, height: 1080 },
        source: { width: 480, height: 270 },
      }),
    );
    const video = probe(out).streams.find((s) => s.codec_type === "video");
    expect(video).toMatchObject({ width: 1920, height: 1080, r_frame_rate: "24/1" });
  });

  it("B-508 合片：裁剪 + 软字幕 mov_text 内封 + aac 48 kHz 立体声；时长 = 裁后各段之和", () => {
    const a = join(dir, "a.mp4");
    const b = join(dir, "b.mp4");
    for (const file of [a, b]) {
      ffmpeg([
        "-f",
        "lavfi",
        "-i",
        `testsrc2=s=${SIZE_W}x${SIZE_H}:r=24:d=3`,
        "-an",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        file,
      ]);
    }
    const srt = join(dir, "cues.srt");
    writeFileSync(srt, "1\n00:00:00,300 --> 00:00:01,500\n你来了。\n", "utf8");
    const out = join(dir, "composite.mp4");
    ffmpeg(
      buildCompositeFfmpegArgs({
        segments: [
          { path: a, kind: "cg", hasAudio: false, durationSec: 3, trimInMs: 500, trimOutMs: 2500 },
          { path: b, kind: "cg", hasAudio: false, durationSec: 3, trimInMs: 0, trimOutMs: 1500 },
        ],
        subtitle: { path: srt, language: "zho" },
        outputPath: out,
      }),
    );
    const info = probe(out);
    expect(info.duration).toBeGreaterThan(3.4);
    expect(info.duration).toBeLessThan(3.7);
    const sub = info.streams.find((s) => s.codec_type === "subtitle");
    expect(sub?.codec_name).toBe("mov_text");
    expect(sub?.tags?.language).toBe("zho");
    const audio = info.streams.find((s) => s.codec_type === "audio");
    expect(audio).toMatchObject({ codec_name: "aac", sample_rate: "48000", channels: 2 });
    expect(info.streams.find((s) => s.codec_type === "video")).toMatchObject({
      width: SIZE_W,
      height: SIZE_H,
    });
  });

  it("B-508 不传字幕：没有字幕流", () => {
    const a = join(dir, "a.mp4");
    const out = join(dir, "composite-nosub.mp4");
    ffmpeg(
      buildCompositeFfmpegArgs({
        segments: [
          { path: a, kind: "cg", hasAudio: false, durationSec: 1, trimInMs: 0, trimOutMs: 1000 },
        ],
        outputPath: out,
      }),
    );
    expect(probe(out).streams.some((s) => s.codec_type === "subtitle")).toBe(false);
  });

  it("B-508-silent：没有任何 stem 的纯静音集成片保持静音，不被 loudnorm 放成噪声", () => {
    const a = join(dir, "a.mp4");
    const out = join(dir, "composite-silent.mp4");
    ffmpeg(
      buildCompositeFfmpegArgs({
        segments: [
          { path: a, kind: "cg", hasAudio: false, durationSec: 2, trimInMs: 0, trimOutMs: 2000 },
        ],
        outputPath: out,
      }),
    );
    const measured = loudness(out);
    // 近静音：积分响度要么测不出（null），要么远低于 -40 LUFS；真峰值不超过 -1 dBTP。
    expect(measured.lufs ?? -70).toBeLessThan(-40);
    expect(measured.truePeak).toBeLessThanOrEqual(-1);
  });

  it("B-511 合集：3 集 → 时长 = Σ + 2×0.5 s 黑场；黑场静音；集边界淡出 / 淡入；24 fps；响度不被二次归一", () => {
    // 每集 3 s，音频先归一到约 -14 LUFS（模拟集成片），再拼合集
    const episodes = [1, 2, 3].map((n) => {
      const file = join(dir, `ep${n}.mp4`);
      ffmpeg([
        "-f",
        "lavfi",
        "-i",
        `testsrc2=s=${SIZE_W}x${SIZE_H}:r=24:d=3`,
        "-f",
        "lavfi",
        "-i",
        `sine=f=${300 + n * 100}:d=3`,
        "-filter_complex",
        "[1:a]volume=0.9,loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000,aformat=channel_layouts=stereo[a]",
        "-map",
        "0:v",
        "-map",
        "[a]",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-t",
        "3",
        file,
      ]);
      return { path: file, durationSec: probe(file).duration };
    });
    const srt = join(dir, "all.srt");
    writeFileSync(srt, "1\n00:00:00,300 --> 00:00:01,000\nx\n", "utf8");
    const out = join(dir, "series.mp4");
    ffmpeg(
      buildSeriesCompilationFfmpegArgs({
        episodes,
        frame: { width: SIZE_W, height: SIZE_H },
        outputPath: out,
        subtitle: { path: srt, language: "eng" },
      }),
    );
    const info = probe(out);
    const total = episodes.reduce((sum, e) => sum + e.durationSec, 0) + 2 * 0.5;
    expect(Math.abs(info.duration - total)).toBeLessThan(0.15);
    const video = info.streams.find((s) => s.codec_type === "video");
    expect(video).toMatchObject({ width: SIZE_W, height: SIZE_H, r_frame_rate: "24/1" });
    expect(info.streams.find((s) => s.codec_type === "audio")).toMatchObject({
      codec_name: "aac",
      sample_rate: "48000",
      channels: 2,
    });
    expect(info.streams.find((s) => s.codec_type === "subtitle")?.codec_name).toBe("mov_text");

    // 第一个黑场窗口 [ep1 结束, +0.5 s)：静音；紧邻前一刻（淡出末段）远小于集中段
    const gapStart = episodes[0]?.durationSec ?? 3;
    expect(meanVolumeDb(out, gapStart + 0.05, 0.4)).toBeLessThan(-60);
    const middle = meanVolumeDb(out, 1.0, 0.5);
    const fadeTail = meanVolumeDb(out, gapStart - 0.05, 0.05);
    expect(fadeTail).toBeLessThan(middle - 10);
    // 第二集首 0.05 s 淡入起步，远小于其中段
    const secondStart = gapStart + 0.5;
    expect(meanVolumeDb(out, secondStart, 0.05)).toBeLessThan(
      meanVolumeDb(out, secondStart + 1, 0.5) - 10,
    );

    // 整体响度：没有第二次 loudnorm，仍在 -14 ± 1.5 LUFS（淡入淡出与黑场只轻微拉低）
    const total_ = loudness(out);
    expect(total_.lufs ?? -99).toBeGreaterThan(-15.5);
    expect(total_.lufs ?? 0).toBeLessThan(-12.5);
    expect(total_.truePeak).toBeLessThanOrEqual(-1.0);
  });

  it("B-511 静态增益：偏低的合集补一次 volume 后回到容差内", () => {
    const quiet = join(dir, "ep-quiet.mp4");
    ffmpeg([
      "-f",
      "lavfi",
      "-i",
      `testsrc2=s=${SIZE_W}x${SIZE_H}:r=24:d=3`,
      "-f",
      "lavfi",
      "-i",
      "sine=f=440:d=3",
      "-filter_complex",
      "[1:a]volume=0.1,aformat=channel_layouts=stereo,aresample=48000[a]",
      "-map",
      "0:v",
      "-map",
      "[a]",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      quiet,
    ]);
    const first = join(dir, "series-quiet.mp4");
    ffmpeg(
      buildSeriesCompilationFfmpegArgs({
        episodes: [{ path: quiet, durationSec: 3 }],
        frame: { width: SIZE_W, height: SIZE_H },
        outputPath: first,
      }),
    );
    const measured = loudness(first).lufs;
    const gain = computeSeriesGainDb(measured);
    expect(gain).toBeGreaterThan(1);
    const second = join(dir, "series-gain.mp4");
    ffmpeg(
      buildSeriesCompilationFfmpegArgs({
        episodes: [{ path: quiet, durationSec: 3 }],
        frame: { width: SIZE_W, height: SIZE_H },
        outputPath: second,
        gainDb: gain,
      }),
    );
    expect(Math.abs((loudness(second).lufs ?? -99) + 14)).toBeLessThan(1);
  });

  it("集起点偏移与实测一致：第二集起点 = 第一集时长 + 0.5 s", () => {
    const [first, second] = seriesEpisodeOffsetsMs([3000, 3000]);
    expect(first).toBe(0);
    expect(second).toBe(3500);
  });
});
