/**
 * 字幕 cue 的解析与平移（D-510）：合集字幕 = 各集外挂 `.srt` 读回后按各集起点平移再合并。
 *
 * 纯函数：不读文件。`parseSrt` 是 `deliveryTimeline.buildSrt` 的逆；非法输入一律抛 `srt_cue_invalid`，
 * 不静默丢 cue（丢字幕比报错更难发现）。
 */
import type { SubtitleCue } from "./deliveryTimeline";

const TIMESTAMP = /^(\d{2,}):(\d{2}):(\d{2}),(\d{3})$/;

function parseTimestamp(text: string): number {
  const match = TIMESTAMP.exec(text.trim());
  if (!match) throw new Error("srt_cue_invalid");
  const [, h, m, s, ms] = match;
  return ((Number(h) * 60 + Number(m)) * 60 + Number(s)) * 1000 + Number(ms);
}

/** 解析 SRT 正文；序号行忽略，区间必须 `终点 > 起点`。空串得空数组。 */
export function parseSrt(srt: string): SubtitleCue[] {
  const blocks = srt
    .replace(/\r\n/g, "\n")
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean);
  return blocks.map((block) => {
    const lines = block.split("\n");
    const timeLine = lines[1];
    const [start, end] = (timeLine ?? "").split("-->");
    if (start === undefined || end === undefined) throw new Error("srt_cue_invalid");
    const startMs = parseTimestamp(start);
    const endMs = parseTimestamp(end);
    if (endMs <= startMs) throw new Error("srt_cue_invalid");
    return { startMs, endMs, text: lines.slice(2).join("\n") };
  });
}

/** 整体后移 `offsetMs`（合集里该集的起点）；返回新数组，不改入参。偏移须是非负有限数。 */
export function shiftCues(cues: readonly SubtitleCue[], offsetMs: number): SubtitleCue[] {
  if (!Number.isFinite(offsetMs) || offsetMs < 0) throw new Error("srt_cue_invalid");
  return cues.map((cue) => ({
    startMs: cue.startMs + offsetMs,
    endMs: cue.endMs + offsetMs,
    text: cue.text,
  }));
}
