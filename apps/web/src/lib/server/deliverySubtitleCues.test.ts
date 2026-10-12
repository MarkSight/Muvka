/**
 * 字幕 cue 的解析与平移（D-510 合集字幕）：各集外挂 `.srt` 读回成 cue，按集在合集时间线上的起点平移后合并。
 *
 * 规格：
 *   1. `parseSrt` 是 `buildSrt` 的逆：往返不丢 cue、不改文本（多行保留）；空串得空数组。
 *   2. `shiftCues` 把每条 cue 的起止整体后移，不改文本、不改入参；负偏移或非有限偏移抛 `srt_cue_invalid`。
 *   3. 非法 SRT（时间戳坏、终点不大于起点）抛 `srt_cue_invalid`，不静默丢 cue。
 */
import { describe, expect, it } from "vitest";
import { parseSrt, shiftCues } from "./deliverySubtitleCues";
import { buildSrt } from "./deliveryTimeline";

describe("parseSrt", () => {
  it("与 buildSrt 往返一致，多行文本保留", () => {
    const cues = [
      { startMs: 300, endMs: 1300, text: "你来了" },
      { startMs: 3_600_000 + 1700, endMs: 3_600_000 + 2700, text: "第一行\n第二行" },
    ];

    expect(parseSrt(buildSrt(cues))).toEqual(cues);
    expect(parseSrt("")).toEqual([]);
  });

  it("时间戳坏或终点不大于起点：抛 srt_cue_invalid", () => {
    expect(() => parseSrt("1\n00:00:01,000 --> 00:00:00,500\nx\n")).toThrow("srt_cue_invalid");
    expect(() => parseSrt("1\nnot a time\nx\n")).toThrow("srt_cue_invalid");
  });
});

describe("shiftCues", () => {
  it("整体后移，不改入参", () => {
    const cues = [{ startMs: 300, endMs: 1300, text: "你来了" }];

    expect(shiftCues(cues, 10_500)).toEqual([{ startMs: 10_800, endMs: 11_800, text: "你来了" }]);
    expect(cues[0]?.startMs).toBe(300);
  });

  it("偏移非法抛 srt_cue_invalid", () => {
    expect(() => shiftCues([], -1)).toThrow("srt_cue_invalid");
    expect(() => shiftCues([], Number.NaN)).toThrow("srt_cue_invalid");
  });
});
