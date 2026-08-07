import { describe, expect, it } from "vitest";
import {
  buildAudioGraph,
  buildOverlayFilters,
  buildPromoExportFileName,
  buildPromoHookSwapFfmpegArgs,
  clearFfmpegProbeCache,
  detectFfmpeg,
  getPromoOverlaySafeZone,
  runFfmpeg,
  sampleFrames,
} from "./ffmpeg";

describe("ffmpeg runtime detection", () => {
  it("detects ffmpeg and ffprobe and caches the default probe", async () => {
    clearFfmpegProbeCache();
    const calls: Array<[string, string[]]> = [];
    const runCommand = async (command: string, args: string[]) => {
      calls.push([command, args]);
      return { stdout: `${command} version 7.0`, stderr: "" };
    };

    const first = await detectFfmpeg({ runCommand });
    const second = await detectFfmpeg({ runCommand });
    expect(first).toEqual({ available: true, version: "7.0" });
    expect(second).toEqual(first);
    expect(calls).toEqual([
      ["ffmpeg", ["-version"]],
      ["ffprobe", ["-version"]],
    ]);
  });

  it("returns ffmpeg_not_found without retrying when a binary is unavailable", async () => {
    clearFfmpegProbeCache();
    let calls = 0;
    const result = await detectFfmpeg({
      runCommand: async () => {
        calls += 1;
        throw new Error("ENOENT");
      },
    });
    expect(result).toEqual({ available: false, code: "ffmpeg_not_found" });
    expect(calls).toBe(1);
  });

  it("passes command arguments as an array and does not build a shell command", async () => {
    const calls: Array<[string, string[]]> = [];
    const runCommand = async (command: string, args: string[]) => {
      calls.push([command, args]);
      return { stdout: "ffmpeg version 7.0", stderr: "" };
    };

    clearFfmpegProbeCache();
    await runFfmpeg(["-i", "input file.mp4", "-vf", "drawtext=text='safe'", "output.mp4"], {
      runCommand,
    });
    expect(calls).toEqual([
      ["ffmpeg", ["-version"]],
      ["ffprobe", ["-version"]],
      ["ffmpeg", ["-i", "input file.mp4", "-vf", "drawtext=text='safe'", "output.mp4"]],
    ]);
  });
});

describe("deterministic promo overlays", () => {
  it("keeps text layers inside the safe zone for both delivery aspects", () => {
    expect(
      getPromoOverlaySafeZone({ aspect: "16:9", frameWidth: 1920, frameHeight: 1080 }),
    ).toEqual({
      x: 154,
      y: 86,
      width: 1612,
      height: 907,
    });
    expect(
      getPromoOverlaySafeZone({ aspect: "9:16", frameWidth: 1080, frameHeight: 1920 }),
    ).toEqual({
      x: 86,
      y: 192,
      width: 907,
      height: 1536,
    });

    expect(
      buildOverlayFilters({
        aspect: "16:9",
        frameWidth: 1920,
        frameHeight: 1080,
        overlays: [
          { inputIndex: 4, width: 500, height: 80, anchor: "top" },
          { inputIndex: 5, width: 800, height: 100, anchor: "bottom" },
        ],
      }),
    ).toEqual([
      "[vout][4:v:0]overlay=x=154:y=86:shortest=0[vout_overlay_0]",
      "[vout_overlay_0][5:v:0]overlay=x=154:y=894:shortest=0[vout_overlay_1]",
    ]);
    expect(
      buildOverlayFilters({
        aspect: "9:16",
        frameWidth: 1080,
        frameHeight: 1920,
        overlays: [{ inputIndex: 6, width: 800, height: 100, anchor: "bottom" }],
      })[0],
    ).toContain("x=86:y=1628");
  });

  it("keeps optional locale output deterministic when the template requests it", () => {
    const base = {
      gameName: "Crystal Quest",
      sequence: 2,
      narrativeStyle: "cinematic teaser",
      durationSec: 15,
      aspect: "16:9" as const,
    };
    const template = "{gameName}_{sequence}_{narrativeStyle}_{durationSec}s_{aspect}_{locale}.mp4";
    const zh = buildPromoExportFileName({ ...base, locale: "zh", template });
    const en = buildPromoExportFileName({ ...base, locale: "en", template });
    expect(zh).toBe("Crystal_Quest_002_cinematic_teaser_15s_16x9_zh.mp4");
    expect(en).toBe("Crystal_Quest_002_cinematic_teaser_15s_16x9_en.mp4");
    expect(zh).not.toBe(en);
  });
});

describe("确定性 hook-swap 合成", () => {
  it("先拼接独立 hook，再拼接同一 body，并使用系统 ffmpeg 参数数组", () => {
    const args = buildPromoHookSwapFfmpegArgs({
      hookPath: "/assets/hook-a.mp4",
      bodyPath: "/assets/body.mp4",
      outputPath: "/exports/hook-a.mp4",
    });

    expect(args.join(" ")).toContain("concat=n=2:v=1:a=0");
    expect(args.indexOf("/assets/hook-a.mp4")).toBeLessThan(args.indexOf("/assets/body.mp4"));
  });
});

describe("LTX 原生音频合成图", () => {
  it("单段只做 -14 LUFS 响度归一化，不插入交叉淡化或音乐输入", () => {
    const graph = buildAudioGraph({ segments: [{ inputIndex: 0 }] });
    const filter = graph.join(";");

    expect(filter).toContain("[0:a:0]");
    expect(filter).toContain("loudnorm=I=-14:TP=-1.5:LRA=11[aout]");
    expect(filter).not.toContain("acrossfade");
    expect(filter).not.toContain("music");
  });

  it("多段使用默认 120ms 交叉淡化后统一到 -14 LUFS", () => {
    const graph = buildAudioGraph({
      segments: [{ inputIndex: 0 }, { inputIndex: 1 }, { inputIndex: 2 }],
    });
    const filter = graph.join(";");

    expect(filter.match(/acrossfade/g)).toHaveLength(2);
    expect(filter).toContain("acrossfade=d=0.120:c1=tri:c2=tri");
    expect(filter).toContain("loudnorm=I=-14:TP=-1.5:LRA=11[aout]");
  });
});

describe("视觉门抽帧初筛", () => {
  it("固定 seed 重放相同的首中末与三帧随机抽样，视觉不可用标 unchecked", async () => {
    const calls: Array<[string, string[]]> = [];
    const runCommand = async (command: string, args: string[]) => {
      calls.push([command, args]);
      return { stdout: "ffmpeg version 7.0", stderr: "" };
    };
    const input = {
      sourcePath: "promo-output.mp4",
      outputDirectory: "/tmp/promo-gate-frames",
      durationSec: 12,
      seed: "loop-seed-1",
      runCommand,
      analyze: async () => {
        throw new Error("vision_model_unavailable");
      },
    };

    clearFfmpegProbeCache();
    const first = await sampleFrames(input);
    const second = await sampleFrames(input);

    expect(first.framePaths).toHaveLength(6);
    expect(first.framePaths).toEqual(second.framePaths);
    expect(first.positionsSec).toEqual(second.positionsSec);
    expect(first.positionsSec[0]).toBe(0);
    expect(first.positionsSec[1]).toBe(6);
    expect(first.positionsSec[2]).toBe(12);
    expect(first.gate).toBe("unchecked");
    expect(second.gate).toBe("unchecked");
    expect(
      calls.filter(([command, args]) => command === "ffmpeg" && args[0] !== "-version"),
    ).toHaveLength(12);
  });
});
