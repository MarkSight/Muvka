/**
 * 镜头对白预混的排布与 ffmpeg 参数（D-309 镜头对白预混）。
 *
 * 规格：
 *   1. 每句起点 = 片头留白 + 前面各句实测时长 + 句间间隙；同一说话人用短间隙，换人用长间隙，台词不重叠。
 *   2. 预混参数：每句重采样到 48 kHz 单声道、按起点延迟后叠加，输出 wav；不做响度处理（响度归交付总线）。
 *   3. 起点按整毫秒取整，不出现小数延迟参数。
 */
import { describe, expect, it } from "vitest";
import { buildDialoguePremixFfmpegArgs, layoutDialogueLines } from "./shotDialoguePremix";

describe("layoutDialogueLines", () => {
  it("同一说话人用短间隙，换人用长间隙，片头留白在最前", () => {
    const placed = layoutDialogueLines([
      { ms: 1200, speaker: "a" },
      { ms: 2000, speaker: "a" },
      { ms: 1500, speaker: "b" },
    ]);

    expect(placed).toEqual([
      { startMs: 300, endMs: 1500 },
      { startMs: 1750, endMs: 3750 },
      { startMs: 4150, endMs: 5650 },
    ]);
  });

  it("没有台词返回空数组", () => {
    expect(layoutDialogueLines([])).toEqual([]);
  });
});

describe("buildDialoguePremixFfmpegArgs", () => {
  it("每句延迟到自己的起点后叠加，输出 48k 单声道 wav", () => {
    const args = buildDialoguePremixFfmpegArgs({
      lines: [
        { path: "/a/l1.mp3", startMs: 300 },
        { path: "/a/l2.mp3", startMs: 1750.4 },
      ],
      outputPath: "/a/premix.wav",
    });

    expect(args.filter((a) => a === "-i")).toHaveLength(2);
    expect(args.slice(args.indexOf("-i"), args.indexOf("-i") + 2)).toEqual(["-i", "/a/l1.mp3"]);
    const graph = args[args.indexOf("-filter_complex") + 1] ?? "";
    expect(graph).toContain("[0:a]aresample=48000");
    expect(graph).toContain("adelay=300:all=1[d0]");
    expect(graph).toContain("adelay=1750:all=1[d1]");
    expect(graph).toContain("amix=inputs=2:normalize=0:dropout_transition=0");
    expect(args).toContain("pcm_s16le");
    expect(args[args.length - 1]).toBe("/a/premix.wav");
    expect(args.some((a) => a.includes("loudnorm"))).toBe(false);
  });

  it("没有台词行时拒绝生成参数", () => {
    expect(() => buildDialoguePremixFfmpegArgs({ lines: [], outputPath: "/a/p.wav" })).toThrow(
      "dialogue_premix_no_lines",
    );
  });
});
