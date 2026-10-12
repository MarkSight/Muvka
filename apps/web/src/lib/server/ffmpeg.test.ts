/**
 * ffmpeg 参数、滤镜图与抽帧的契约测试：二进制探测与缓存、末帧抽取的 EOF 兜底与原子发布、
 * 转场预设的确定性滤镜图、promo 覆盖层安全区、固定 seed 的抽帧初筛。
 *
 * 断言对象是 `buildCompositeFfmpegArgs`、`buildAudioGraph` 等构造出的参数数组与 `-filter_complex`
 * 字符串（含那几条 `not.toContain`），不是源码文本。滤镜串的 golden 值取自 `ffmpeg.ts` 的实现约定，
 * 改公式或参数顺序必须同步改这里的期望串；ffmpeg 参数一律走数组、不拼 shell（D-027）。
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildAudioGraph,
  buildCompositeFfmpegArgs,
  buildOverlayFilters,
  buildPromoExportFileName,
  buildPromoHookSwapFfmpegArgs,
  clearFfmpegProbeCache,
  detectFfmpeg,
  extractLastFrame,
  getPromoOverlaySafeZone,
  runFfmpeg,
  sampleFrames,
} from "./ffmpeg";

function getFilterComplex(args: string[]): string {
  const filterIndex = args.indexOf("-filter_complex");
  const filter = args[filterIndex + 1];
  if (!filter) throw new Error("filter_complex_missing");
  return filter;
}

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

describe("EOF-safe last-frame artifacts", () => {
  it("samples duration-epsilon, retries a bounded fallback, and atomically publishes", async () => {
    const root = mkdtempSync(join(tmpdir(), "markartland-last-frame-"));
    try {
      const outputPath = join(root, "last-frame.png");
      const calls: Array<{ command: string; args: string[]; timeoutMs?: number }> = [];
      let frameAttempts = 0;
      const runCommand = async (
        command: string,
        args: string[],
        options?: { timeoutMs?: number },
      ) => {
        calls.push({ command, args, timeoutMs: options?.timeoutMs });
        if (command === "ffprobe") return { stdout: "2.000\n" };
        frameAttempts += 1;
        const tempPath = args.at(-1);
        if (!tempPath) throw new Error("temp_path_missing");
        writeFileSync(tempPath, frameAttempts === 1 ? Buffer.alloc(0) : Buffer.from("png-bytes"));
        return { stdout: "" };
      };

      const artifact = await extractLastFrame({
        sourcePath: join(root, "source.mp4"),
        outputPath,
        epsilonSec: 0.1,
        fallbackOffsetsSec: [0.2],
        timeoutMs: 1_000,
        runCommand,
      });

      expect(artifact).toMatchObject({
        path: outputPath,
        durationSec: 2,
        positionSec: 1.8,
        epsilonSec: 0.1,
        attempts: 2,
        sizeBytes: 9,
      });
      expect(readFileSync(outputPath, "utf8")).toBe("png-bytes");
      expect(readdirSync(root).filter((name) => name.includes(".tmp-")).length).toBe(0);
      expect(calls).toHaveLength(3);
      expect(calls[0]).toMatchObject({ command: "ffprobe", timeoutMs: 1_000 });
      expect(calls[1]?.args).toContain("1.900");
      expect(calls[2]?.args).toContain("1.800");
      expect(calls[1]?.timeoutMs).toBe(1_000);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not publish output or retain temporary files when every sample is empty", async () => {
    const root = mkdtempSync(join(tmpdir(), "markartland-last-frame-empty-"));
    try {
      const outputPath = join(root, "last-frame.png");
      await expect(
        extractLastFrame({
          sourcePath: join(root, "source.mp4"),
          outputPath,
          fallbackOffsetsSec: [0.2],
          runCommand: async (command, args) => {
            if (command === "ffprobe") return { stdout: "1.0" };
            const tempPath = args.at(-1);
            if (!tempPath) throw new Error("temp_path_missing");
            writeFileSync(tempPath, Buffer.alloc(0));
            return {};
          },
        }),
      ).rejects.toMatchObject({ code: "ffmpeg_last_frame_empty", attempts: 3 });
      expect(existsSync(outputPath)).toBe(false);
      expect(readdirSync(root).filter((name) => name.includes(".tmp-")).length).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("enforces timeout and cancellation before publishing an artifact", async () => {
    const root = mkdtempSync(join(tmpdir(), "markartland-last-frame-abort-"));
    try {
      const outputPath = join(root, "last-frame.png");
      const runner = async (
        _command: string,
        _args: string[],
        options?: { signal?: AbortSignal },
      ) =>
        new Promise<never>((_, reject) => {
          options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        });
      await expect(
        extractLastFrame({
          sourcePath: join(root, "source.mp4"),
          outputPath,
          timeoutMs: 10,
          runCommand: runner,
        }),
      ).rejects.toMatchObject({ code: "ffmpeg_last_frame_timeout" });

      const controller = new AbortController();
      controller.abort();
      await expect(
        extractLastFrame({
          sourcePath: join(root, "source.mp4"),
          outputPath,
          signal: controller.signal,
          runCommand: runner,
        }),
      ).rejects.toMatchObject({ code: "ffmpeg_last_frame_cancelled" });
      expect(existsSync(outputPath)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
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

describe("无音轨片段的合成", () => {
  it("无音轨片段改用等长静音源，音频图引用静音输入而不是 [i:a:0]；叠层输入下标顺延", () => {
    const args = buildCompositeFfmpegArgs({
      segments: [
        { path: "a.mp4", kind: "cg" },
        { path: "b.mp4", kind: "cg", hasAudio: false, durationSec: 5.17 },
      ],
      overlays: ["overlay.png"],
      outputPath: "out.mp4",
    });
    const filter = getFilterComplex(args);
    expect(args).toContain("anullsrc=r=48000:cl=stereo");
    expect(args.join(" ")).toContain("-f lavfi -t 5.170 -i anullsrc=r=48000:cl=stereo");
    expect(filter).toContain("[0:a:0]aresample=async=1,asetpts=PTS-STARTPTS[a0]");
    expect(filter).toContain("[2:a:0]aresample=async=1,asetpts=PTS-STARTPTS[a1]");
    expect(filter).not.toContain("[1:a:0]");
    expect(filter).toContain("[3:v:0]overlay");
  });

  it("无音轨片段缺时长时拒绝", () => {
    expect(() =>
      buildCompositeFfmpegArgs({
        segments: [{ path: "a.mp4", kind: "cg", hasAudio: false }],
        outputPath: "out.mp4",
      }),
    ).toThrow("composite_silent_segment_duration_required");
  });
});

describe("确定性视频转场预设", () => {
  const hardCutInput = {
    segments: [
      { path: "shot-1.mp4", kind: "cg" as const },
      { path: "shot-2.mp4", kind: "gameplay" as const },
    ],
    outputPath: "promo.mp4",
  };

  it("默认与显式 hard_cut 保持原有 concat 图完全一致", () => {
    const defaultArgs = buildCompositeFfmpegArgs(hardCutInput);
    const explicitArgs = buildCompositeFfmpegArgs({
      ...hardCutInput,
      transitionPreset: "hard_cut",
    });

    expect(explicitArgs).toEqual(defaultArgs);
    expect(getFilterComplex(defaultArgs)).toBe(
      "[0:v:0]setpts=PTS-STARTPTS[v0];" +
        "[1:v:0]setpts=PTS-STARTPTS[v1];" +
        "[v0][v1]concat=n=2:v=1:a=0[vout];" +
        "[0:a:0]aresample=async=1,asetpts=PTS-STARTPTS[a0];" +
        "[1:a:0]aresample=async=1,asetpts=PTS-STARTPTS[a1];" +
        "[a0][a1]acrossfade=d=0.120:c1=tri:c2=tri[a_crossfade_1];" +
        "[a_crossfade_1]loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000,alimiter=limit=0.668:level=disabled:attack=5:release=50[aout]",
    );
  });

  it("crossfade 按片段累计时长生成稳定的 fade offset，并同步音频淡化", () => {
    const input = {
      segments: [
        { path: "shot-1.mp4", kind: "cg" as const, durationSec: 3 },
        { path: "shot-2.mp4", kind: "gameplay" as const, durationSec: 4 },
        { path: "shot-3.mp4", kind: "card" as const, durationSec: 5 },
      ],
      overlays: ["title.png"],
      outputPath: "promo.mp4",
      transitionPreset: "crossfade" as const,
    };

    const first = buildCompositeFfmpegArgs(input);
    const second = buildCompositeFfmpegArgs(input);
    const filter = getFilterComplex(first);

    expect(second).toEqual(first);
    expect(filter).toContain(
      "[v0][v1]xfade=transition=fade:duration=0.500:offset=2.500[vtransition1]",
    );
    expect(filter).toContain(
      "[vtransition1][v2]xfade=transition=fade:duration=0.500:offset=6.000[vout]",
    );
    expect(filter).toContain("acrossfade=d=0.500:c1=tri:c2=tri");
    expect(filter).toContain("[vout][3:v:0]overlay=x=0:y=0:shortest=0[voverlay0]");
    expect(filter).not.toContain("concat=n=");
  });

  it("match_cut 只执行上游选定边界的短 fadefast，不做自动内容匹配", () => {
    const filter = getFilterComplex(
      buildCompositeFfmpegArgs({
        segments: [
          { path: "aligned-1.mp4", kind: "cg", durationSec: 2 },
          { path: "aligned-2.mp4", kind: "cg", durationSec: 2 },
        ],
        outputPath: "matched.mp4",
        transitionPreset: "match_cut",
      }),
    );

    expect(filter).toContain("[v0][v1]xfade=transition=fadefast:duration=0.100:offset=1.900[vout]");
    expect(filter).toContain("acrossfade=d=0.100:c1=tri:c2=tri");
  });

  it("单片段没有转场边界时保持直通且不要求 durationSec", () => {
    const filter = getFilterComplex(
      buildCompositeFfmpegArgs({
        segments: [{ path: "only-shot.mp4", kind: "cg" }],
        outputPath: "single.mp4",
        transitionPreset: "crossfade",
      }),
    );

    expect(filter).toContain("[v0]null[vout]");
    expect(filter).not.toContain("xfade=");
  });

  it("非 hard-cut 多片段缺少有效时长时快速失败", () => {
    expect(() =>
      buildCompositeFfmpegArgs({
        ...hardCutInput,
        transitionPreset: "crossfade",
      }),
    ).toThrow("composite_segment_duration_required_for_transition");
    expect(() =>
      buildCompositeFfmpegArgs({
        segments: [
          { path: "shot-1.mp4", kind: "cg", durationSec: 0.5 },
          { path: "shot-2.mp4", kind: "cg", durationSec: 2 },
        ],
        outputPath: "promo.mp4",
        transitionPreset: "crossfade",
      }),
    ).toThrow("composite_segment_duration_too_short_for_transition");
    expect(() =>
      buildCompositeFfmpegArgs({
        segments: [
          { path: "shot-1.mp4", kind: "cg", durationSec: Number.NaN },
          { path: "shot-2.mp4", kind: "cg", durationSec: 2 },
        ],
        outputPath: "promo.mp4",
        transitionPreset: "crossfade",
      }),
    ).toThrow("composite_segment_duration_invalid");
  });
});

describe("LTX 原生音频合成图", () => {
  it("单段只做 -14 LUFS 响度归一化，不插入交叉淡化或音乐输入", () => {
    const graph = buildAudioGraph({ segments: [{ inputIndex: 0 }] });
    const filter = graph.join(";");

    expect(filter).toContain("[0:a:0]");
    expect(filter).toContain(
      "loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000,alimiter=limit=0.668:level=disabled:attack=5:release=50[aout]",
    );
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
    expect(filter).toContain(
      "loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000,alimiter=limit=0.668:level=disabled:attack=5:release=50[aout]",
    );
  });
});

describe("三层混音与真峰值上限（D-309）", () => {
  const limiter = "alimiter=limit=0.668:level=disabled:attack=5:release=50";

  it("无分层时总线末端 loudnorm 之后接真峰值限幅，输出仍是 [aout]", () => {
    const filter = buildAudioGraph({ segments: [{ inputIndex: 0 }] }).join(";");
    expect(filter).toContain(`loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000,${limiter}[aout]`);
    expect(filter).not.toContain("amix");
  });

  it("人声 / 环境 / 配乐三层：人声 -16 LUFS、环境 -18 dB、配乐 -10 dB 并被人声侧链压低，再 amix", () => {
    const filter = buildAudioGraph({
      segments: [{ inputIndex: 0 }],
      layers: { dialogue: { inputIndex: 1 }, ambient: { inputIndex: 2 }, music: { inputIndex: 3 } },
    }).join(";");
    expect(filter).toContain(
      "[1:a:0]aresample=48000,aformat=channel_layouts=stereo,loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000,asplit=2[a_dialogue][a_dialogue_sc]",
    );
    expect(filter).toContain(
      "[2:a:0]aresample=48000,aformat=channel_layouts=stereo,volume=-18dB[a_ambient]",
    );
    expect(filter).toContain(
      "[3:a:0]aresample=48000,aformat=channel_layouts=stereo,volume=-10dB[a_bed]",
    );
    expect(filter).toContain(
      "[a_bed][a_dialogue_sc]sidechaincompress=threshold=0.03:ratio=8:attack=20:release=400[a_score]",
    );
    expect(filter).toContain(
      "[a0][a_dialogue][a_ambient][a_score]amix=inputs=4:normalize=0:duration=first[a_mix]",
    );
    expect(filter).toContain(
      `[a_mix]loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000,${limiter}[aout]`,
    );
  });

  it("只有人声层：不产生侧链，人声不 asplit", () => {
    const filter = buildAudioGraph({
      segments: [{ inputIndex: 0 }],
      layers: { dialogue: { inputIndex: 1 } },
    }).join(";");
    expect(filter).not.toContain("sidechaincompress");
    expect(filter).not.toContain("asplit");
    expect(filter).toContain("[a0][a_dialogue]amix=inputs=2:normalize=0:duration=first[a_mix]");
  });

  it("层输入序号非法抛错", () => {
    expect(() =>
      buildAudioGraph({ segments: [{ inputIndex: 0 }], layers: { music: { inputIndex: -1 } } }),
    ).toThrow("audio_input_index_invalid");
  });

  it("合成参数：分层 stem 排在静音源之后、叠层之前，序号随之后移", () => {
    const args = buildCompositeFfmpegArgs({
      segments: [
        { path: "a.mp4", kind: "cg", hasAudio: false, durationSec: 4 },
        { path: "b.mp4", kind: "cg" },
      ],
      stems: { dialogue: "dlg.wav", music: "bgm.wav" },
      overlays: ["ov.png"],
      outputPath: "out.mp4",
    });
    // 输入顺序：a、b、静音源(2)、dlg(3)、bgm(4)、叠层(5)
    const inputs = args.flatMap((arg, i) => (args[i - 1] === "-i" ? [arg] : []));
    expect(inputs).toEqual([
      "a.mp4",
      "b.mp4",
      "anullsrc=r=48000:cl=stereo",
      "dlg.wav",
      "bgm.wav",
      "ov.png",
    ]);
    const filter = getFilterComplex(args);
    expect(filter).toContain("[3:a:0]aresample=48000");
    expect(filter).toContain("[4:a:0]aresample=48000");
    expect(filter).toContain("[5:v:0]overlay=x=0:y=0");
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
