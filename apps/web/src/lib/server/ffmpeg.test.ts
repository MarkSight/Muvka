/**
 * ffmpeg 参数、滤镜图与抽帧的契约测试：二进制探测与缓存、末帧抽取的 EOF 兜底与原子发布、
 * 转场预设的确定性滤镜图、promo 覆盖层安全区、拉片的场景扫描 / 按时间点抽帧 / 识别块规整参数。
 *
 * 断言对象是 `buildCompositeFfmpegArgs`、`buildAudioGraph` 等构造出的参数数组与 `-filter_complex`
 * 字符串（含那几条 `not.toContain`），不是源码文本。滤镜串的 golden 值取自 `ffmpeg.ts` 的实现约定，
 * 改公式或参数顺序必须同步改这里的期望串；ffmpeg 参数一律走数组、不拼 shell（D-027）。
 */
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildAudioGraph,
  buildCompositeFfmpegArgs,
  buildOverlayFilters,
  buildPromoExportFileName,
  buildPromoHookSwapFfmpegArgs,
  buildSceneScanArgs,
  buildTranscriptionChunkArgs,
  clearFfmpegProbeCache,
  detectFfmpeg,
  extractFramesAt,
  extractLastFrame,
  getPromoOverlaySafeZone,
  parseSceneMetadata,
  runFfmpeg,
  scanSceneScores,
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
    const root = mkdtempSync(join(tmpdir(), "muvka-last-frame-"));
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
    const root = mkdtempSync(join(tmpdir(), "muvka-last-frame-empty-"));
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
    const root = mkdtempSync(join(tmpdir(), "muvka-last-frame-abort-"));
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

describe("拉片场景扫描参数与元数据解析", () => {
  it("扫描参数含段定位、预筛阈值与元数据文件输出，且不走标准输出", () => {
    const args = buildSceneScanArgs({
      sourcePath: "ref.mp4",
      startMs: 0,
      durationMs: 3000,
      prefilter: 0.1,
      metadataPath: "R:\\work\\scene.txt",
    });
    expect(args.slice(args.indexOf("-ss"), args.indexOf("-ss") + 2)).toEqual(["-ss", "0.000"]);
    expect(args[args.indexOf("-ss") + 2]).toBe("-t");
    expect(args[args.indexOf("-t") + 1]).toBe("3.000");
    expect(args.indexOf("-ss")).toBeLessThan(args.indexOf("-i"));
    const filter = args[args.indexOf("-vf") + 1] ?? "";
    expect(filter).toContain("scale=-2:240");
    expect(filter).toContain("gte(scene\\,0.1)");
    expect(filter).toContain("metadata=mode=print:file='R\\:/work/scene.txt'");
    expect(args).toContain("-an");
    expect(args.slice(-3)).toEqual(["-f", "null", "-"]);
  });

  it("解析元数据样本：加回偏移并丢弃段外候选", () => {
    const text = [
      "frame:0    pts:50     pts_time:0.5",
      "lavfi.scene_score=0.120000",
      "frame:1    pts:200    pts_time:2.0",
      "lavfi.scene_score=0.850000",
      "frame:2    pts:400    pts_time:4.0",
      "lavfi.scene_score=0.400000",
    ].join("\n");
    // 段 [4000, 6000)，扫描从 3000 开始：2.0 s 对应绝对 5000，4.0 s 对应 7000（段外）。
    expect(parseSceneMetadata(text, 3000, { startMs: 4000, endMs: 6000 })).toEqual([
      { ptsMs: 5000, score: 0.85 },
    ]);
    expect(parseSceneMetadata(text, 0)).toHaveLength(3);
    expect(parseSceneMetadata("", 0)).toEqual([]);
  });

  it("scanSceneScores 把 preroll 前移到段首之前并丢弃 preroll 内候选；元数据文件缺失抛 breakdown_scan_failed", async () => {
    const dir = mkdtempSync(join(process.env.CALLIOPE_TEMP_ROOT ?? tmpdir(), "scene-scan-"));
    try {
      clearFfmpegProbeCache();
      const seen: string[][] = [];
      const runCommand = async (command: string, args: string[]) => {
        if (args[0] === "-version") return { stdout: `${command} version 7.0`, stderr: "" };
        seen.push(args);
        const vf = args[args.indexOf("-vf") + 1] ?? "";
        const file = /file='([^']+)'/.exec(vf)?.[1]?.replace("\\:", ":") ?? "";
        writeFileSync(
          file,
          "frame:0 pts:1 pts_time:0.2\nlavfi.scene_score=0.9\nframe:1 pts:2 pts_time:1.5\nlavfi.scene_score=0.7\n",
        );
        return { stdout: "", stderr: "" };
      };
      const out = await scanSceneScores({
        sourcePath: "ref.mp4",
        startMs: 10_000,
        endMs: 12_000,
        prerollMs: 500,
        prefilter: 0.1,
        workDir: dir,
        runCommand,
      });
      const args = seen[0] ?? [];
      expect(args[args.indexOf("-ss") + 1]).toBe("9.500");
      expect(args[args.indexOf("-t") + 1]).toBe("2.500");
      // 0.2 s -> 9700（preroll 内，丢弃）；1.5 s -> 11000（保留）。
      expect(out).toEqual([{ ptsMs: 11_000, score: 0.7 }]);

      await expect(
        scanSceneScores({
          sourcePath: "ref.mp4",
          startMs: 0,
          endMs: 1000,
          prerollMs: 0,
          prefilter: 0.1,
          workDir: dir,
          runCommand: async (command: string) => ({ stdout: `${command} version 7.0`, stderr: "" }),
        }),
      ).rejects.toMatchObject({ code: "breakdown_scan_failed" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("拉片按时间点抽帧", () => {
  function makeRunner(options: { failAtSec?: string } = {}) {
    const calls: string[][] = [];
    const runCommand = async (command: string, args: string[]) => {
      if (args[0] === "-version") return { stdout: `${command} version 7.0`, stderr: "" };
      calls.push(args);
      if (options.failAtSec && args[args.indexOf("-ss") + 1] === options.failAtSec) {
        throw new Error("decode_failed");
      }
      writeFileSync(args[args.length - 1] ?? "", "jpg-bytes");
      return { stdout: "", stderr: "" };
    };
    return { calls, runCommand };
  }

  it("先写 .part 再改名，已存在的帧跳过", async () => {
    const dir = mkdtempSync(join(process.env.CALLIOPE_TEMP_ROOT ?? tmpdir(), "frames-at-"));
    try {
      clearFfmpegProbeCache();
      const { calls, runCommand } = makeRunner();
      const a = join(dir, "a.jpg");
      const b = join(dir, "b.jpg");
      writeFileSync(b, "old");
      await extractFramesAt({
        sourcePath: "ref.mp4",
        frames: [
          { atMs: 1500, outputPath: a },
          { atMs: 3000, outputPath: b },
        ],
        maxLongEdgePx: 640,
        runCommand,
      });
      expect(calls).toHaveLength(1);
      const args = calls[0] ?? [];
      expect(args[args.indexOf("-ss") + 1]).toBe("1.500");
      expect(args.indexOf("-ss")).toBeLessThan(args.indexOf("-i"));
      expect(args[args.length - 1]).toBe(`${a}.part`);
      expect(args[args.indexOf("-vf") + 1]).toContain("640");
      expect(readdirSync(dir).sort()).toEqual(["a.jpg", "b.jpg"]);
      expect(statSync(a).size).toBeGreaterThan(0);
      expect(readFileSync(b, "utf8")).toBe("old");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("任一帧失败抛 breakdown_frame_failed，已完成的帧保留且不留 .part", async () => {
    const dir = mkdtempSync(join(process.env.CALLIOPE_TEMP_ROOT ?? tmpdir(), "frames-at-"));
    try {
      clearFfmpegProbeCache();
      const { runCommand } = makeRunner({ failAtSec: "2.000" });
      await expect(
        extractFramesAt({
          sourcePath: "ref.mp4",
          frames: [
            { atMs: 1000, outputPath: join(dir, "ok.jpg") },
            { atMs: 2000, outputPath: join(dir, "bad.jpg") },
          ],
          maxLongEdgePx: 640,
          concurrency: 1,
          runCommand,
        }),
      ).rejects.toMatchObject({ code: "breakdown_frame_failed" });
      expect(readdirSync(dir)).toEqual(["ok.jpg"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("识别块规整参数", () => {
  it("输出 16 kHz 单声道 16-bit PCM wav，只取 [startMs, endMs)", () => {
    const args = buildTranscriptionChunkArgs({
      sourcePath: "ref.mp4",
      startMs: 300_000,
      endMs: 330_000,
      outputPath: "chunk.wav.part",
    });
    expect(args[args.indexOf("-ss") + 1]).toBe("300.000");
    expect(args[args.indexOf("-t") + 1]).toBe("30.000");
    expect(args).toContain("-vn");
    expect(args[args.indexOf("-ac") + 1]).toBe("1");
    expect(args[args.indexOf("-ar") + 1]).toBe("16000");
    expect(args[args.indexOf("-c:a") + 1]).toBe("pcm_s16le");
    expect(args.slice(-3)).toEqual(["-f", "wav", "chunk.wav.part"]);
  });
});
