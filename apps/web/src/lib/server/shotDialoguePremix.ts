/**
 * 镜头对白预混（D-309）：把一个镜头里逐句合成的台词按时间轴排成一条单声道 wav。
 *
 * 数据通道：`runTtsGeneration` 逐句合成并实测时长 → {@link layoutDialogueLines} 排起点 →
 * {@link buildDialoguePremixFfmpegArgs} 叠成预混 → 分镜的 `audioPath`；后续它既是视频模型的驱动音频，
 * 也是成片对白 stem 的镜头级素材。
 * 边界：纯函数，不读写文件、不跑 ffmpeg。预混不做响度处理（逐句 loudnorm 与总线响度归交付混音）。
 */
import { DEFAULT_SHOT_AUDIO_TIMING, type ShotTimingOptions } from "./shotAudioPlan";

export interface DialogueLineDuration {
  /** 台词实测时长，毫秒。 */
  ms: number;
  /** 说话人键，换人与否决定间隙长短。 */
  speaker: string;
}

export interface PlacedDialogueLine {
  startMs: number;
  endMs: number;
}

/**
 * 每句台词在镜头内的起止时刻：片头留白 + 前面各句 + 句间间隙（同人 `gapMs`、换人 `speakerSwitchGapMs`）。
 * 间隙口径与 `planShotTiming` 的需时公式一致，所以排布总长不会超过镜头时长计划。
 */
export function layoutDialogueLines(
  lines: readonly DialogueLineDuration[],
  timing: Pick<
    ShotTimingOptions,
    "leadMs" | "gapMs" | "speakerSwitchGapMs"
  > = DEFAULT_SHOT_AUDIO_TIMING,
): PlacedDialogueLine[] {
  let cursor = timing.leadMs;
  return lines.map((line, index) => {
    const previous = lines[index - 1];
    if (previous) {
      cursor += previous.speaker === line.speaker ? timing.gapMs : timing.speakerSwitchGapMs;
    }
    const placed = { startMs: cursor, endMs: cursor + line.ms };
    cursor = placed.endMs;
    return placed;
  });
}

export interface PremixInputLine {
  path: string;
  startMs: number;
}

/** 预混的 ffmpeg 参数：每句统一到 48 kHz 单声道、按起点延迟，再叠加输出 pcm wav。 */
export function buildDialoguePremixFfmpegArgs(input: {
  lines: readonly PremixInputLine[];
  outputPath: string;
}): string[] {
  if (input.lines.length === 0) throw new Error("dialogue_premix_no_lines");
  const inputs = input.lines.flatMap((line) => ["-i", line.path]);
  const delayed = input.lines.map(
    (line, index) =>
      `[${index}:a]aresample=48000,aformat=channel_layouts=mono,adelay=${Math.round(line.startMs)}:all=1[d${index}]`,
  );
  const labels = input.lines.map((_line, index) => `[d${index}]`).join("");
  const mix = `${labels}amix=inputs=${input.lines.length}:normalize=0:dropout_transition=0[out]`;
  return [
    "-y",
    ...inputs,
    "-filter_complex",
    [...delayed, mix].join(";"),
    "-map",
    "[out]",
    "-c:a",
    "pcm_s16le",
    "-ar",
    "48000",
    input.outputPath,
  ];
}
