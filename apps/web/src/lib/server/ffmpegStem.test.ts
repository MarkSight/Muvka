/**
 * 环境 / 音效 / 配乐 stem 预混的参数构建（D-416 / D-419）：纯参数断言，不依赖本机 ffmpeg。
 * 期望来自设计稿：床循环铺满、按累计时间取读取偏移（不在剪切点重启）、场景切换 300 ms 交叉淡化、
 * 音效按 atMs 摆放、配乐段首淡入 1.5 s / 段尾淡出 2.0 s、整条补齐到时间线总长（D-417）。
 */
import { describe, expect, it } from "vitest";
import { buildStemMixFfmpegArgs, withSceneCrossfade } from "./ffmpeg";

function filterOf(args: string[]): string {
  const filter = args[args.indexOf("-filter_complex") + 1];
  if (!filter) throw new Error("filter_complex_missing");
  return filter;
}

describe("环境 / 音效 / 配乐 stem 预混参数（D-416 / D-419）", () => {
  const bed = {
    path: "bed.wav",
    fileDurationMs: 24_000,
    loop: true,
    startMs: 0,
    durationMs: 5000,
    readOffsetMs: 2000,
    gainDb: -18,
  };

  it("环境床：循环 → 从读取偏移裁段 → 增益 → 延时到时间线起点，整条补齐到总长", () => {
    const args = buildStemMixFfmpegArgs({ totalMs: 8000, items: [bed], outputPath: "amb.wav" });
    const filter = filterOf(args);
    expect(filter).toContain(
      "[0:a:0]aresample=48000,aformat=channel_layouts=stereo,aloop=loop=-1:size=1152000,atrim=start=2.000:duration=5.000,asetpts=PTS-STARTPTS,volume=-18.00dB,adelay=0|0[s0]",
    );
    expect(filter).toContain("[s0]apad=whole_dur=8.000,atrim=duration=8.000[out]");
    expect(args).toEqual(expect.arrayContaining(["-map", "[out]", "-ar", "48000", "-ac", "2"]));
    expect(args[args.length - 1]).toBe("amb.wav");
  });

  it("读取偏移按素材时长取模（床连续播放跨过循环点）", () => {
    const filter = filterOf(
      buildStemMixFfmpegArgs({
        totalMs: 8000,
        items: [{ ...bed, readOffsetMs: 26_000 }],
        outputPath: "o.wav",
      }),
    );
    expect(filter).toContain("atrim=start=2.000:duration=5.000");
  });

  it("音效：不循环，按 atMs 延时，淡出可选；多路 amix normalize=0", () => {
    const args = buildStemMixFfmpegArgs({
      totalMs: 10_000,
      items: [
        bed,
        {
          path: "door.wav",
          fileDurationMs: 1300,
          startMs: 3200,
          durationMs: 1300,
          gainDb: -3,
          fadeOutMs: 100,
        },
      ],
      outputPath: "o.wav",
    });
    const filter = filterOf(args);
    expect(filter).toContain(
      "[1:a:0]aresample=48000,aformat=channel_layouts=stereo,atrim=start=0.000:duration=1.300,asetpts=PTS-STARTPTS,volume=-3.00dB,afade=t=out:st=1.200:d=0.100:curve=qsin,adelay=3200|3200[s1]",
    );
    expect(filter).toContain(
      "[s0][s1]amix=inputs=2:normalize=0:duration=longest,apad=whole_dur=10.000,atrim=duration=10.000[out]",
    );
    expect(args.filter((arg) => arg === "-i")).toHaveLength(2);
  });

  it("配乐：段首淡入 / 段尾淡出", () => {
    const filter = filterOf(
      buildStemMixFfmpegArgs({
        totalMs: 60_000,
        items: [
          {
            path: "bgm.wav",
            fileDurationMs: 40_000,
            loop: true,
            startMs: 10_000,
            durationMs: 30_000,
            gainDb: -10,
            fadeInMs: 1500,
            fadeOutMs: 2000,
          },
        ],
        outputPath: "m.wav",
      }),
    );
    expect(filter).toContain(
      "afade=t=in:st=0:d=1.500:curve=qsin,afade=t=out:st=28.000:d=2.000:curve=qsin,adelay=10000|10000",
    );
  });

  it("无素材：输出等长静音", () => {
    const filter = filterOf(
      buildStemMixFfmpegArgs({ totalMs: 3000, items: [], outputPath: "silent.wav" }),
    );
    expect(filter).toBe("anullsrc=r=48000:cl=stereo,atrim=duration=3.000[out]");
  });

  it("非法输入抛错", () => {
    expect(() => buildStemMixFfmpegArgs({ totalMs: 0, items: [], outputPath: "o.wav" })).toThrow(
      "stem_total_ms_invalid",
    );
    expect(() =>
      buildStemMixFfmpegArgs({
        totalMs: 1000,
        items: [{ ...bed, durationMs: 0 }],
        outputPath: "o.wav",
      }),
    ).toThrow("stem_item_invalid");
  });

  it("场景切换交叉淡化：前一条床向后延长 overlap 并淡出，后一条淡入", () => {
    const next = { ...bed, path: "bed2.wav", startMs: 5000 };
    const [a, b] = withSceneCrossfade([bed, next], 300);
    expect(a?.durationMs).toBe(5300);
    expect(a?.fadeOutMs).toBe(300);
    expect(b?.fadeInMs).toBe(300);
    expect(b?.durationMs).toBe(5000);
  });
});
