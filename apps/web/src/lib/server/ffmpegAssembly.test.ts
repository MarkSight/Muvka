/**
 * 成片装配的 ffmpeg 参数构造（成片装配入口 D-501 / D-504 / D-508 / D-511）：纯参数断言，不依赖本机 ffmpeg。
 *
 * 命名分支：
 *   B-501-master    轨成片：覆盖缩放 + 中心裁切到交付画框、24 fps、SAR 1、去音轨；源比例偏差 > 2% 阻断（设计稿 1%，H3 768×1344 实偏 1.56%）
 *   B-504-upscale   源短边不足画框才放大（lanczos + unsharp，与 creationHdUpscale 共用滤镜串）
 *   B-508-trim      合片按 [inMs,outMs) 裁剪视频 / 音频；静音占位按裁后时长
 *   B-508-subtitle  软字幕内封（mov_text，不烧录），可关
 *   B-508-abort     runFfmpeg 透传取消信号；已取消不启动子进程
 *   B-511-series    合集：集间 0.3 s 淡出 + 0.5 s 黑场 + 0.3 s 淡入，不做第二次 loudnorm
 * 期望值来自设计稿 docs/designs/2026-10-12-成片装配入口.md。
 */
import { describe, expect, it, vi } from "vitest";
import {
  FfmpegAbortedError,
  UPSCALE_SHARPEN_FILTER,
  buildCompositeFfmpegArgs,
  buildSeriesCompilationFfmpegArgs,
  buildShortEdgeUpscaleFilter,
  buildTrackMasterFfmpegArgs,
  computeSeriesGainDb,
  runFfmpeg,
  seriesEpisodeOffsetsMs,
} from "./ffmpeg";

const filterOf = (args: string[], flag = "-filter_complex") => {
  const value = args[args.indexOf(flag) + 1];
  if (!value) throw new Error(`${flag}_missing`);
  return value;
};

describe("B-501-master 轨成片参数", () => {
  const frame = { width: 1080, height: 1920 };

  it("同比例源：覆盖缩放 + 中心裁切 + 24 fps + SAR 1 + 去音轨 + crf 17", () => {
    const args = buildTrackMasterFfmpegArgs({
      sourcePath: "in.mp4",
      outputPath: "out.mp4",
      frame,
      source: { width: 768, height: 1344 },
    });
    const vf = filterOf(args, "-vf");
    expect(vf).toContain("scale=1080:1920:force_original_aspect_ratio=increase:flags=lanczos");
    expect(vf).toContain("crop=1080:1920");
    expect(vf).toContain("fps=24");
    expect(vf).toContain("setsar=1");
    expect(vf).toContain("format=yuv420p");
    expect(args).toContain("-an");
    expect(args).not.toContain("-c:a");
    expect(args).toEqual(expect.arrayContaining(["-c:v", "libx264", "-crf", "17"]));
    expect(args).toEqual(expect.arrayContaining(["-movflags", "+faststart"]));
    expect(args.at(-1)).toBe("out.mp4");
  });

  it("B-504-upscale 源短边小于画框短边才加锐化；足够大则不锐化", () => {
    const up = filterOf(
      buildTrackMasterFfmpegArgs({
        sourcePath: "in.mp4",
        outputPath: "o.mp4",
        frame,
        source: { width: 768, height: 1344 },
      }),
      "-vf",
    );
    expect(up).toContain(UPSCALE_SHARPEN_FILTER);
    const same = filterOf(
      buildTrackMasterFfmpegArgs({
        sourcePath: "in.mp4",
        outputPath: "o.mp4",
        frame,
        source: { width: 1080, height: 1920 },
      }),
      "-vf",
    );
    expect(same).not.toContain("unsharp");
  });

  it("源显示比与画框偏差在 2% 内（H3 768×1344 偏 1.56%）通过，超过抛 aspect_mismatch", () => {
    expect(() =>
      buildTrackMasterFfmpegArgs({
        sourcePath: "in.mp4",
        outputPath: "o.mp4",
        frame,
        source: { width: 768, height: 1360 },
      }),
    ).not.toThrow();
    expect(() =>
      buildTrackMasterFfmpegArgs({
        sourcePath: "in.mp4",
        outputPath: "o.mp4",
        frame,
        source: { width: 1344, height: 768 },
      }),
    ).toThrow("aspect_mismatch");
  });

  it("非法画框 / 帧率抛错", () => {
    expect(() =>
      buildTrackMasterFfmpegArgs({
        sourcePath: "i",
        outputPath: "o",
        frame: { width: 0, height: 10 },
        source: { width: 1, height: 1 },
      }),
    ).toThrow("track_master_frame_invalid");
  });
});

describe("共享放大滤镜（creationHdUpscale 与轨成片同口径）", () => {
  it("短边拉到目标，长边跟随源画幅，lanczos + 锐化", () => {
    const filter = buildShortEdgeUpscaleFilter(1440);
    expect(filter).toBe(
      `scale='if(gt(iw,ih),-2,1440)':'if(gt(iw,ih),1440,-2)':flags=lanczos,${UPSCALE_SHARPEN_FILTER}`,
    );
    expect(UPSCALE_SHARPEN_FILTER).toBe("unsharp=5:5:0.45:5:5:0");
  });
});

describe("B-508-trim / B-508-subtitle 合片", () => {
  const base = {
    segments: [
      {
        path: "a.mp4",
        kind: "cg" as const,
        hasAudio: false,
        durationSec: 4,
        trimInMs: 500,
        trimOutMs: 2500,
      },
      { path: "b.mp4", kind: "cg" as const, hasAudio: false, durationSec: 3 },
    ],
    outputPath: "out.mp4",
  };

  it("按 [inMs,outMs) 裁视频；静音占位取裁后时长", () => {
    const args = buildCompositeFfmpegArgs(base);
    const filter = filterOf(args);
    expect(filter).toContain("[0:v:0]trim=start=0.500:end=2.500,setpts=PTS-STARTPTS[v0]");
    expect(filter).toContain("[1:v:0]setpts=PTS-STARTPTS[v1]");
    const silent = args.indexOf("anullsrc=r=48000:cl=stereo");
    expect(args[silent - 3]).toBe("-t");
    expect(args[silent - 2]).toBe("2.000");
  });

  it("B-508-silent 全静音占位且无 stem：不 loudnorm，只留限幅；有 stem 或有真实音轨仍归一", () => {
    expect(filterOf(buildCompositeFfmpegArgs(base))).not.toContain("loudnorm");
    expect(filterOf(buildCompositeFfmpegArgs(base))).toContain("alimiter");
    const withAudio = buildCompositeFfmpegArgs({
      ...base,
      segments: [{ path: "a.mp4", kind: "cg" as const, hasAudio: true, durationSec: 4 }],
    });
    expect(filterOf(withAudio)).toContain("loudnorm");
    const withStem = buildCompositeFfmpegArgs({ ...base, stems: { dialogue: "d.wav" } });
    expect(filterOf(withStem)).toContain("loudnorm");
  });

  it("带音轨片段的音频同样 atrim", () => {
    const filter = filterOf(
      buildCompositeFfmpegArgs({
        segments: [{ path: "a.mp4", kind: "cg", trimInMs: 1000, trimOutMs: 3000 }],
        outputPath: "o.mp4",
      }),
    );
    expect(filter).toContain(
      "[0:a:0]atrim=start=1.000:end=3.000,aresample=async=1,asetpts=PTS-STARTPTS[a0]",
    );
  });

  it("裁剪区间非法抛 composite_trim_invalid", () => {
    expect(() =>
      buildCompositeFfmpegArgs({
        segments: [{ path: "a", kind: "cg", trimInMs: 2000, trimOutMs: 1000 }],
        outputPath: "o.mp4",
      }),
    ).toThrow("composite_trim_invalid");
  });

  it("软字幕内封 mov_text，字幕输入排在最后，带语言标记；不传则没有字幕流", () => {
    const withSub = buildCompositeFfmpegArgs({
      ...base,
      overlays: ["ov.png"],
      subtitle: { path: "cues.srt", language: "zho" },
    });
    const inputs = withSub.flatMap((arg, i) => (withSub[i - 1] === "-i" ? [arg] : []));
    expect(inputs.at(-1)).toBe("cues.srt");
    expect(withSub).toEqual(expect.arrayContaining(["-c:s", "mov_text"]));
    // 输入顺序：a、b、静音 ×2、叠层、字幕 → 字幕是第 5 路
    expect(withSub).toEqual(expect.arrayContaining(["-map", "5:s"]));
    expect(withSub).toEqual(expect.arrayContaining(["-metadata:s:s:0", "language=zho"]));
    const without = buildCompositeFfmpegArgs(base);
    expect(without).not.toContain("mov_text");
    expect(without.join(" ")).not.toContain(".srt");
  });
});

describe("B-508-abort runFfmpeg 取消透传", () => {
  it("把 signal 与超时交给 runner", async () => {
    const calls: unknown[] = [];
    const runCommand = vi.fn(async (command: string, args: string[], options?: unknown) => {
      calls.push(options);
      return {
        stdout: command === "ffmpeg" && args[0] === "-version" ? "ffmpeg version 7" : "",
        stderr: "",
      };
    });
    const controller = new AbortController();
    await runFfmpeg(["-i", "a"], { runCommand, signal: controller.signal, timeoutMs: 5000 });
    expect(calls.at(-1)).toEqual({ signal: controller.signal, timeoutMs: 5000 });
  });

  it("已取消：不启动子进程，抛 FfmpegAbortedError", async () => {
    const runCommand = vi.fn(async () => ({ stdout: "ffmpeg version 7", stderr: "" }));
    const controller = new AbortController();
    controller.abort();
    await expect(
      runFfmpeg(["-i", "a"], { runCommand, signal: controller.signal }),
    ).rejects.toBeInstanceOf(FfmpegAbortedError);
    expect(
      runCommand.mock.calls.filter(
        (c) => (c as unknown[])[1] !== undefined && (c as string[][])[1]?.[0] !== "-version",
      ),
    ).toHaveLength(0);
  });

  it("运行中被取消：runner 抛出的错误归一为 FfmpegAbortedError", async () => {
    const controller = new AbortController();
    const runCommand = vi.fn(async (_command: string, args: string[]) => {
      if (args[0] === "-version") return { stdout: "ffmpeg version 7", stderr: "" };
      controller.abort();
      throw Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
    });
    await expect(
      runFfmpeg(["-i", "a"], { runCommand, signal: controller.signal }),
    ).rejects.toBeInstanceOf(FfmpegAbortedError);
  });
});

describe("B-511-series 合集 concat 与集间过渡", () => {
  const input = {
    episodes: [
      { path: "e1.mp4", durationSec: 10 },
      { path: "e2.mp4", durationSec: 8 },
      { path: "e3.mp4", durationSec: 6 },
    ],
    frame: { width: 1080, height: 1920 },
    outputPath: "series.mp4",
  };

  it("每集尾淡出 0.3 s、下一集首淡入 0.3 s，集间 0.5 s 黑场 + 静音，一次 concat", () => {
    const args = buildSeriesCompilationFfmpegArgs(input);
    const filter = filterOf(args);
    expect(filter).toContain("[0:v:0]setpts=PTS-STARTPTS,fade=t=out:st=9.700:d=0.300[v0]");
    expect(filter).toContain(
      "[1:v:0]setpts=PTS-STARTPTS,fade=t=in:st=0:d=0.300,fade=t=out:st=7.700:d=0.300[v1]",
    );
    expect(filter).toContain("[2:v:0]setpts=PTS-STARTPTS,fade=t=in:st=0:d=0.300[v2]");
    expect(filter).toContain("color=c=black:s=1080x1920:r=24:d=0.500");
    expect(filter).toContain("anullsrc=r=48000:cl=stereo");
    expect(filter).toContain("afade=t=out:st=9.700:d=0.300");
    expect(filter).toContain("concat=n=5:v=1:a=1[vout][aout]");
    expect(args.filter((a) => a === "-i")).toHaveLength(3);
  });

  it("不做第二次 loudnorm（集内已归一，动态归一会造成集间压缩差异）", () => {
    expect(filterOf(buildSeriesCompilationFfmpegArgs(input))).not.toContain("loudnorm");
  });

  it("需要静态增益时只加一次 volume", () => {
    const filter = filterOf(buildSeriesCompilationFfmpegArgs({ ...input, gainDb: -1.25 }));
    expect(filter).toContain("[acat]volume=-1.250dB[aout]");
  });

  it("单集：不加过渡", () => {
    const filter = filterOf(
      buildSeriesCompilationFfmpegArgs({ ...input, episodes: [input.episodes[0]!] }),
    );
    expect(filter).not.toContain("fade");
    expect(filter).toContain("concat=n=1:v=1:a=1[vout][aout]");
  });

  it("软字幕内封可选", () => {
    const args = buildSeriesCompilationFfmpegArgs({
      ...input,
      subtitle: { path: "all.srt", language: "eng" },
    });
    expect(args).toEqual(expect.arrayContaining(["-map", "3:s", "-c:s", "mov_text"]));
  });

  it("各集起点偏移 = 前面各集时长 + 黑场间隔", () => {
    expect(seriesEpisodeOffsetsMs([10_000, 8_000, 6_000])).toEqual([0, 10_500, 19_000]);
  });

  it("静态增益：偏差在容差内不动；超出才补一次单一系数", () => {
    expect(computeSeriesGainDb(-14.4)).toBe(0);
    expect(computeSeriesGainDb(-16.5)).toBeCloseTo(2.5, 5);
    expect(computeSeriesGainDb(-11.2)).toBeCloseTo(-2.8, 5);
    expect(() => computeSeriesGainDb(null)).toThrow("series_loudness_unmeasured");
  });

  it("空集合 / 非法时长抛错", () => {
    expect(() => buildSeriesCompilationFfmpegArgs({ ...input, episodes: [] })).toThrow(
      "series_episodes_required",
    );
    expect(() =>
      buildSeriesCompilationFfmpegArgs({ ...input, episodes: [{ path: "a", durationSec: 0.2 }] }),
    ).toThrow("series_episode_duration_invalid");
  });
});
