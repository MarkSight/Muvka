/**
 * 外挂 .srt 字幕的纯构造（D-309）：时间轴来自 TTS 实测时长，不烧录进画面。
 * 期望值来自设计稿：lead 300 ms、同说话人句间 gap 250 ms、说话人切换 gap 400 ms；
 * cue 区间 [startMs, endMs)；字幕文件为 UTF-8。
 */
import { describe, expect, it } from "vitest";
import { buildSrt, formatSrtTimestamp, layoutDialogueCues } from "./deliveryTimeline";

describe("formatSrtTimestamp", () => {
  it("毫秒格式化为 HH:MM:SS,mmm", () => {
    expect(formatSrtTimestamp(0)).toBe("00:00:00,000");
    expect(formatSrtTimestamp(61_005)).toBe("00:01:01,005");
    expect(formatSrtTimestamp(3_723_450)).toBe("01:02:03,450");
  });

  it("负数或非有限数抛错", () => {
    expect(() => formatSrtTimestamp(-1)).toThrow("srt_timestamp_invalid");
    expect(() => formatSrtTimestamp(Number.NaN)).toThrow("srt_timestamp_invalid");
  });
});

describe("buildSrt", () => {
  it("按序号输出 cue，空行分隔，UTF-8 中日文原样保留，以换行结尾", () => {
    const srt = buildSrt([
      { startMs: 300, endMs: 2_100, text: "你来了。" },
      { startMs: 2_500, endMs: 4_000, text: "来ました。" },
    ]);
    expect(srt).toBe(
      "1\n00:00:00,300 --> 00:00:02,100\n你来了。\n\n2\n00:00:02,500 --> 00:00:04,000\n来ました。\n",
    );
  });

  it("乱序输入按开始时间排序；文本内空行折叠（空行会截断 cue）", () => {
    const srt = buildSrt([
      { startMs: 2_000, endMs: 3_000, text: "后" },
      { startMs: 0, endMs: 1_000, text: "第一行\n\n第二行" },
    ]);
    expect(srt).toBe(
      "1\n00:00:00,000 --> 00:00:01,000\n第一行\n第二行\n\n2\n00:00:02,000 --> 00:00:03,000\n后\n",
    );
  });

  it("空文本 cue 被丢弃；区间非法抛错", () => {
    expect(buildSrt([{ startMs: 0, endMs: 500, text: "  " }])).toBe("");
    expect(() => buildSrt([{ startMs: 500, endMs: 500, text: "x" }])).toThrow("srt_cue_invalid");
  });
});

describe("layoutDialogueCues（台词按 TTS 实测时长对齐）", () => {
  it("同一说话人：lead 300 起步，句间 gap 250", () => {
    const cues = layoutDialogueCues({
      startMs: 10_000,
      lines: [
        { speaker: "林晚", text: "你来了。", durationMs: 1_200 },
        { speaker: "林晚", text: "坐吧。", durationMs: 800 },
      ],
    });
    expect(cues).toEqual([
      { startMs: 10_300, endMs: 11_500, text: "你来了。" },
      { startMs: 11_750, endMs: 12_550, text: "坐吧。" },
    ]);
  });

  it("说话人切换：gap 加长到 400", () => {
    const cues = layoutDialogueCues({
      startMs: 0,
      lines: [
        { speaker: "林晚", text: "a", durationMs: 1_000 },
        { speaker: "苏澄", text: "b", durationMs: 1_000 },
      ],
    });
    expect(cues.map((c) => [c.startMs, c.endMs])).toEqual([
      [300, 1_300],
      [1_700, 2_700],
    ]);
  });

  it("无台词返回空数组；时长非正抛错", () => {
    expect(layoutDialogueCues({ startMs: 0, lines: [] })).toEqual([]);
    expect(() =>
      layoutDialogueCues({ startMs: 0, lines: [{ speaker: "a", text: "x", durationMs: 0 }] }),
    ).toThrow("srt_cue_invalid");
  });
});
