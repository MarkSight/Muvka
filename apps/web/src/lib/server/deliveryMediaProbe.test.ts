import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { clearDeliveryMediaProbeCache, probeDeliveryMedia } from "./deliveryMediaProbe";
import type { FfmpegCommandRunner } from "./ffmpeg";

function probeJson(withAudio = true) {
  return JSON.stringify({
    format: { format_name: "mov,mp4", duration: "5" },
    streams: [
      { index: 0, codec_type: "video", codec_name: "h264", width: 1080, height: 1920 },
      ...(withAudio
        ? [{ index: 1, codec_type: "audio", codec_name: "aac", channels: 2, sample_rate: "48000" }]
        : []),
    ],
  });
}

const SUMMARY = `
[Parsed_ebur128_0 @ 000001] Summary:

  Integrated loudness:
    I:         -14.2 LUFS
    Threshold: -24.3 LUFS

  Loudness range:
    LRA:         3.1 LU

  True peak:
    Peak:       -1.3 dBFS
`;

/** 按命令名分发的注入 runner：ffprobe 返回 JSON，ffmpeg 返回 ebur128 日志（走 stderr，同真实行为）。 */
function makeRunner(options: {
  withAudio?: boolean;
  ffmpegStderr?: string;
  ffmpegThrows?: boolean;
}) {
  const calls: Array<{ command: string; args: string[] }> = [];
  const runner: FfmpegCommandRunner = async (command, args) => {
    calls.push({ command, args });
    if (command === "ffprobe") return { stdout: probeJson(options.withAudio ?? true), stderr: "" };
    if (options.ffmpegThrows)
      throw Object.assign(new Error("spawn ffmpeg ENOENT"), { code: "ENOENT" });
    return { stdout: "", stderr: options.ffmpegStderr ?? SUMMARY };
  };
  return { runner, calls };
}

beforeEach(() => clearDeliveryMediaProbeCache());

describe("probeDeliveryMedia measureLoudness（D-512）", () => {
  it("measureLoudness 为真时用 ffmpeg ebur128=peak=true 实测，并写入 facts.audio.loudness", async () => {
    const { runner, calls } = makeRunner({});
    const result = await probeDeliveryMedia({
      mediaPath: "a.mp4",
      runCommand: runner,
      measureLoudness: true,
    });
    expect(result.status).toBe("available");
    if (result.status !== "available") return;
    expect(result.facts.audio.loudness).toEqual({ integratedLufs: -14.2, truePeak: -1.3 });
    const ffmpegCall = calls.find((c) => c.command === "ffmpeg");
    expect(ffmpegCall?.args).toEqual(
      expect.arrayContaining(["-i", "a.mp4", "-af", "ebur128=peak=true", "-f", "null", "-"]),
    );
  });

  it("默认不测量：只跑 ffprobe，响度仍为 null", async () => {
    const { runner, calls } = makeRunner({});
    const result = await probeDeliveryMedia({ mediaPath: "b.mp4", runCommand: runner });
    expect(calls.map((c) => c.command)).toEqual(["ffprobe"]);
    expect(result.status === "available" && result.facts.audio.loudness).toEqual({
      integratedLufs: null,
      truePeak: null,
    });
  });

  it("B-512-measure-fail：日志解析失败时响度为 null（下游记 unchecked），探测本身仍可用", async () => {
    const { runner } = makeRunner({ ffmpegStderr: "no summary here" });
    const result = await probeDeliveryMedia({
      mediaPath: "c.mp4",
      runCommand: runner,
      measureLoudness: true,
    });
    expect(result.status).toBe("available");
    expect(result.status === "available" && result.facts.audio.loudness).toEqual({
      integratedLufs: null,
      truePeak: null,
    });
  });

  it("ffmpeg 不可用时同样退回 null，不抛错", async () => {
    const { runner } = makeRunner({ ffmpegThrows: true });
    const result = await probeDeliveryMedia({
      mediaPath: "d.mp4",
      runCommand: runner,
      measureLoudness: true,
    });
    expect(result.status === "available" && result.facts.audio.loudness.integratedLufs).toBeNull();
  });

  it("没有音频流时不跑 ffmpeg", async () => {
    const { runner, calls } = makeRunner({ withAudio: false });
    await probeDeliveryMedia({ mediaPath: "e.mp4", runCommand: runner, measureLoudness: true });
    expect(calls.map((c) => c.command)).toEqual(["ffprobe"]);
  });

  it("测量结果与未测量结果分开缓存：先未测量再要求测量不会命中旧缓存", async () => {
    const { runner } = makeRunner({});
    await probeDeliveryMedia({ mediaPath: "f.mp4", runCommand: runner });
    const measured = await probeDeliveryMedia({
      mediaPath: "f.mp4",
      runCommand: runner,
      measureLoudness: true,
    });
    expect(measured.status === "available" && measured.facts.audio.loudness.integratedLufs).toBe(
      -14.2,
    );
    const again = await probeDeliveryMedia({
      mediaPath: "f.mp4",
      runCommand: runner,
      measureLoudness: true,
    });
    expect(again.status === "available" && again.cached).toBe(true);
  });

  it("测量期间调用方取消：返回 probe_cancelled，而不是静默的 null 响度", async () => {
    const controller = new AbortController();
    const runner: FfmpegCommandRunner = async (command) => {
      if (command === "ffprobe") return { stdout: probeJson(), stderr: "" };
      controller.abort();
      throw new Error("aborted");
    };
    const result = await probeDeliveryMedia({
      mediaPath: "g.mp4",
      runCommand: runner,
      measureLoudness: true,
      signal: controller.signal,
    });
    expect(result).toMatchObject({ status: "unknown", error: { code: "probe_cancelled" } });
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

const dir = mkdtempSync(join(tmpdir(), "delivery-probe-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe.skipIf(!hasFfmpeg())("measureLoudness 真实 ffmpeg", () => {
  it("−20 dBFS 的 1 kHz 正弦：实测集成响度约 −19 LUFS，真峰值约 −20 dBTP", async () => {
    const file = join(dir, "tone.mp4");
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=black:s=64x64:d=4",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=1000:duration=4:sample_rate=48000",
        "-af",
        "volume=-2dB,pan=stereo|c0=c0|c1=c0",
        "-c:v",
        "libx264",
        "-c:a",
        "aac",
        "-shortest",
        file,
      ],
      { stdio: "ignore" },
    );
    const result = await probeDeliveryMedia({ mediaPath: file, measureLoudness: true });
    expect(result.status).toBe("available");
    if (result.status !== "available") return;
    const { integratedLufs, truePeak } = result.facts.audio.loudness;
    expect(integratedLufs).not.toBeNull();
    expect(truePeak).not.toBeNull();
    // 单声道正弦 RMS −23 dBFS，K 加权在 1 kHz 约 +0.7 dB，复制到双声道功率再 +3 dB，约 −19.3 LUFS；容差 ±2 LU（自评）。
    expect(integratedLufs as number).toBeGreaterThan(-21.3);
    expect(integratedLufs as number).toBeLessThan(-17.3);
    expect(truePeak as number).toBeGreaterThan(-21.5);
    expect(truePeak as number).toBeLessThan(-18);
  });
});
