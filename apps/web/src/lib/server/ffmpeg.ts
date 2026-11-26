/**
 * ffmpeg/ffprobe 的本地调用层：探测可用性、拼参数数组、跑命令、抽末帧。
 *
 * 数据流：worker 与生成管线 → 本模块 → 系统 ffmpeg/ffprobe 子进程。
 * 不变量：
 *   1. 可用性只探测一次并缓存在进程内（`detectFfmpeg`）；`runFfmpeg` 先过这道检查，
 *      缺二进制时抛 `FfmpegNotFoundError`，不尝试安装或重试。
 *   2. 参数数组原样交给 `execFile`，不经过 shell；路径不需要转义。
 *   3. 抽末帧只在产出非空字节后原子重命名成目标路径，任何失败路径都删掉临时文件。
 * 边界：只负责组装与执行，不判断画质、不做交付门禁。
 * 单位：`durationSec`/`positionSec`/`epsilonSec` 单位秒，`timeoutMs` 单位 ms，
 * `sizeBytes` 单位 bytes，覆盖层坐标单位 px。
 * 设计来源：D-027（ffmpeg 参数逐个 flag 写意图）。
 */

import { execFile as execFileCallback, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import {
  type PromoExportAspect,
  type PromoExportLocale,
  buildPromoExportFileName,
} from "./exportFilename";

export { buildPromoExportFileName } from "./exportFilename";
export type { PromoExportAspect, PromoExportLocale } from "./exportFilename";

const execFile = promisify(execFileCallback);

/** 子进程结果里本模块用到的字段；其他字段忽略，注入的 runner 可以只回这两个。 */
export type FfmpegCommandResult = {
  stdout?: string;
  stderr?: string;
};

/** 单次命令的取消与超时选项。 */
export type FfmpegCommandOptions = {
  signal?: AbortSignal;
  /** 超时，单位 ms；到点由 runner 或调用方终止子进程。 */
  timeoutMs?: number;
};

/** 可注入的命令执行器签名；测试替身按它实现，生产用 {@link defaultRunCommand}。 */
export type FfmpegCommandRunner = (
  command: string,
  args: string[],
  options?: FfmpegCommandOptions,
) => Promise<FfmpegCommandResult | unknown>;

/** 可用性探测结果；不可用时只给 `ffmpeg_not_found`，不区分 ffmpeg 还是 ffprobe 缺失。 */
export type FfmpegStatus =
  | { available: true; version: string }
  | { available: false; code: "ffmpeg_not_found" };

/** 多段合成的输入片段；`durationSec` 只在带时长的转场预设下需要。 */
export interface CompositeSegment {
  path: string;
  kind: "cg" | "gameplay" | "card";
  /** 片段时长，单位秒；`match_cut`/`crossfade` 必须给，硬切不用。 */
  durationSec?: number;
  /**
   * 片段是否带音轨，默认 true。为 false（例如入库时按镜头音轨策略去过音轨的 H3 视频）时，
   * 合成改用等长的静音源占位音轨，必须同时给 `durationSec`；否则音频图会引用不存在的 `[i:a:0]`。
   */
  hasAudio?: boolean;
  /**
   * 裁剪入点 / 出点，单位 ms，区间 `[trimInMs, trimOutMs)`（D-508）。两者要么都给要么都不给；
   * 视频走 `trim`、音频走 `atrim`，随后时间戳归零。给了裁剪后，`durationSec`（静音占位、转场偏移）
   * 一律以裁后时长为准，调用方不必再换算。
   */
  trimInMs?: number;
  trimOutMs?: number;
}

/** 成片合成的三层混音 stem 文件路径与电平覆盖，字段含义见 {@link AudioMixLayers}。 */
export interface CompositeAudioStems {
  dialogue?: string;
  ambient?: string;
  music?: string;
  dialogueLufs?: number;
  ambientGainDb?: number;
  musicGainDb?: number;
}

/**
 * 合成转场预设：`hard_cut` 直接 concat；`match_cut`（0.1 秒近似硬切）与
 * `crossfade`（0.5 秒淡化）走 xfade，需要每段都有时长。
 */
export const COMPOSITE_TRANSITION_PRESETS = ["hard_cut", "match_cut", "crossfade"] as const;
/** 转场预设名；与 `COMPOSITE_TRANSITION_PRESETS` 同取值域。 */
export type CompositeTransitionPreset = (typeof COMPOSITE_TRANSITION_PRESETS)[number];

type TimedCompositeTransitionPreset = Exclude<CompositeTransitionPreset, "hard_cut">;

/**
 * 带时长的转场预设对应的 xfade 转场名与时长。
 * 时长（秒）是刻意短的固定近似：边界由调用方选视觉对齐点，这里不做内容匹配。
 */
const COMPOSITE_TRANSITION_FILTERS = {
  // 0.1 秒的近似硬切，用于镜头内容接近的切点
  match_cut: { filter: "fadefast", durationSec: 0.1 },
  crossfade: { filter: "fade", durationSec: 0.5 },
} as const satisfies Record<
  TimedCompositeTransitionPreset,
  { filter: string; durationSec: number }
>;

/** 叠层画幅沿用导出画幅取值域。 */
export type PromoOverlayAspect = PromoExportAspect;
/** 叠层贴边方向：贴上安全区上沿或下沿。 */
export type PromoOverlayAnchor = "top" | "bottom";

/** 叠层的安全边距（归一化比例）：横屏四边 8%，竖屏上下 10%，与交付档位一致。 */
const PROMO_OVERLAY_SAFE_MARGINS: Record<
  PromoOverlayAspect,
  { left: number; right: number; top: number; bottom: number }
> = {
  "16:9": { left: 0.08, right: 0.08, top: 0.08, bottom: 0.08 },
  "9:16": { left: 0.08, right: 0.08, top: 0.1, bottom: 0.1 },
};

/**
 * 算某画幅下的叠层安全区（像素）。画幅宽高必须是正整数，否则抛
 * `promo_overlay_frame_width_invalid`/`promo_overlay_frame_height_invalid`。
 * x/y 四舍五入、宽高向下取整，避免取整后越出画面。
 */
export function getPromoOverlaySafeZone(input: {
  aspect: PromoOverlayAspect;
  frameWidth: number;
  frameHeight: number;
}): { x: number; y: number; width: number; height: number } {
  if (!Number.isInteger(input.frameWidth) || input.frameWidth <= 0) {
    throw new Error("promo_overlay_frame_width_invalid");
  }
  if (!Number.isInteger(input.frameHeight) || input.frameHeight <= 0) {
    throw new Error("promo_overlay_frame_height_invalid");
  }
  const margins = PROMO_OVERLAY_SAFE_MARGINS[input.aspect];
  return {
    x: Math.round(input.frameWidth * margins.left),
    y: Math.round(input.frameHeight * margins.top),
    width: Math.floor(input.frameWidth * (1 - margins.left - margins.right)),
    height: Math.floor(input.frameHeight * (1 - margins.top - margins.bottom)),
  };
}

/** 一个待合成的 PNG 叠层：`inputIndex` 是它在本轮 ffmpeg 输入里的序号，宽高单位 px。 */
export interface PromoOverlayFilterInput {
  inputIndex: number;
  width: number;
  height: number;
  anchor: PromoOverlayAnchor;
}

/**
 * 拼叠层滤镜：按数组顺序串成链，每步把上一个输出 pad 当输入，最后落到 `[vout]`。
 * 叠层是代码生成的 PNG，模型输出不携带画面内文字。
 *
 * 宽高必须为正整数且不超过安全区；越界抛
 * `promo_overlay_width_outside_safe_zone`/`promo_overlay_height_outside_safe_zone`。
 * `x` 固定贴安全区左边；`y` 贴上边或下边。`shortest=0` 关掉「取最短输入」的默认行为，
 * 输出的时长由主视频决定，不因叠层图短而提前结束。
 */
export function buildOverlayFilters(input: {
  aspect: PromoOverlayAspect;
  frameWidth: number;
  frameHeight: number;
  overlays: PromoOverlayFilterInput[];
}): string[] {
  const safeZone = getPromoOverlaySafeZone(input);
  const margins = PROMO_OVERLAY_SAFE_MARGINS[input.aspect];
  let currentOutput = "[vout]";
  return input.overlays.map((overlay, index) => {
    if (!Number.isInteger(overlay.inputIndex) || overlay.inputIndex < 0) {
      throw new Error("promo_overlay_input_index_invalid");
    }
    if (!Number.isInteger(overlay.width) || overlay.width <= 0 || overlay.width > safeZone.width) {
      throw new Error("promo_overlay_width_outside_safe_zone");
    }
    if (
      !Number.isInteger(overlay.height) ||
      overlay.height <= 0 ||
      overlay.height > safeZone.height
    ) {
      throw new Error("promo_overlay_height_outside_safe_zone");
    }
    const x = safeZone.x;
    const y =
      overlay.anchor === "bottom"
        ? input.frameHeight - Math.round(input.frameHeight * margins.bottom) - overlay.height
        : safeZone.y;
    const nextOutput = `[vout_overlay_${index}]`;
    const filter = `${currentOutput}[${overlay.inputIndex}:v:0]overlay=x=${x}:y=${y}:shortest=0${nextOutput}`;
    currentOutput = nextOutput;
    return filter;
  });
}

/** 音频链的一段输入，只需要它在 ffmpeg 输入数组里的序号。 */
export interface AudioGraphSegment {
  inputIndex: number;
  /** 音频裁剪区间，秒；用于带音轨的片段随视频一起裁。 */
  trim?: { start: number; end: number };
}

/** 混音分层里的一条 stem（整集一条的预混音频），只需要它的输入序号。 */
export interface AudioMixStem {
  inputIndex: number;
}

/**
 * 三层混音（D-309）：人声 TTS / 环境与音效 / 配乐，每层是一条已按时间轴预混好的 stem。
 * 片段自带音轨仍作为底层参与（被去音轨的片段是静音占位）。三层都可省；全省等同无分层。
 */
export interface AudioMixLayers {
  dialogue?: AudioMixStem;
  ambient?: AudioMixStem;
  music?: AudioMixStem;
  /** 人声 stem 的响度目标，默认 -16 LUFS（总线 -14 LUFS，人声略低于总线以给配乐与环境留空间）。 */
  dialogueLufs?: number;
  /** 环境 / 音效相对增益，默认 -18 dB。 */
  ambientGainDb?: number;
  /** 配乐相对增益，默认 -10 dB（有人声时还会被侧链压低）。 */
  musicGainDb?: number;
}

/** 真峰值上限 -1.5 dBTP 再留 2 dB 余量给 AAC 编码的过冲：10^(-3.5/20)。 */
const TRUE_PEAK_LIMIT_LINEAR = "0.668";

/** 每条 stem 统一 48 kHz 立体声，避免 amix / 侧链在单声道与立体声之间隐式协商。 */
const STEM_FORMAT = "aresample=48000,aformat=channel_layouts=stereo";

function assertInputIndex(index: number): void {
  if (!Number.isInteger(index) || index < 0) throw new Error("audio_input_index_invalid");
}

/**
 * 分层滤镜：返回追加在 `current` 之后的滤镜与混合后的输出 pad。
 *
 * - 人声：`loudnorm` 到 `dialogueLufs`；有配乐时 `asplit` 出一路给侧链，另一路进混音；
 * - 环境：只做增益；
 * - 配乐：增益后被人声侧链压低（`sidechaincompress` 阈值 0.03、比 8:1、起音 20 ms、释放 400 ms，
 *   对话期间让位、停顿时回升）；没有人声层则不压；
 * - `amix=normalize=0:duration=first`：各路按自身电平相加不再自动除以路数，长度以片段底层为准
 *   （比画面长的 stem 被截断，短的补静音）。
 */
function buildMixLayerFilters(
  current: string,
  layers: AudioMixLayers,
): { filters: string[]; output: string } {
  const dialogueLufs = layers.dialogueLufs ?? -16;
  const ambientGainDb = layers.ambientGainDb ?? -18;
  const musicGainDb = layers.musicGainDb ?? -10;
  if (!Number.isFinite(dialogueLufs) || dialogueLufs > 0 || dialogueLufs < -100) {
    throw new Error("audio_target_lufs_invalid");
  }
  if (!Number.isFinite(ambientGainDb) || !Number.isFinite(musicGainDb)) {
    throw new Error("audio_gain_db_invalid");
  }
  const filters: string[] = [];
  const mixInputs = [current];

  const { dialogue, ambient, music } = layers;
  if (dialogue) {
    assertInputIndex(dialogue.inputIndex);
    const normalized = `[${dialogue.inputIndex}:a:0]${STEM_FORMAT},loudnorm=I=${dialogueLufs}:TP=-1.5:LRA=11,aresample=48000`;
    filters.push(
      music ? `${normalized},asplit=2[a_dialogue][a_dialogue_sc]` : `${normalized}[a_dialogue]`,
    );
    mixInputs.push("[a_dialogue]");
  }
  if (ambient) {
    assertInputIndex(ambient.inputIndex);
    filters.push(`[${ambient.inputIndex}:a:0]${STEM_FORMAT},volume=${ambientGainDb}dB[a_ambient]`);
    mixInputs.push("[a_ambient]");
  }
  if (music) {
    assertInputIndex(music.inputIndex);
    if (dialogue) {
      filters.push(
        `[${music.inputIndex}:a:0]${STEM_FORMAT},volume=${musicGainDb}dB[a_bed]`,
        "[a_bed][a_dialogue_sc]sidechaincompress=threshold=0.03:ratio=8:attack=20:release=400[a_score]",
      );
    } else {
      filters.push(`[${music.inputIndex}:a:0]${STEM_FORMAT},volume=${musicGainDb}dB[a_score]`);
    }
    mixInputs.push("[a_score]");
  }
  if (mixInputs.length === 1) return { filters, output: current };
  filters.push(
    `${mixInputs.join("")}amix=inputs=${mixInputs.length}:normalize=0:duration=first[a_mix]`,
  );
  return { filters, output: "[a_mix]" };
}

/**
 * 拼宣传片 / 成片音频链：每段先取自带同步音轨，相邻段之间可选交叉淡化，可选叠加三层混音
 * （见 {@link AudioMixLayers}），最后统一做 -14 LUFS 的确定性归一化并限幅。
 *
 * 每段滤镜 `aresample=async=1,asetpts=PTS-STARTPTS`：重采样补齐时基，并把时间戳归零，
 * 否则跨段拼接会因各自起点不同而错位。`acrossfade` 用三角曲线（`c1=tri:c2=tri`），
 * 淡化时长单位 ms，默认 120。收尾 `loudnorm=I=<targetLufs>:TP=-1.5:LRA=11`：
 * 目标响度默认 -14 LUFS（`targetLufs` 可覆盖），真峰值上限 -1.5 dBTP，响度范围 11。
 * loudnorm 单遍内部按 192 kHz 工作，故随后 `aresample=48000` 回到交付采样率，再接 `alimiter`
 * 作为真峰值的最后一道保险（`attack=5:release=50` 毫秒级，`level=disabled` 不自动抬增益）。
 * 输出 pad 固定 `[aout]`。
 */
export function buildAudioGraph(input: {
  segments: AudioGraphSegment[];
  crossfadeMs?: number;
  targetLufs?: number;
  layers?: AudioMixLayers;
  /**
   * 是否做 `loudnorm` 归一；默认 true。整条音轨已知是数字静音（所有片段都是静音占位且没有任何 stem）时传 false：
   * `loudnorm` 对近静音输入会按目标响度大幅增益，把静音放成噪声；这时只保留限幅，电平原样。
   */
  normalize?: boolean;
}): string[] {
  if (input.segments.length === 0) throw new Error("audio_segments_required");
  const crossfadeMs = input.crossfadeMs ?? 120;
  const targetLufs = input.targetLufs ?? -14;
  if (!Number.isInteger(crossfadeMs) || crossfadeMs < 0) {
    throw new Error("audio_crossfade_ms_invalid");
  }
  if (!Number.isFinite(targetLufs) || targetLufs > 0 || targetLufs < -100) {
    throw new Error("audio_target_lufs_invalid");
  }

  const filters = input.segments.map((segment, index) => {
    assertInputIndex(segment.inputIndex);
    const trim = segment.trim
      ? `atrim=start=${segment.trim.start.toFixed(3)}:end=${segment.trim.end.toFixed(3)},`
      : "";
    return `[${segment.inputIndex}:a:0]${trim}aresample=async=1,asetpts=PTS-STARTPTS[a${index}]`;
  });

  let current = "[a0]";
  if (input.segments.length > 1 && crossfadeMs > 0) {
    const duration = (crossfadeMs / 1000).toFixed(3);
    for (let index = 1; index < input.segments.length; index += 1) {
      const next = `[a_crossfade_${index}]`;
      filters.push(`${current}[a${index}]acrossfade=d=${duration}:c1=tri:c2=tri${next}`);
      current = next;
    }
  }
  if (input.layers) {
    const mixed = buildMixLayerFilters(current, input.layers);
    filters.push(...mixed.filters);
    current = mixed.output;
  }
  const normalizer = input.normalize === false ? "" : `loudnorm=I=${targetLufs}:TP=-1.5:LRA=11,`;
  filters.push(
    `${current}${normalizer}aresample=48000,alimiter=limit=${TRUE_PEAK_LIMIT_LINEAR}:level=disabled:attack=5:release=50[aout]`,
  );
  return filters;
}

/** 片段裁剪区间（秒）；两端都没给返回 null，只给一端或区间非法抛 `composite_trim_invalid`。 */
function segmentTrimSec(segment: CompositeSegment): { start: number; end: number } | null {
  const { trimInMs, trimOutMs } = segment;
  if (trimInMs === undefined && trimOutMs === undefined) return null;
  if (
    trimInMs === undefined ||
    trimOutMs === undefined ||
    !Number.isFinite(trimInMs) ||
    !Number.isFinite(trimOutMs) ||
    trimInMs < 0 ||
    trimOutMs <= trimInMs
  ) {
    throw new Error("composite_trim_invalid");
  }
  return { start: trimInMs / 1000, end: trimOutMs / 1000 };
}

/** 片段在合成里的有效时长：有裁剪取裁后长度，否则取调用方给的 `durationSec`。 */
function effectiveSegmentDurationSec(segment: CompositeSegment): number | undefined {
  const trim = segmentTrimSec(segment);
  return trim ? trim.end - trim.start : segment.durationSec;
}

/** 视频裁剪滤镜前缀（含结尾逗号）；无裁剪为空串。 */
function videoTrimPrefix(segment: CompositeSegment): string {
  const trim = segmentTrimSec(segment);
  return trim ? `trim=start=${trim.start.toFixed(3)}:end=${trim.end.toFixed(3)},` : "";
}

/**
 * 拼视频滤镜图，返回「每路输入的预处理」与「转场/拼接」两段。
 *
 * 输入 pad 是各路输入的 `[i:v:0]`，输出 pad 固定 `[vout]`。
 * 硬切走 `concat`：每路 `setpts=PTS-STARTPTS` 归零后直接顺序拼接。
 * 带时长的转场走 `xfade`：预处理多一步 `settb=AVTB` 统一时基（xfade 要求相同时间基），
 * 且每段时长必须大于转场时长，否则抛 `composite_segment_duration_too_short_for_transition`。
 * 只有一个片段时转场段退化成 `null`，不做无意义的 xfade。
 */
function buildCompositeVideoGraph(input: {
  segments: CompositeSegment[];
  transitionPreset: CompositeTransitionPreset;
}): { inputFilters: string[]; transitionFilters: string[] } {
  if (input.transitionPreset === "hard_cut") {
    const concatInputs = input.segments.map((_, index) => `[v${index}]`).join("");
    return {
      inputFilters: input.segments.map(
        (segment, index) =>
          `[${index}:v:0]${videoTrimPrefix(segment)}setpts=PTS-STARTPTS[v${index}]`,
      ),
      transitionFilters: [`${concatInputs}concat=n=${input.segments.length}:v=1:a=0[vout]`],
    };
  }

  const transition = COMPOSITE_TRANSITION_FILTERS[input.transitionPreset];
  if (!transition) throw new Error("composite_transition_preset_invalid");
  const inputFilters = input.segments.map(
    (segment, index) =>
      `[${index}:v:0]${videoTrimPrefix(segment)}settb=AVTB,setpts=PTS-STARTPTS[v${index}]`,
  );
  if (input.segments.length === 1) {
    return { inputFilters, transitionFilters: ["[v0]null[vout]"] };
  }

  const durations = input.segments.map((segment) => {
    const durationSec = effectiveSegmentDurationSec(segment);
    if (durationSec === undefined) {
      throw new Error("composite_segment_duration_required_for_transition");
    }
    if (!Number.isFinite(durationSec) || durationSec <= 0) {
      throw new Error("composite_segment_duration_invalid");
    }
    if (durationSec <= transition.durationSec) {
      throw new Error("composite_segment_duration_too_short_for_transition");
    }
    return durationSec;
  });

  // xfade 会吃掉一段重叠区，所以偏移要减去转场时长：offset = 已累计时长 - 转场时长，
  // 累计时长随之更新为 offset + 本段时长。偏移写死 3 位小数，保证参数数组稳定可断言。
  const transitionFilters: string[] = [];
  let current = "[v0]";
  let elapsedSec = durations[0] ?? 0;
  for (let index = 1; index < durations.length; index += 1) {
    const nextDurationSec = durations[index];
    if (nextDurationSec === undefined) throw new Error("composite_segment_duration_missing");
    const offsetSec = elapsedSec - transition.durationSec;
    const output = index === durations.length - 1 ? "[vout]" : `[vtransition${index}]`;
    transitionFilters.push(
      `${current}[v${index}]xfade=transition=${transition.filter}:duration=${transition.durationSec.toFixed(3)}:offset=${offsetSec.toFixed(3)}${output}`,
    );
    current = output;
    elapsedSec = offsetSec + nextDurationSec;
  }
  return { inputFilters, transitionFilters };
}

/**
 * 拼合成用的完整参数数组（硬切或调用方选的转场）。
 *
 * 逐项意图：
 * - `-y`：输出路径由调用方决定，同名时直接覆盖、不交互；
 * - 每个片段一个 `-i`；叠层 PNG 额外带 `-loop 1`（单张图当视频流循环，否则只出现一帧）；
 * - `-filter_complex`：视频图、音频图、叠层图按顺序用 `;` 连接，pad 名固定 `[vout]`/`[aout]`；
 * - `-map`：显式取滤镜图产出的视频与音频，避免 ffmpeg 自动挑选到叠层输入；
 * - `-c:v libx264`/`-c:a aac`：交付容器通用编码；
 * - `-movflags +faststart`：moov 前置，边下边播。
 * 片段数组为空抛 `composite_segments_required`。
 */
export function buildCompositeFfmpegArgs(input: {
  segments: CompositeSegment[];
  overlays?: string[];
  outputPath: string;
  transitionPreset?: CompositeTransitionPreset;
  /** 三层混音的预混 stem 文件（D-309）；排在静音源之后、叠层之前作为额外输入。 */
  stems?: CompositeAudioStems;
  /**
   * 软字幕内封（U-3）：把外挂 `.srt` 以 `mov_text` 流封进 mp4，不烧录；不传则没有字幕流。
   * `language` 为 ISO 639-2 三字母码（如 `zho`、`eng`、`jpn`）。
   */
  subtitle?: { path: string; language?: string };
}): string[] {
  if (input.segments.length === 0) throw new Error("composite_segments_required");
  const transitionPreset = input.transitionPreset ?? "hard_cut";
  const videoGraph = buildCompositeVideoGraph({ segments: input.segments, transitionPreset });
  const transition =
    transitionPreset === "hard_cut" ? undefined : COMPOSITE_TRANSITION_FILTERS[transitionPreset];
  // 无音轨的片段各配一路等长静音源，排在片段输入之后、叠层输入之前。
  const silentInputs: string[][] = [];
  const audioInputIndexes = input.segments.map((segment, index) => {
    if (segment.hasAudio !== false) return index;
    const silentSec = effectiveSegmentDurationSec(segment);
    if (silentSec === undefined || !(silentSec > 0)) {
      throw new Error("composite_silent_segment_duration_required");
    }
    silentInputs.push([
      "-f",
      "lavfi",
      "-t",
      silentSec.toFixed(3),
      "-i",
      "anullsrc=r=48000:cl=stereo",
    ]);
    return input.segments.length + silentInputs.length - 1;
  });
  // 分层 stem 依次排在静音源之后；序号按实际存在的层顺延。
  const stemInputs: string[] = [];
  const layers: AudioMixLayers = {};
  const stems = input.stems;
  for (const name of ["dialogue", "ambient", "music"] as const) {
    const path = stems?.[name];
    if (!path) continue;
    layers[name] = { inputIndex: input.segments.length + silentInputs.length + stemInputs.length };
    stemInputs.push(path);
  }
  if (stems?.dialogueLufs !== undefined) layers.dialogueLufs = stems.dialogueLufs;
  if (stems?.ambientGainDb !== undefined) layers.ambientGainDb = stems.ambientGainDb;
  if (stems?.musicGainDb !== undefined) layers.musicGainDb = stems.musicGainDb;
  const audioGraph = buildAudioGraph({
    segments: audioInputIndexes.map((inputIndex, index) => {
      const segment = input.segments[index];
      // 带音轨的片段随视频裁剪；静音占位源已按裁后时长生成，不再裁。
      const trim = segment && segment.hasAudio !== false ? segmentTrimSec(segment) : null;
      return { inputIndex, ...(trim ? { trim } : {}) };
    }),
    ...(transition ? { crossfadeMs: Math.round(transition.durationSec * 1000) } : {}),
    ...(stemInputs.length > 0 ? { layers } : {}),
    // 全部片段静音占位且没有 stem：整条音轨是数字静音，不归一（见 buildAudioGraph.normalize）。
    ...(stemInputs.length === 0 && input.segments.every((segment) => segment.hasAudio === false)
      ? { normalize: false }
      : {}),
  });
  const overlayInputs = input.overlays ?? [];
  const overlayFilters: string[] = [];
  let videoOutput = "[vout]";
  for (const [index] of overlayInputs.entries()) {
    const nextOutput = `[voverlay${index}]`;
    overlayFilters.push(
      `${videoOutput}[${input.segments.length + silentInputs.length + stemInputs.length + index}:v:0]overlay=x=0:y=0:shortest=0${nextOutput}`,
    );
    videoOutput = nextOutput;
  }
  const filter = [
    ...videoGraph.inputFilters,
    ...videoGraph.transitionFilters,
    ...audioGraph,
    ...overlayFilters,
  ].join(";");
  const subtitle = input.subtitle;
  const subtitleInputIndex =
    input.segments.length + silentInputs.length + stemInputs.length + overlayInputs.length;
  return [
    "-y",
    ...input.segments.flatMap((segment) => ["-i", segment.path]),
    ...silentInputs.flat(),
    ...stemInputs.flatMap((path) => ["-i", path]),
    ...overlayInputs.flatMap((overlay) => ["-loop", "1", "-i", overlay]),
    ...(subtitle ? ["-i", subtitle.path] : []),
    "-filter_complex",
    filter,
    "-map",
    videoOutput,
    "-map",
    "[aout]",
    // 字幕输入排在最后，序号 = 之前所有输入之和；mov_text 是 mp4 唯一通用的文本字幕流
    ...(subtitle
      ? [
          "-map",
          `${subtitleInputIndex}:s`,
          "-c:s",
          "mov_text",
          ...(subtitle.language ? ["-metadata:s:s:0", `language=${subtitle.language}`] : []),
        ]
      : []),
    "-c:v",
    "libx264",
    "-c:a",
    "aac",
    "-movflags",
    "+faststart",
    input.outputPath,
  ];
}

/**
 * 钩子片段替换：把钩子接在正片前面，两段都按硬切合成。
 * 同一份正片输入可以复用到不同钩子的输出里，所以这里只拼两段、不给转场与叠层。
 */
export function buildPromoHookSwapFfmpegArgs(input: {
  hookPath: string;
  bodyPath: string;
  outputPath: string;
}): string[] {
  if (!input.hookPath.trim()) throw new Error("promo_hook_path_required");
  if (!input.bodyPath.trim()) throw new Error("promo_body_path_required");
  if (!input.outputPath.trim()) throw new Error("promo_hook_output_path_required");
  return buildCompositeFfmpegArgs({
    segments: [
      { path: input.hookPath, kind: "cg" },
      { path: input.bodyPath, kind: "cg" },
    ],
    outputPath: input.outputPath,
  });
}

/** 系统里没有 ffmpeg/ffprobe 时抛出；`code` 固定 `ffmpeg_not_found`，调用方据此给环境提示。 */
export class FfmpegNotFoundError extends Error {
  readonly code = "ffmpeg_not_found" as const;

  constructor() {
    super("ffmpeg_not_found");
    this.name = "FfmpegNotFoundError";
  }
}

/**
 * 生产用的执行器：`execFile` 直调命令，不走 shell。
 * `windowsHide: true` 避免 Windows 上闪出控制台窗口；超时只在传了 `timeoutMs` 时才设。
 */
const defaultRunCommand: FfmpegCommandRunner = async (command, args, options) => {
  return execFile(command, args, {
    windowsHide: true,
    ...(options?.signal ? { signal: options.signal } : {}),
    ...(options?.timeoutMs ? { timeout: options.timeoutMs } : {}),
  });
};

let cachedProbe: Promise<FfmpegStatus> | null = null;

/** 把执行结果的两个流拼成一段文本；非对象结果按空串处理。 */
function outputOf(result: FfmpegCommandResult | unknown): string {
  if (!result || typeof result !== "object") return "";
  const { stdout, stderr } = result as FfmpegCommandResult;
  return `${String(stdout ?? "")}\n${String(stderr ?? "")}`;
}

/** 从 `-version` 输出里提版本号；两种流都扫，取不到就返回 `unknown`。 */
function versionFrom(result: FfmpegCommandResult | unknown): string {
  return outputOf(result).match(/\bversion\s+([^\s]+)/i)?.[1] ?? "unknown";
}

/**
 * 探测结果一次调用同时验 ffmpeg 与 ffprobe：只验一个会让后面用另一个时报出无关错误。
 * 任一步失败都记 `ffmpeg_not_found`，且不重试。
 *
 * 真实系统二进制还要验两项**能力**：交付链路固定用 `-f lavfi` 造测试源、`-c:v libx264`
 * 编码，而部分裁剪构建（如 Krita 自带的 ffmpeg）编译时去掉了 lavfi 输入与 libx264，
 * `-version` 照样成功，却在第一次真正合成时才炸，所以宁可在这里判为不可用。
 *
 * `checkCapabilities` 只对真实执行器为真。注入 `runCommand` 的调用方（测试）已经用假
 * runner 代表「工具可用」，再要求它实现 `-formats`/`-encoders` 只会把无关细节塞进业务测试。
 */
async function probe(
  runCommand: FfmpegCommandRunner,
  checkCapabilities: boolean,
): Promise<FfmpegStatus> {
  try {
    const ffmpeg = await runCommand("ffmpeg", ["-version"]);
    await runCommand("ffprobe", ["-version"]);
    if (checkCapabilities) {
      const formats = await runCommand("ffmpeg", ["-hide_banner", "-formats"]);
      if (!/\blavfi\b/.test(outputOf(formats))) {
        return { available: false, code: "ffmpeg_not_found" };
      }
      const encoders = await runCommand("ffmpeg", ["-hide_banner", "-encoders"]);
      if (!/\blibx264\b/.test(outputOf(encoders))) {
        return { available: false, code: "ffmpeg_not_found" };
      }
    }
    return { available: true, version: versionFrom(ffmpeg) };
  } catch {
    return { available: false, code: "ffmpeg_not_found" };
  }
}

/** 清掉进程内的可用性缓存，下次调用重新探测；测试或环境变更后使用。 */
export function clearFfmpegProbeCache(): void {
  cachedProbe = null;
}

/** 每进程只探测一次系统二进制（并发调用共享同一个 Promise）；不安装、不重试。 */
export function detectFfmpeg(
  options: { runCommand?: FfmpegCommandRunner } = {},
): Promise<FfmpegStatus> {
  if (!cachedProbe) {
    const injected = options.runCommand;
    cachedProbe = probe(injected ?? defaultRunCommand, injected === undefined);
  }
  return cachedProbe;
}

/** 探测并保证可用：不可用抛 {@link FfmpegNotFoundError}，可用返回带版本号的窄类型。 */
export async function requireFfmpeg(
  options: { runCommand?: FfmpegCommandRunner } = {},
): Promise<{ available: true; version: string }> {
  const status = await detectFfmpeg(options);
  if (!status.available) throw new FfmpegNotFoundError();
  return status;
}

/** ffmpeg 被调用方取消（`AbortSignal`）；`code` 稳定，调用方据此清理中间文件并按取消处理，不当失败重试。 */
export class FfmpegAbortedError extends Error {
  readonly code = "ffmpeg_aborted";

  constructor(options?: { cause?: unknown }) {
    super("ffmpeg_aborted", options);
    this.name = "FfmpegAbortedError";
  }
}

/**
 * 先做可用性检查再执行 ffmpeg；参数数组原样传递，返回子进程结果不做解析。
 * `signal` / `timeoutMs` 透传给 runner（D-508：长合片中途可停）：已取消则不启动子进程；
 * 运行中被取消（runner 抛 AbortError 或信号已置位）统一抛 {@link FfmpegAbortedError}。
 */
export async function runFfmpeg(
  args: string[],
  options: { runCommand?: FfmpegCommandRunner; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<FfmpegCommandResult | unknown> {
  if (options.signal?.aborted) throw new FfmpegAbortedError();
  await requireFfmpeg(options.runCommand ? { runCommand: options.runCommand } : {});
  if (options.signal?.aborted) throw new FfmpegAbortedError();
  const commandOptions: FfmpegCommandOptions = {
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
  };
  try {
    return await (options.runCommand ?? defaultRunCommand)("ffmpeg", [...args], commandOptions);
  } catch (error) {
    const aborted =
      options.signal?.aborted === true || (error instanceof Error && error.name === "AbortError");
    if (aborted) throw new FfmpegAbortedError({ cause: error });
    throw error;
  }
}

/** 拉片媒体处理的失败码；两者都可重试，已完成的段 / 帧由调用方的 checkpoint 保留。 */
export type BreakdownMediaErrorCode = "breakdown_scan_failed" | "breakdown_frame_failed";

export class BreakdownMediaError extends Error {
  readonly code: BreakdownMediaErrorCode;

  constructor(code: BreakdownMediaErrorCode, options?: { cause?: unknown }) {
    super(code, options);
    this.name = "BreakdownMediaError";
    this.code = code;
  }
}

/** 场景变化候选：`ptsMs` 是源媒体上的绝对时间（ms，取整），`score` 为 0～1 的帧间差异。 */
export interface SceneCandidate {
  ptsMs: number;
  score: number;
}

/** 预筛阈值取用户可选阈值的下限，使候选集对任意合法阈值都是超集。 */
export const SCENE_PREFILTER = 0.1;

/** 单段扫描超时；120 s 段在低配机上解码远低于此值。 */
export const SCENE_SCAN_TIMEOUT_MS = 10 * 60 * 1000;

/** 场景扫描时先缩到的画面高度，px；评分是归一化帧差，缩放不改变切点位置。 */
const SCENE_SCAN_HEIGHT_PX = 240;

/** 抽帧默认并发，避免长视频上百个子进程同时解码。 */
const FRAME_EXTRACT_CONCURRENCY = 2;

/**
 * 滤镜图里的路径转义：反斜杠统一成正斜杠；冒号是选项分隔符，写成 `\:`，
 * 外层单引号让反斜杠在滤镜图层保持字面，交给选项层解转义。
 */
function escapeFilterPath(path: string): string {
  return path.replaceAll("\\", "/").replaceAll(":", "\\:").replaceAll("'", "'\\''");
}

/**
 * 场景扫描参数。
 * `-ss` 在 `-i` 前做输入定位（快）；`-t` 限定解码长度；`-an` 丢音频；
 * 滤镜图：缩到 240 px 高 → `select` 只放行评分 ≥ 预筛阈值的帧（逗号需转义）→
 * `metadata=print` 把候选帧的时间戳与评分写进元数据文件，不走标准输出（避开子进程输出缓冲上限）；
 * `-f null -` 不输出画面。
 */
export function buildSceneScanArgs(input: {
  sourcePath: string;
  startMs: number;
  durationMs: number;
  prefilter: number;
  metadataPath: string;
}): string[] {
  return [
    "-y",
    "-ss",
    seconds(input.startMs),
    "-t",
    seconds(input.durationMs),
    "-i",
    input.sourcePath,
    "-an",
    "-vf",
    `scale=-2:${SCENE_SCAN_HEIGHT_PX},select='gte(scene\\,${input.prefilter})',metadata=mode=print:file='${escapeFilterPath(input.metadataPath)}'`,
    "-f",
    "null",
    "-",
  ];
}

/**
 * 解析元数据文件：成对的 `pts_time:` 行与 `lavfi.scene_score=` 行。
 * 相对时间戳加回 `offsetMs`；给了 `window` 时丢弃 `[startMs, endMs)` 之外的候选
 * （preroll 只让段首帧有前一帧可比，不产生段外切点）。
 */
export function parseSceneMetadata(
  text: string,
  offsetMs: number,
  window?: { startMs: number; endMs: number },
): SceneCandidate[] {
  const out: SceneCandidate[] = [];
  let pendingPtsMs: number | null = null;
  for (const line of text.split(/\r?\n/)) {
    const time = /pts_time:(-?[0-9.]+)/.exec(line);
    if (time) {
      pendingPtsMs = Math.round(Number(time[1]) * 1000) + offsetMs;
      continue;
    }
    const score = /lavfi\.scene_score=([0-9.eE+-]+)/.exec(line);
    if (score && pendingPtsMs !== null) {
      const value = Number(score[1]);
      const ptsMs = pendingPtsMs;
      pendingPtsMs = null;
      if (!Number.isFinite(value) || !Number.isFinite(ptsMs)) continue;
      if (window && (ptsMs < window.startMs || ptsMs >= window.endMs)) continue;
      out.push({ ptsMs, score: value });
    }
  }
  return out;
}

/**
 * 扫描 `[startMs, endMs)` 的场景变化评分。从 `startMs - prerollMs`（不小于 0）起解码；
 * 元数据文件缺失抛 `breakdown_scan_failed`；评分为空（全片静态）返回空数组，不算失败。
 * 取消透传 {@link FfmpegAbortedError}。元数据文件用完即删。
 */
export async function scanSceneScores(input: {
  sourcePath: string;
  startMs: number;
  endMs: number;
  prerollMs: number;
  prefilter: number;
  workDir: string;
  signal?: AbortSignal;
  runCommand?: FfmpegCommandRunner;
}): Promise<SceneCandidate[]> {
  const seekMs = Math.max(0, input.startMs - input.prerollMs);
  const metadataPath = join(input.workDir, `scene-${input.startMs}-${randomUUID()}.txt`);
  mkdirSync(input.workDir, { recursive: true });
  try {
    try {
      await runFfmpeg(
        buildSceneScanArgs({
          sourcePath: input.sourcePath,
          startMs: seekMs,
          durationMs: input.endMs - seekMs,
          prefilter: input.prefilter,
          metadataPath,
        }),
        {
          ...(input.runCommand ? { runCommand: input.runCommand } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
          timeoutMs: SCENE_SCAN_TIMEOUT_MS,
        },
      );
    } catch (error) {
      if (error instanceof FfmpegAbortedError || error instanceof FfmpegNotFoundError) throw error;
      throw new BreakdownMediaError("breakdown_scan_failed", { cause: error });
    }
    let text: string;
    try {
      text = readFileSync(metadataPath, "utf8");
    } catch (error) {
      throw new BreakdownMediaError("breakdown_scan_failed", { cause: error });
    }
    return parseSceneMetadata(text, seekMs, { startMs: input.startMs, endMs: input.endMs });
  } finally {
    rmSync(metadataPath, { force: true });
  }
}

/** 一帧抽取请求：`atMs` 相对源起点，`outputPath` 是目标 .jpg。 */
export interface FrameRequest {
  atMs: number;
  outputPath: string;
}

/**
 * 按时间点抽帧。每帧一次 ffmpeg：`-ss` 输入侧定位、`-frames:v 1` 只取一帧、
 * `scale` 按长边等比缩到 `maxLongEdgePx` 以内（不放大）、`-q:v 3` 为 JPEG 质量，
 * 写到 `<outputPath>.part`，非空后原子改名；目标已存在且非空则跳过（幂等续跑）。
 * 任一帧失败抛 `breakdown_frame_failed`，已改名的帧保留，失败帧的 .part 删除。
 */
export async function extractFramesAt(input: {
  sourcePath: string;
  frames: readonly FrameRequest[];
  maxLongEdgePx: number;
  signal?: AbortSignal;
  runCommand?: FfmpegCommandRunner;
  concurrency?: number;
}): Promise<void> {
  const edge = Math.max(2, Math.round(input.maxLongEdgePx));
  const queue = input.frames.filter(
    (frame) => !(existsSync(frame.outputPath) && statSync(frame.outputPath).size > 0),
  );
  let next = 0;
  let failure: unknown;
  const worker = async (): Promise<void> => {
    while (failure === undefined) {
      const frame = queue[next++];
      if (!frame) return;
      const partPath = `${frame.outputPath}.part`;
      try {
        mkdirSync(dirname(frame.outputPath), { recursive: true });
        await runFfmpeg(
          [
            "-y",
            "-ss",
            seconds(frame.atMs),
            "-i",
            input.sourcePath,
            "-frames:v",
            "1",
            "-vf",
            `scale='min(${edge},iw)':'min(${edge},ih)':force_original_aspect_ratio=decrease`,
            "-q:v",
            "3",
            "-f",
            "image2",
            partPath,
          ],
          {
            ...(input.runCommand ? { runCommand: input.runCommand } : {}),
            ...(input.signal ? { signal: input.signal } : {}),
          },
        );
        if (!existsSync(partPath) || statSync(partPath).size <= 0) {
          throw new Error("frame_output_empty");
        }
        renameSync(partPath, frame.outputPath);
      } catch (error) {
        rmSync(partPath, { force: true });
        failure ??=
          error instanceof FfmpegAbortedError || error instanceof FfmpegNotFoundError
            ? error
            : new BreakdownMediaError("breakdown_frame_failed", { cause: error });
        return;
      }
    }
  };
  const width = Math.max(1, Math.min(input.concurrency ?? FRAME_EXTRACT_CONCURRENCY, queue.length));
  await Promise.all(Array.from({ length: width }, worker));
  if (failure !== undefined) throw failure;
}

/**
 * 识别块规整参数：`[startMs, endMs)` 的 16 kHz 单声道 16-bit PCM wav。
 * `-vn` 丢视频；`-ac 1 -ar 16000` 是识别服务通用的输入规格，也把 300 s 控制在约 9.6 MB；
 * `-f wav` 显式指定容器，因为调用方写的是 `.part` 临时名。
 */
export function buildTranscriptionChunkArgs(input: {
  sourcePath: string;
  startMs: number;
  endMs: number;
  outputPath: string;
}): string[] {
  return [
    "-y",
    "-ss",
    seconds(input.startMs),
    "-t",
    seconds(input.endMs - input.startMs),
    "-i",
    input.sourcePath,
    "-vn",
    "-ac",
    "1",
    "-ar",
    "16000",
    "-c:a",
    "pcm_s16le",
    "-f",
    "wav",
    input.outputPath,
  ];
}

/** 剪辑与分桶统一的内部采样率；先重采样到它再按样本数裁剪，样本坐标才与源文件采样率无关。 */
const AUDIO_EDIT_SAMPLE_RATE = 48_000;

/** 剪辑图的一段：源的 `[startSample, endSample)`（48 kHz 样本）或一段静音。 */
export type AudioEditSegment =
  | { kind: "clip"; inputIndex: number; startSample: number; endSample: number }
  | { kind: "silence"; samples: number };

/**
 * 样本精确的剪辑图（D-1217）。
 * clip 段先 `aresample` 到 48 kHz 再 `atrim` 按样本裁剪（按秒三位小数裁剪会丢精度）；
 * 每段首尾各做 `edgeFadeSamples` 样本淡入淡出防爆音，不用交叉淡化，因为它会吃掉重叠时长，
 * 使输出样本数不可预测。倍率为 1 时输出样本数恰好等于各段样本之和，不加变速滤镜；
 * 否则在 concat 后追加单级保音高 `atempo`（区间由调用方的倍率求解保证）。
 */
export function buildAudioEditFfmpegArgs(input: {
  inputs: readonly string[];
  segments: readonly AudioEditSegment[];
  speedFactor: number;
  edgeFadeSamples: number;
  outputPath: string;
}): string[] {
  const fade = input.edgeFadeSamples;
  const lines = input.segments.map((segment, index) => {
    if (segment.kind === "silence") {
      return `anullsrc=r=${AUDIO_EDIT_SAMPLE_RATE}:cl=mono,atrim=end_sample=${segment.samples}[s${index}]`;
    }
    const length = segment.endSample - segment.startSample;
    return [
      `[${segment.inputIndex}:a:0]aresample=${AUDIO_EDIT_SAMPLE_RATE}`,
      "aformat=sample_fmts=s16:channel_layouts=mono",
      `atrim=start_sample=${segment.startSample}:end_sample=${segment.endSample}`,
      "asetpts=PTS-STARTPTS",
      `afade=t=in:ns=${fade}`,
      `afade=t=out:start_sample=${Math.max(0, length - fade)}:ns=${fade}[s${index}]`,
    ].join(",");
  });
  const labels = input.segments.map((_, index) => `[s${index}]`).join("");
  const joined = `${labels}concat=n=${input.segments.length}:v=0:a=1`;
  if (input.speedFactor === 1) {
    lines.push(`${joined}[out]`);
  } else {
    // atempo 按帧处理，会在尾部丢掉不足一帧的样本（实测约 15 ms）；这里把总长钉在理论值，
    // 丢掉的只是尾部，不足的用静音补齐，输出样本数因此可精确预测。
    const total = input.segments.reduce(
      (sum, segment) =>
        sum +
        (segment.kind === "silence" ? segment.samples : segment.endSample - segment.startSample),
      0,
    );
    const target = Math.round(total / input.speedFactor);
    lines.push(
      `${joined},atempo=${input.speedFactor},apad=whole_len=${target},atrim=end_sample=${target}[out]`,
    );
  }
  return [
    "-y",
    ...input.inputs.flatMap((path) => ["-i", path]),
    "-filter_complex",
    lines.join(";"),
    "-map",
    "[out]",
    "-c:a",
    "pcm_s16le",
    "-ar",
    String(AUDIO_EDIT_SAMPLE_RATE),
    "-ac",
    "1",
    input.outputPath,
  ];
}

/** 解码超过 `maxBytes` 时抛出；`code` 稳定，路由据此回 413。 */
export class AudioTooLongError extends Error {
  readonly code = "audio_too_long" as const;

  constructor() {
    super("audio_too_long");
    this.name = "AudioTooLongError";
  }
}

/**
 * 把音频解码成单声道 16-bit 小端 PCM（D-1216，用于波形峰值）。
 * PCM 走标准输出，`maxBuffer` 即字节上限，超限由 Node 终止子进程并转成 {@link AudioTooLongError}；
 * 参数数组直传不经 shell。取消统一抛 {@link FfmpegAbortedError}。
 */
export async function decodeMonoPcm16(
  absolutePath: string,
  options: { sampleRateHz: number; maxBytes: number; signal?: AbortSignal; timeoutMs?: number },
): Promise<Int16Array> {
  if (options.signal?.aborted) throw new FfmpegAbortedError();
  await requireFfmpeg();
  try {
    const { stdout } = await execFile(
      "ffmpeg",
      [
        "-v",
        "error",
        "-i",
        absolutePath,
        "-vn",
        "-ac",
        "1",
        "-ar",
        String(options.sampleRateHz),
        "-f",
        "s16le",
        "-",
      ],
      {
        encoding: "buffer",
        windowsHide: true,
        maxBuffer: options.maxBytes,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.timeoutMs ? { timeout: options.timeoutMs } : {}),
      },
    );
    const even = stdout.byteLength - (stdout.byteLength % 2);
    // Buffer 可能共享池内存，拷贝出独立且 2 字节对齐的缓冲再视作 Int16。
    const copy = new Uint8Array(even);
    copy.set(stdout.subarray(0, even));
    return new Int16Array(copy.buffer);
  } catch (error) {
    if (
      options.signal?.aborted === true ||
      (error instanceof Error && error.name === "AbortError")
    ) {
      throw new FfmpegAbortedError({ cause: error });
    }
    if ((error as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      throw new AudioTooLongError();
    }
    throw error;
  }
}

/** 末帧抽取的失败分类；前缀统一 `ffmpeg_last_frame_`，调用方按 code 分支。 */
export type LastFrameExtractionErrorCode =
  | "ffmpeg_last_frame_source_required"
  | "ffmpeg_last_frame_output_required"
  | "ffmpeg_last_frame_duration_invalid"
  | "ffmpeg_last_frame_epsilon_invalid"
  | "ffmpeg_last_frame_timeout"
  | "ffmpeg_last_frame_cancelled"
  | "ffmpeg_last_frame_unavailable"
  | "ffmpeg_last_frame_empty"
  | "ffmpeg_last_frame_failed";

/**
 * 末帧抽取失败。`code` 是稳定分类；`attempts` 是已尝试的位置数（输入校验阶段失败为 0），
 * 便于区分「一开始就不可用」和「试遍了所有位置都不行」。
 */
export class LastFrameExtractionError extends Error {
  readonly code: LastFrameExtractionErrorCode;
  readonly attempts: number;

  /**
   * 构造失败；`message` 缺省用 code，保证 message 非空的同时不丢分类。
   * `attempts` 由调用方在重试循环里传入。
   */
  constructor(code: LastFrameExtractionErrorCode, message?: string, attempts = 0) {
    super(message ?? code);
    this.name = "LastFrameExtractionError";
    this.code = code;
    this.attempts = attempts;
  }
}

/** 成功抽出的末帧：记录实际使用的位置与尝试次数，便于排查抽到了哪一帧。 */
export interface LastFrameArtifact {
  path: string;
  sourcePath: string;
  /** 探测到的源时长，单位秒。 */
  durationSec: number;
  /** 实际抽帧位置，单位秒。 */
  positionSec: number;
  /** 本次使用的探测余量，单位秒。 */
  epsilonSec: number;
  attempts: number;
  /** 产出文件大小，单位 bytes。 */
  sizeBytes: number;
}

/** `extractLastFrame` 的输入：源与输出路径必填，其余可覆盖默认值。 */
export interface ExtractLastFrameInput {
  sourcePath: string;
  outputPath: string;
  /** 探测到时长后往前留的安全余量，单位秒；第一次采样点是 `max(0, duration - epsilonSec)`。 */
  epsilonSec?: number;
  /** 首次采样碰到 EOF 或产出为空时，按这些由近及远的偏移（单位秒）再试。 */
  fallbackOffsetsSec?: number[];
  /** 探测与抽帧各自超时，单位 ms。 */
  timeoutMs?: number;
  signal?: AbortSignal;
  runCommand?: FfmpegCommandRunner;
}

/** 默认安全余量，单位秒；避开末帧时间戳恰好落在容器边界外的情况。 */
const DEFAULT_LAST_FRAME_EPSILON_SEC = 0.05;
/** 默认回退偏移，单位秒，由近及远；候选列表末尾还会补一个 0 兜底，那一步在 `lastFramePositions` 里加。 */
const DEFAULT_LAST_FRAME_FALLBACK_OFFSETS_SEC = [0.1, 0.25, 0.5, 1];
/** 探测与单次抽帧的默认超时，单位 ms。 */
const DEFAULT_LAST_FRAME_TIMEOUT_MS = 30_000;

/** 取命令 stdout 并去空白；结果不是对象时当空串。 */
function commandOutput(result: FfmpegCommandResult | unknown): string {
  if (!result || typeof result !== "object") return "";
  return String((result as FfmpegCommandResult).stdout ?? "").trim();
}

/** 取消即抛：在每次命令前检查，避免取消后又起一个子进程。 */
function throwIfLastFrameAborted(signal: AbortSignal | undefined, attempts = 0): void {
  if (signal?.aborted) {
    throw new LastFrameExtractionError(
      "ffmpeg_last_frame_cancelled",
      "ffmpeg_last_frame_cancelled",
      attempts,
    );
  }
}

/**
 * 跑一条末帧相关命令，统一处理超时与取消。
 *
 * 注入的 runner 可能不理会 signal，所以超时与取消各自用一个 promise 兜底，和命令结果一起
 * `Promise.race`：先落地的决定结果；catch 里再按「已超时」与「signal 已取消」归类，
 * 超时折成 `ffmpeg_last_frame_timeout`，取消折成 `ffmpeg_last_frame_cancelled`，
 * 其余原样抛给上层判重试。
 */
async function runLastFrameCommand(
  runCommand: FfmpegCommandRunner,
  command: string,
  args: string[],
  input: Pick<ExtractLastFrameInput, "signal" | "timeoutMs">,
  attempts = 0,
): Promise<FfmpegCommandResult | unknown> {
  throwIfLastFrameAborted(input.signal, attempts);
  const timeoutMs = input.timeoutMs ?? DEFAULT_LAST_FRAME_TIMEOUT_MS;
  const controller = new AbortController();
  const onAbort = () => controller.abort(input.signal?.reason);
  input.signal?.addEventListener("abort", onAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error("ffmpeg_last_frame_timeout"));
      reject(
        new LastFrameExtractionError(
          "ffmpeg_last_frame_timeout",
          "ffmpeg_last_frame_timeout",
          attempts,
        ),
      );
    }, timeoutMs);
  });
  const cancelled = input.signal
    ? new Promise<never>((_, reject) => {
        if (input.signal?.aborted) {
          reject(
            new LastFrameExtractionError(
              "ffmpeg_last_frame_cancelled",
              "ffmpeg_last_frame_cancelled",
              attempts,
            ),
          );
          return;
        }
        input.signal?.addEventListener(
          "abort",
          () =>
            reject(
              new LastFrameExtractionError(
                "ffmpeg_last_frame_cancelled",
                "ffmpeg_last_frame_cancelled",
                attempts,
              ),
            ),
          { once: true },
        );
      })
    : null;
  try {
    const commandResult = runCommand(command, args, { signal: controller.signal, timeoutMs });
    return await Promise.race(
      cancelled ? [commandResult, timeout, cancelled] : [commandResult, timeout],
    );
  } catch (error) {
    if (error instanceof LastFrameExtractionError) throw error;
    if (
      timedOut ||
      (error && typeof error === "object" && "code" in error && error.code === "ETIMEDOUT")
    ) {
      throw new LastFrameExtractionError(
        "ffmpeg_last_frame_timeout",
        "ffmpeg_last_frame_timeout",
        attempts,
      );
    }
    if (input.signal?.aborted) {
      throw new LastFrameExtractionError(
        "ffmpeg_last_frame_cancelled",
        "ffmpeg_last_frame_cancelled",
        attempts,
      );
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    input.signal?.removeEventListener("abort", onAbort);
  }
}

/** 解析 ffprobe 的时长输出（单位秒）；非有限值或 ≤0 抛 `ffmpeg_last_frame_duration_invalid`。 */
function parseDuration(result: FfmpegCommandResult | unknown): number {
  const value = Number.parseFloat(commandOutput(result));
  if (!Number.isFinite(value) || value <= 0) {
    throw new LastFrameExtractionError("ffmpeg_last_frame_duration_invalid");
  }
  return value;
}

/**
 * 生成候选位置（单位秒）：先 `duration - epsilon`，再按回退偏移由近及远，最后补 0。
 * 位置保留 3 位小数并用 Set 去重——短素材下多个偏移会算出同一个点。
 */
function lastFramePositions(
  durationSec: number,
  epsilonSec: number,
  fallbackOffsetsSec: number[],
): number[] {
  const candidates = [
    Math.max(0, durationSec - epsilonSec),
    ...fallbackOffsetsSec.map((offset) => Math.max(0, durationSec - offset)),
    0,
  ];
  return [...new Set(candidates.map((position) => Number(position.toFixed(3))))];
}

/**
 * 抽取可验证的末帧，绝不发布半成品。
 *
 * 先用 ffprobe 探时长，再按由近及远、数量有界的候选位置逐个试；临时文件放在目标同目录
 * （同卷才能原子重命名），只有 ffmpeg 产出非空字节后才 `renameSync` 成目标路径，
 * 每条失败路径都删临时文件。取消与超时不重试、直接抛；其余失败继续试下一个位置，
 * 全部试完仍失败时，若最后原因是「产出为空」就原样抛出，否则折成 `ffmpeg_last_frame_failed`。
 * 参数数组：`-y` 覆盖临时文件；`-ss` 放在 `-i` 前做输入定位（比解码后定位快）；
 * `-frames:v 1` 只取一帧；`-f image2` 指定按图片序列写出。
 */
export async function extractLastFrame(input: ExtractLastFrameInput): Promise<LastFrameArtifact> {
  if (!input.sourcePath.trim()) {
    throw new LastFrameExtractionError("ffmpeg_last_frame_source_required");
  }
  if (!input.outputPath.trim()) {
    throw new LastFrameExtractionError("ffmpeg_last_frame_output_required");
  }
  const epsilonSec = input.epsilonSec ?? DEFAULT_LAST_FRAME_EPSILON_SEC;
  if (!Number.isFinite(epsilonSec) || epsilonSec < 0) {
    throw new LastFrameExtractionError("ffmpeg_last_frame_epsilon_invalid");
  }
  const timeoutMs = input.timeoutMs ?? DEFAULT_LAST_FRAME_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new LastFrameExtractionError("ffmpeg_last_frame_timeout");
  }
  const fallbackOffsetsSec = input.fallbackOffsetsSec ?? DEFAULT_LAST_FRAME_FALLBACK_OFFSETS_SEC;
  if (
    fallbackOffsetsSec.length > 8 ||
    fallbackOffsetsSec.some((offset) => !Number.isFinite(offset) || offset < 0)
  ) {
    throw new LastFrameExtractionError("ffmpeg_last_frame_epsilon_invalid");
  }
  throwIfLastFrameAborted(input.signal);

  const runCommand = input.runCommand ?? defaultRunCommand;
  let durationSec: number;
  try {
    const probeResult = await runLastFrameCommand(
      runCommand,
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        input.sourcePath,
      ],
      { signal: input.signal, timeoutMs },
    );
    durationSec = parseDuration(probeResult);
  } catch (error) {
    if (error instanceof LastFrameExtractionError) throw error;
    throw new LastFrameExtractionError(
      "ffmpeg_last_frame_unavailable",
      "ffmpeg_last_frame_unavailable",
    );
  }

  const outputDirectory = dirname(input.outputPath);
  mkdirSync(outputDirectory, { recursive: true });
  const temporaryPath = join(outputDirectory, `.${basename(input.outputPath)}.tmp-${randomUUID()}`);
  const positionsSec = lastFramePositions(durationSec, epsilonSec, fallbackOffsetsSec);
  let attempts = 0;
  let lastFailure: unknown;
  try {
    for (const positionSec of positionsSec) {
      attempts += 1;
      throwIfLastFrameAborted(input.signal, attempts);
      rmSync(temporaryPath, { force: true });
      try {
        await runLastFrameCommand(
          runCommand,
          "ffmpeg",
          [
            "-y",
            "-ss",
            positionSec.toFixed(3),
            "-i",
            input.sourcePath,
            "-frames:v",
            "1",
            "-f",
            "image2",
            temporaryPath,
          ],
          { signal: input.signal, timeoutMs },
          attempts,
        );
        if (!existsSync(temporaryPath) || statSync(temporaryPath).size <= 0) {
          throw new LastFrameExtractionError(
            "ffmpeg_last_frame_empty",
            "ffmpeg_last_frame_empty",
            attempts,
          );
        }
        const sizeBytes = statSync(temporaryPath).size;
        renameSync(temporaryPath, input.outputPath);
        return {
          path: input.outputPath,
          sourcePath: input.sourcePath,
          durationSec,
          positionSec,
          epsilonSec,
          attempts,
          sizeBytes,
        };
      } catch (error) {
        if (
          error instanceof LastFrameExtractionError &&
          (error.code === "ffmpeg_last_frame_cancelled" ||
            error.code === "ffmpeg_last_frame_timeout")
        ) {
          throw error;
        }
        lastFailure = error;
      } finally {
        rmSync(temporaryPath, { force: true });
      }
    }
  } finally {
    rmSync(temporaryPath, { force: true });
  }
  if (
    lastFailure instanceof LastFrameExtractionError &&
    lastFailure.code === "ffmpeg_last_frame_empty"
  ) {
    throw lastFailure;
  }
  throw new LastFrameExtractionError(
    "ffmpeg_last_frame_failed",
    lastFailure instanceof Error ? lastFailure.message : "ffmpeg_last_frame_failed",
    attempts,
  );
}

/** 明确别名：参数是产物路径，语义上等价于按操作命名的 `extractLastFrame`。 */
export const extractLastFrameArtifact = extractLastFrame;

/**
 * stem 预混里的一条素材（D-416 环境床 / 音效、D-419 配乐共用）。
 * 时间轴单位 ms；`startMs` 是它在成片时间线上的起点，`durationMs` 是它在时间线上占的长度。
 */
export interface StemItem {
  path: string;
  /** 素材文件时长，ms；循环时用来算 `aloop` 的缓存采样数与读取偏移取模。 */
  fileDurationMs: number;
  startMs: number;
  durationMs: number;
  /** 是否循环铺满 `durationMs`（床、配乐为真；一次性音效为假）。 */
  loop?: boolean;
  /** 从素材内部哪个位置开始读，ms；床按时间线累计时间连续读取，跨镜头不重启。 */
  readOffsetMs?: number;
  gainDb?: number;
  fadeInMs?: number;
  fadeOutMs?: number;
}

const STEM_SAMPLE_RATE = 48000;

/**
 * 场景切换处的床交叉淡化（D-416）：除最后一条外，每条向后延长 `overlapMs` 并在末尾淡出，
 * 下一条在起点淡入同样时长，使切换处两张床重叠而不是静音缺口。输入需按 `startMs` 升序。
 */
export function withSceneCrossfade(items: StemItem[], overlapMs: number): StemItem[] {
  return items.map((item, index) => {
    const hasNext = index < items.length - 1;
    const hasPrevious = index > 0;
    return {
      ...item,
      durationMs: item.durationMs + (hasNext ? overlapMs : 0),
      ...(hasNext ? { fadeOutMs: overlapMs } : {}),
      ...(hasPrevious ? { fadeInMs: overlapMs } : {}),
    };
  });
}

const seconds = (ms: number): string => (ms / 1000).toFixed(3);

/**
 * 把一组素材预混成一条等长 stem 的 ffmpeg 参数（D-416 / D-417 / D-419）：
 * 每条素材 = 统一 48 kHz 立体声 →（循环则 `aloop` 缓存整段素材后无限重复）→ `atrim` 取
 * `[readOffset, readOffset+duration)` → 增益 → 可选淡入淡出（等功率 `qsin`）→ `adelay` 摆到时间线起点；
 * 全部 `amix normalize=0` 求和（各路按自身电平相加，不被路数稀释），`apad`+`atrim` 把整条补齐 / 截到 `totalMs`
 * （D-417：stem 时长必须等于时间线总长，零点与视频一致）。无素材输出等长静音（`anullsrc`）。
 */
export function buildStemMixFfmpegArgs(input: {
  totalMs: number;
  items: StemItem[];
  outputPath: string;
}): string[] {
  if (!Number.isFinite(input.totalMs) || input.totalMs <= 0)
    throw new Error("stem_total_ms_invalid");
  const output = [
    "-map",
    "[out]",
    "-c:a",
    "pcm_s16le",
    "-ar",
    String(STEM_SAMPLE_RATE),
    "-ac",
    "2",
  ];
  if (input.items.length === 0) {
    return [
      "-y",
      "-filter_complex",
      `anullsrc=r=${STEM_SAMPLE_RATE}:cl=stereo,atrim=duration=${seconds(input.totalMs)}[out]`,
      ...output,
      input.outputPath,
    ];
  }
  const chains = input.items.map((item, index) => {
    if (
      !item.path ||
      !(item.durationMs > 0) ||
      !(item.fileDurationMs > 0) ||
      !Number.isFinite(item.startMs) ||
      item.startMs < 0
    ) {
      throw new Error("stem_item_invalid");
    }
    const offsetMs = item.loop
      ? (item.readOffsetMs ?? 0) % item.fileDurationMs
      : (item.readOffsetMs ?? 0);
    const steps = [`[${index}:a:0]aresample=${STEM_SAMPLE_RATE}`, "aformat=channel_layouts=stereo"];
    if (item.loop) {
      // size 是要缓存循环的采样数 = 整段素材；loop=-1 无限重复，长度由随后的 atrim 截定。
      steps.push(
        `aloop=loop=-1:size=${Math.round((item.fileDurationMs * STEM_SAMPLE_RATE) / 1000)}`,
      );
    }
    steps.push(
      `atrim=start=${seconds(offsetMs)}:duration=${seconds(item.durationMs)}`,
      "asetpts=PTS-STARTPTS",
      `volume=${(item.gainDb ?? 0).toFixed(2)}dB`,
    );
    if (item.fadeInMs) {
      steps.push(`afade=t=in:st=0:d=${seconds(item.fadeInMs)}:curve=qsin`);
    }
    if (item.fadeOutMs) {
      steps.push(
        `afade=t=out:st=${seconds(Math.max(0, item.durationMs - item.fadeOutMs))}:d=${seconds(item.fadeOutMs)}:curve=qsin`,
      );
    }
    const delay = Math.round(item.startMs);
    steps.push(`adelay=${delay}|${delay}`);
    return `${steps.join(",")}[s${index}]`;
  });
  const labels = input.items.map((_, index) => `[s${index}]`).join("");
  const total = seconds(input.totalMs);
  const mix =
    input.items.length === 1
      ? `${labels}apad=whole_dur=${total},atrim=duration=${total}[out]`
      : `${labels}amix=inputs=${input.items.length}:normalize=0:duration=longest,apad=whole_dur=${total},atrim=duration=${total}[out]`;
  return [
    "-y",
    ...input.items.flatMap((item) => ["-i", item.path]),
    "-filter_complex",
    [...chains, mix].join(";"),
    ...output,
    input.outputPath,
  ];
}

// ── 成片装配：共享放大滤镜、轨成片、全片合集（成片装配入口 D-501 / D-504 / D-511）──────────

/**
 * 放大后的轻锐化：lanczos 放大会变软，`unsharp=5:5:0.45:5:5:0` 用 5×5 核、亮度锐化量 0.45（轻量档）、
 * 色度不锐化补回。`creationHdUpscale`（首页 2K 档）与轨成片共用这一串，不各写一份。
 */
export const UPSCALE_SHARPEN_FILTER = "unsharp=5:5:0.45:5:5:0";

/**
 * 「短边拉到目标、长边跟随源画幅」的放大滤镜串（含锐化）：`-2` 让另一边按源比例取偶数（h264 要求）。
 * 输出画幅由源决定，用于首页档位放大；要落到固定画框走 {@link buildTrackMasterFfmpegArgs}。
 */
export function buildShortEdgeUpscaleFilter(shortEdge: number): string {
  return `scale='if(gt(iw,ih),-2,${shortEdge})':'if(gt(iw,ih),${shortEdge},-2)':flags=lanczos,${UPSCALE_SHARPEN_FILTER}`;
}

/** 轨成片统一帧率（H3 原生 24 fps，D-309 / D-504）。 */
export const TRACK_MASTER_FPS = 24;

/**
 * 源显示比与交付画框允许的相对偏差（吸收 H3 档位的取整差）。设计稿 D-504 写 1%，但 H3 本地 768P 竖屏实际是
 * 768×1344（比例 0.5714，距 9:16 偏 1.56%），1% 会把所有真实 H3 出片挡掉，所以取 2%（中心裁切损失 ≤ 2% 边缘）。
 */
export const TRACK_MASTER_ASPECT_TOLERANCE = 0.02;

/**
 * 轨成片（D-501）：把轨的已选视频确定性变换成交付画框的中间产物。
 *
 * 逐项意图：
 * - `scale=…:force_original_aspect_ratio=increase:flags=lanczos` + `crop`：等比缩放到「刚好盖住画框」再中心裁切，
 *   不加黑边、不拉伸；源显示比与画框偏差超过 1% 抛 `aspect_mismatch`（该走 reframe，不做隐式裁切）；
 * - 源短边小于画框短边才追加 {@link UPSCALE_SHARPEN_FILTER}（放大补不出细节，只补 lanczos 的软度）；
 * - `fps=24` 统一帧率（非 24 的源重采样），`setsar=1` 方形像素，`format=yuv420p` 通用播放；
 * - `-an`：去掉模型音轨（D-307 总原则），人声 / 音效 / 配乐在合成阶段加；
 * - `libx264 -preset medium -crf 17`：画质优先的中间产物，后续合片还会再编码一次；
 * - `-movflags +faststart`：moov 前置。
 */
export function buildTrackMasterFfmpegArgs(input: {
  sourcePath: string;
  outputPath: string;
  frame: { width: number; height: number };
  /** 源视频的实际像素（ffprobe 所得），用于判断是否放大与画幅是否对得上。 */
  source: { width: number; height: number };
  fps?: number;
}): string[] {
  const { width, height } = input.frame;
  const fps = input.fps ?? TRACK_MASTER_FPS;
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    !(fps > 0)
  ) {
    throw new Error("track_master_frame_invalid");
  }
  const { width: sourceWidth, height: sourceHeight } = input.source;
  if (!(sourceWidth > 0) || !(sourceHeight > 0)) throw new Error("track_master_source_invalid");
  const targetRatio = width / height;
  if (
    Math.abs(sourceWidth / sourceHeight - targetRatio) / targetRatio >
    TRACK_MASTER_ASPECT_TOLERANCE
  ) {
    throw new Error("aspect_mismatch");
  }
  const upscale = Math.min(sourceWidth, sourceHeight) < Math.min(width, height);
  const filters = [
    `scale=${width}:${height}:force_original_aspect_ratio=increase:flags=lanczos`,
    `crop=${width}:${height}`,
    ...(upscale ? [UPSCALE_SHARPEN_FILTER] : []),
    `fps=${fps}`,
    "setsar=1",
    "format=yuv420p",
  ];
  return [
    "-y",
    "-i",
    input.sourcePath,
    "-vf",
    filters.join(","),
    "-an",
    "-c:v",
    "libx264",
    "-preset",
    "medium",
    "-crf",
    "17",
    "-movflags",
    "+faststart",
    input.outputPath,
  ];
}

/** 集间过渡（U-4 取 b，自评初值）：上一集尾淡出、黑场静音、下一集首淡入，单位秒。 */
export const SERIES_FADE_OUT_SEC = 0.3;
export const SERIES_GAP_SEC = 0.5;
export const SERIES_FADE_IN_SEC = 0.3;

/** 合集目标响度与静态增益触发容差（D-511）：偏离超过 1 LU 才补一次增益。 */
export const SERIES_TARGET_LUFS = -14;
export const SERIES_GAIN_TOLERANCE_LU = 1;

const fixed3 = (value: number): string => value.toFixed(3);

/**
 * 全片合集（D-510 / D-511）：把各集成片接成一条，集间 0.3 s 淡出 + 0.5 s 黑场静音 + 0.3 s 淡入。
 *
 * - 一次 `concat`（视频与音频同在一个滤镜里，保证两者逐段对齐）整体重编码，因为淡入淡出必须重编码；
 * - 首集只淡出、末集只淡入，单集不加过渡；
 * - 黑场 / 静音用滤镜内的 `color` / `anullsrc` 生成，不增加输入；
 * - **不做第二次 `loudnorm`**：集内已归一到 -14 LUFS，动态归一会让集与集之间出现压缩差异；
 *   需要时只由调用方按实测给一个静态 `gainDb`（单一线性系数，{@link computeSeriesGainDb}）；
 * - `-c:a aac -ar 48000`：交付音频规格；视频 `crf 18` 比轨成片略宽，成片已是二次编码。
 * 各集必须同分辨率、24 fps（轨成片保证），否则 concat 会因参数不一致失败。
 */
export function buildSeriesCompilationFfmpegArgs(input: {
  episodes: Array<{ path: string; durationSec: number }>;
  frame: { width: number; height: number };
  outputPath: string;
  /** 合集总线的静态增益 dB；缺省不加。 */
  gainDb?: number;
  /** 软字幕内封，同合片。 */
  subtitle?: { path: string; language?: string };
}): string[] {
  const count = input.episodes.length;
  if (count === 0) throw new Error("series_episodes_required");
  const minimum = SERIES_FADE_IN_SEC + SERIES_FADE_OUT_SEC;
  for (const episode of input.episodes) {
    if (!Number.isFinite(episode.durationSec) || episode.durationSec <= minimum) {
      throw new Error("series_episode_duration_invalid");
    }
  }
  const { width, height } = input.frame;
  const chains: string[] = [];
  const order: string[] = [];
  input.episodes.forEach((episode, index) => {
    const fadeIn = index > 0 ? `,fade=t=in:st=0:d=${fixed3(SERIES_FADE_IN_SEC)}` : "";
    const fadeOutStart = fixed3(episode.durationSec - SERIES_FADE_OUT_SEC);
    const fadeOut =
      index < count - 1 ? `,fade=t=out:st=${fadeOutStart}:d=${fixed3(SERIES_FADE_OUT_SEC)}` : "";
    chains.push(`[${index}:v:0]setpts=PTS-STARTPTS${fadeIn}${fadeOut}[v${index}]`);
    const audioIn = index > 0 ? `,afade=t=in:st=0:d=${fixed3(SERIES_FADE_IN_SEC)}` : "";
    const audioOut =
      index < count - 1 ? `,afade=t=out:st=${fadeOutStart}:d=${fixed3(SERIES_FADE_OUT_SEC)}` : "";
    chains.push(
      `[${index}:a:0]aresample=48000,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS${audioIn}${audioOut}[a${index}]`,
    );
    if (index > 0) {
      chains.push(
        `color=c=black:s=${width}x${height}:r=${TRACK_MASTER_FPS}:d=${fixed3(SERIES_GAP_SEC)},format=yuv420p,setsar=1[gv${index}]`,
        `anullsrc=r=48000:cl=stereo,atrim=duration=${fixed3(SERIES_GAP_SEC)}[ga${index}]`,
      );
      order.push(`[gv${index}][ga${index}]`);
    }
    order.push(`[v${index}][a${index}]`);
  });
  const hasGain = input.gainDb !== undefined && input.gainDb !== 0;
  const audioPad = hasGain ? "[acat]" : "[aout]";
  chains.push(`${order.join("")}concat=n=${count * 2 - 1}:v=1:a=1[vout]${audioPad}`);
  if (hasGain) chains.push(`[acat]volume=${fixed3(input.gainDb ?? 0)}dB[aout]`);
  const subtitle = input.subtitle;
  return [
    "-y",
    ...input.episodes.flatMap((episode) => ["-i", episode.path]),
    ...(subtitle ? ["-i", subtitle.path] : []),
    "-filter_complex",
    chains.join(";"),
    "-map",
    "[vout]",
    "-map",
    "[aout]",
    ...(subtitle
      ? [
          "-map",
          `${count}:s`,
          "-c:s",
          "mov_text",
          ...(subtitle.language ? ["-metadata:s:s:0", `language=${subtitle.language}`] : []),
        ]
      : []),
    "-c:v",
    "libx264",
    "-preset",
    "medium",
    "-crf",
    "18",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-ar",
    "48000",
    "-movflags",
    "+faststart",
    input.outputPath,
  ];
}

/** 各集在合集时间线上的起点（ms）：前面各集时长之和 + 每个集间黑场；用于平移各集字幕 cue（D-510）。 */
export function seriesEpisodeOffsetsMs(
  durationsMs: number[],
  gapMs: number = SERIES_GAP_SEC * 1000,
): number[] {
  let cursor = 0;
  return durationsMs.map((duration) => {
    const start = cursor;
    cursor += duration + gapMs;
    return start;
  });
}

/**
 * 合集静态增益（D-511）：实测整体响度偏离目标不超过容差返回 0（不动）；否则返回补足所需的单一增益 dB。
 * 未测到响度抛 `series_loudness_unmeasured`（静音或解析失败不能当通过）。
 */
export function computeSeriesGainDb(
  measuredLufs: number | null,
  target: number = SERIES_TARGET_LUFS,
  toleranceLu: number = SERIES_GAIN_TOLERANCE_LU,
): number {
  if (measuredLufs === null || !Number.isFinite(measuredLufs)) {
    throw new Error("series_loudness_unmeasured");
  }
  const delta = target - measuredLufs;
  return Math.abs(delta) <= toleranceLu ? 0 : delta;
}

/** 本地图像像素工具的失败码；探测与解码失败不可重试（输入本身有问题），编码与裁切失败按 IO 故障处理。 */
export type ImageToolErrorCode =
  | "image_probe_failed"
  | "image_decode_failed"
  | "image_encode_failed"
  | "image_crop_failed";

export class ImageToolError extends Error {
  readonly code: ImageToolErrorCode;

  constructor(code: ImageToolErrorCode, options?: { cause?: unknown }) {
    super(code, options);
    this.name = "ImageToolError";
    this.code = code;
  }
}

/** 原始像素缓冲：rgb24 每像素 3 字节、rgba 4 字节、gray 1 字节，行优先无填充。 */
export interface RawImage {
  width: number;
  height: number;
  channels: 1 | 3 | 4;
  data: Buffer;
}

export interface PixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const RAW_PIX_FMT_CHANNELS = { gray: 1, rgb24: 3, rgba: 4 } as const;

/** 单次图像子进程的 stdout 上限：覆盖 4096×4096 rgba（约 64 MB）并留余量。 */
const IMAGE_PROCESS_MAX_BYTES = 256 * 1024 * 1024;

/**
 * 以二进制管道跑一次 ffmpeg / ffprobe：stdout 收成 Buffer，可选从 stdin 喂数据。
 * 不复用 `runFfmpeg`：它的 runner 约定 stdout 是字符串，会破坏原始像素字节。
 */
async function runImageProcess(
  command: "ffmpeg" | "ffprobe",
  args: string[],
  options: { stdin?: Buffer; signal?: AbortSignal },
): Promise<Buffer> {
  if (options.signal?.aborted) throw new FfmpegAbortedError();
  await requireFfmpeg();
  return new Promise<Buffer>((resolve, reject) => {
    const child = spawn(command, args, {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let overflow = false;
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > IMAGE_PROCESS_MAX_BYTES) {
        overflow = true;
        child.kill();
        return;
      }
      chunks.push(chunk);
    });
    // stderr 只需要排空，避免管道写满卡住子进程
    child.stderr.on("data", () => undefined);
    child.stdin.on("error", () => undefined);
    child.on("error", (error) => {
      reject(
        options.signal?.aborted || error.name === "AbortError"
          ? new FfmpegAbortedError({ cause: error })
          : error,
      );
    });
    child.on("close", (code) => {
      if (overflow) reject(new Error("image_process_output_too_large"));
      else if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new Error(`${command}_exit_${code}`));
    });
    if (options.stdin) child.stdin.end(options.stdin);
    else child.stdin.end();
  });
}

function rethrowUnlessTool(error: unknown, code: ImageToolErrorCode): never {
  if (error instanceof FfmpegAbortedError || error instanceof FfmpegNotFoundError) throw error;
  throw new ImageToolError(code, { cause: error });
}

/** ffprobe 的容器名：静态图为 *_pipe 或 image2；视频与音频容器不算图片。 */
const IMAGE_FORMAT_NAME = /^(?:image2|[a-z0-9]+_pipe)$/;

/** 读图片宽高（像素）；非图片或读不出抛 `image_probe_failed`。 */
export async function probeImageDimensions(
  path: string,
  signal?: AbortSignal,
): Promise<{ width: number; height: number }> {
  try {
    const out = await runImageProcess(
      "ffprobe",
      [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=width,height:format=format_name",
        "-of",
        "json",
        path,
      ],
      signal ? { signal } : {},
    );
    const parsed = JSON.parse(out.toString("utf8")) as {
      streams?: { width?: number; height?: number }[];
      format?: { format_name?: string };
    };
    const stream = parsed.streams?.[0];
    const formatName = parsed.format?.format_name ?? "";
    if (
      !stream?.width ||
      !stream.height ||
      !formatName.split(",").every((name) => IMAGE_FORMAT_NAME.test(name))
    ) {
      throw new Error("not_an_image");
    }
    return { width: stream.width, height: stream.height };
  } catch (error) {
    return rethrowUnlessTool(error, "image_probe_failed");
  }
}

/**
 * 解码为原始像素；可选按 lanczos 缩放到指定尺寸（宽高必须同时给）。
 * `-f rawvideo` 直接把像素写到 stdout，字节数不等于 宽*高*通道 视为解码失败。
 */
export async function decodeImageRaw(
  path: string,
  opts: { pixFmt: "rgb24" | "rgba" | "gray"; width?: number; height?: number },
  signal?: AbortSignal,
): Promise<RawImage> {
  const channels = RAW_PIX_FMT_CHANNELS[opts.pixFmt];
  try {
    const target =
      opts.width && opts.height
        ? { width: opts.width, height: opts.height }
        : await probeImageDimensions(path, signal);
    const scale =
      opts.width && opts.height ? ["-vf", `scale=${opts.width}:${opts.height}:flags=lanczos`] : [];
    const data = await runImageProcess(
      "ffmpeg",
      [
        "-v",
        "error",
        "-i",
        path,
        "-frames:v",
        "1",
        ...scale,
        "-pix_fmt",
        opts.pixFmt,
        "-f",
        "rawvideo",
        "pipe:1",
      ],
      signal ? { signal } : {},
    );
    if (data.length !== target.width * target.height * channels) {
      throw new Error("raw_size_mismatch");
    }
    return { width: target.width, height: target.height, channels, data };
  } catch (error) {
    if (error instanceof ImageToolError) throw error;
    return rethrowUnlessTool(error, "image_decode_failed");
  }
}

/**
 * rgb24 原始像素无损编码为 PNG。`-n` 让 ffmpeg 在目标已存在时拒绝覆盖（独占创建）；
 * 失败只删本次创建的半成品，不碰事先就存在的文件。
 */
export async function encodeRawImagePng(
  raw: RawImage,
  outPath: string,
  signal?: AbortSignal,
): Promise<void> {
  if (raw.channels !== 3 || existsSync(outPath)) throw new ImageToolError("image_encode_failed");
  try {
    mkdirSync(dirname(outPath), { recursive: true });
    await runImageProcess(
      "ffmpeg",
      [
        "-v",
        "error",
        "-n",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "-s",
        `${raw.width}x${raw.height}`,
        "-i",
        "pipe:0",
        "-frames:v",
        "1",
        "-c:v",
        "png",
        "-f",
        "image2",
        outPath,
      ],
      { stdin: raw.data, ...(signal ? { signal } : {}) },
    );
  } catch (error) {
    rmSync(outPath, { force: true });
    return rethrowUnlessTool(error, "image_encode_failed");
  }
}

/**
 * 按矩形列表裁出多张 PNG：一次子进程，`split` 复用同一份解码结果，输出顺序 = rects 顺序。
 * `-update 1` 告诉 image2 单帧输出不需要序号模板；`-y` 使重试幂等。
 */
export async function cropImageRects(
  path: string,
  rects: readonly PixelRect[],
  outPaths: readonly string[],
  signal?: AbortSignal,
): Promise<void> {
  if (rects.length === 0 || rects.length !== outPaths.length) {
    throw new ImageToolError("image_crop_failed");
  }
  try {
    for (const out of outPaths) mkdirSync(dirname(out), { recursive: true });
    const splitLabels = rects.map((_, i) => `[s${i}]`).join("");
    const graph = [
      `[0:v]split=${rects.length}${splitLabels}`,
      ...rects.map((r, i) => `[s${i}]crop=${r.width}:${r.height}:${r.x}:${r.y}[o${i}]`),
    ].join(";");
    const maps = outPaths.flatMap((out, i) => [
      "-map",
      `[o${i}]`,
      "-frames:v",
      "1",
      "-update",
      "1",
      "-c:v",
      "png",
      "-f",
      "image2",
      out,
    ]);
    await runImageProcess(
      "ffmpeg",
      ["-v", "error", "-y", "-i", path, "-filter_complex", graph, ...maps],
      signal ? { signal } : {},
    );
  } catch (error) {
    for (const out of outPaths) rmSync(out, { force: true });
    return rethrowUnlessTool(error, "image_crop_failed");
  }
}

/**
 * 兼容预览副本的转码参数（浏览器放不了的媒体生成一份可播放的副本，原文件始终是交付源）。
 * `output` 由调用方传临时名（如 `.part`），所以每种形态都用 `-f` 显式指定封装，写完再原子改名。
 */
export function buildCompatPreviewArgs(input: {
  kind: "image" | "video" | "audio";
  input: string;
  output: string;
}): string[] {
  const head = ["-y", "-i", input.input];
  if (input.kind === "image") {
    // 只取第一帧；png 无损，保持原分辨率
    return [...head, "-frames:v", "1", "-c:v", "png", "-f", "image2", input.output];
  }
  if (input.kind === "audio") {
    // -vn 丢封面等视频流；aac 双声道是浏览器通用组合；ipod 封装即 m4a
    return [...head, "-vn", "-c:a", "aac", "-ac", "2", "-f", "ipod", input.output];
  }
  return [
    ...head,
    "-map",
    "0:v:0",
    // 末尾 ? 让没有音轨的源不报错
    "-map",
    "0:a:0?",
    // libx264 + yuv420p 是所有浏览器都能解的 8 位 4:2:0；yuv420p 要求偶数宽高，所以只把奇数取偶，不缩放
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-vf",
    "scale=trunc(iw/2)*2:trunc(ih/2)*2",
    "-c:a",
    "aac",
    "-ac",
    "2",
    // moov 前置，边下边播
    "-movflags",
    "+faststart",
    "-f",
    "mp4",
    input.output,
  ];
}
