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

import { execFile as execFileCallback } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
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
   * 片段是否带音轨，默认 true。为 false（例如按「视频原生音频：静音」策略去过音轨的 H3 视频）时，
   * 合成改用等长的静音源占位音轨，必须同时给 `durationSec`；否则音频图会引用不存在的 `[i:a:0]`。
   */
  hasAudio?: boolean;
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

/** 抽帧 + 视觉评分的状态；`unchecked` 表示没评上（缺视觉服务或缺帧），不代表通过。 */
export type PromoVisualGateStatus = "pass" | "fail" | "unchecked";

/** 抽帧结果：`positionsSec` 是计划位置（单位秒），抽帧失败时 `framePaths` 为空。 */
export interface SampledPromoFrames {
  framePaths: string[];
  positionsSec: number[];
  gate: PromoVisualGateStatus;
  /** 抽帧不可用或视觉模型不可用时给出原因；`unchecked` 才带。 */
  reason?: "frame_extraction_unavailable" | "vision_model_unavailable";
  checks?: unknown[];
}

/**
 * 确定性伪随机：FNV-1a 变体，把 `seed` 与序号混成一个 [0, 1) 的数。
 * 用它而不是 `Math.random`，是为了同一 `seed` 下抽帧位置可复现。
 */
function seededUnit(seed: string, index: number): number {
  let hash = 2166136261 ^ index;
  for (const char of seed) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) / 0x100000000;
}

/**
 * 六个抽帧位置：固定取首帧、中点、末帧，再在 10%～90% 区间里按 `seed` 取三个伪随机点。
 * 前三个保证有代表性的边界帧，后三个覆盖中段可能的缺陷。位置都保留 3 位小数，单位秒。
 */
function plannedPromoFramePositions(durationSec: number, seed: string): number[] {
  const randomPositions = [0, 1, 2].map((index) => {
    const position = durationSec * (0.1 + seededUnit(seed, index) * 0.8);
    return Number(position.toFixed(3));
  });
  return [0, Number((durationSec / 2).toFixed(3)), durationSec, ...randomPositions];
}

/**
 * 抽六帧（`-ss` 定位 + `-frames:v 1` 单帧 PNG），并发跑完后再可选地交给视觉评分。
 *
 * 参数数组：`-y` 覆盖同名帧；`-ss` 放在 `-i` 前做输入定位，比输出定位快；
 * `-frames:v 1` 只取一帧。任一帧抽失败即整组按 `unchecked` 返回
 * `frame_extraction_unavailable`，已抽出的帧留在目录里不清理。
 * 评分函数抛错时同样 `unchecked`，原因是 `vision_model_unavailable`。
 */
export async function sampleFrames(input: {
  sourcePath: string;
  outputDirectory: string;
  durationSec: number;
  seed: string;
  runCommand?: FfmpegCommandRunner;
  analyze?: (framePaths: string[]) => Promise<{ gate: "pass" | "fail"; checks?: unknown[] }>;
}): Promise<SampledPromoFrames> {
  if (!input.sourcePath.trim()) throw new Error("promo_source_path_required");
  if (!input.outputDirectory.trim()) throw new Error("promo_output_directory_required");
  if (!Number.isFinite(input.durationSec) || input.durationSec <= 0) {
    throw new Error("promo_duration_invalid");
  }
  const positionsSec = plannedPromoFramePositions(input.durationSec, input.seed);
  const framePaths = positionsSec.map((_, index) =>
    join(input.outputDirectory, `frame-${index + 1}.png`),
  );

  try {
    await Promise.all(
      framePaths.map((framePath, index) =>
        (() => {
          const position = positionsSec[index];
          if (position === undefined) throw new Error("promo_frame_position_missing");
          return runFfmpeg(
            ["-y", "-ss", position.toFixed(3), "-i", input.sourcePath, "-frames:v", "1", framePath],
            { runCommand: input.runCommand },
          );
        })(),
      ),
    );
  } catch {
    return {
      framePaths: [],
      positionsSec,
      gate: "unchecked",
      reason: "frame_extraction_unavailable",
    };
  }

  if (!input.analyze) return { framePaths, positionsSec, gate: "unchecked" };
  try {
    const result = await input.analyze(framePaths);
    return { framePaths, positionsSec, gate: result.gate, checks: result.checks };
  } catch {
    return { framePaths, positionsSec, gate: "unchecked", reason: "vision_model_unavailable" };
  }
}

/** 音频链的一段输入，只需要它在 ffmpeg 输入数组里的序号。 */
export interface AudioGraphSegment {
  inputIndex: number;
}

/**
 * 拼宣传片音频链：每段先取自带同步音轨，相邻段之间可选交叉淡化，
 * 最后统一做 -14 LUFS 的确定性归一化。这份契约里刻意没有配乐输入。
 *
 * 每段滤镜 `aresample=async=1,asetpts=PTS-STARTPTS`：重采样补齐时基，并把时间戳归零，
 * 否则跨段拼接会因各自起点不同而错位。`acrossfade` 用三角曲线（`c1=tri:c2=tri`），
 * 淡化时长单位 ms，默认 120。收尾 `loudnorm=I=<targetLufs>:TP=-1.5:LRA=11`：
 * 目标响度默认 -14 LUFS（`targetLufs` 可覆盖），真峰值上限 -1.5 dBTP，响度范围 11。
 * 输出 pad 固定 `[aout]`。
 */
export function buildAudioGraph(input: {
  segments: AudioGraphSegment[];
  crossfadeMs?: number;
  targetLufs?: number;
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
    if (!Number.isInteger(segment.inputIndex) || segment.inputIndex < 0) {
      throw new Error("audio_input_index_invalid");
    }
    return `[${segment.inputIndex}:a:0]aresample=async=1,asetpts=PTS-STARTPTS[a${index}]`;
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
  filters.push(`${current}loudnorm=I=${targetLufs}:TP=-1.5:LRA=11[aout]`);
  return filters;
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
        (_, index) => `[${index}:v:0]setpts=PTS-STARTPTS[v${index}]`,
      ),
      transitionFilters: [`${concatInputs}concat=n=${input.segments.length}:v=1:a=0[vout]`],
    };
  }

  const transition = COMPOSITE_TRANSITION_FILTERS[input.transitionPreset];
  if (!transition) throw new Error("composite_transition_preset_invalid");
  const inputFilters = input.segments.map(
    (_, index) => `[${index}:v:0]settb=AVTB,setpts=PTS-STARTPTS[v${index}]`,
  );
  if (input.segments.length === 1) {
    return { inputFilters, transitionFilters: ["[v0]null[vout]"] };
  }

  const durations = input.segments.map((segment) => {
    if (segment.durationSec === undefined) {
      throw new Error("composite_segment_duration_required_for_transition");
    }
    if (!Number.isFinite(segment.durationSec) || segment.durationSec <= 0) {
      throw new Error("composite_segment_duration_invalid");
    }
    if (segment.durationSec <= transition.durationSec) {
      throw new Error("composite_segment_duration_too_short_for_transition");
    }
    return segment.durationSec;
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
    if (segment.durationSec === undefined || !(segment.durationSec > 0)) {
      throw new Error("composite_silent_segment_duration_required");
    }
    silentInputs.push([
      "-f",
      "lavfi",
      "-t",
      segment.durationSec.toFixed(3),
      "-i",
      "anullsrc=r=48000:cl=stereo",
    ]);
    return input.segments.length + silentInputs.length - 1;
  });
  const audioGraph = buildAudioGraph({
    segments: audioInputIndexes.map((inputIndex) => ({ inputIndex })),
    ...(transition ? { crossfadeMs: Math.round(transition.durationSec * 1000) } : {}),
  });
  const overlayInputs = input.overlays ?? [];
  const overlayFilters: string[] = [];
  let videoOutput = "[vout]";
  for (const [index] of overlayInputs.entries()) {
    const nextOutput = `[voverlay${index}]`;
    overlayFilters.push(
      `${videoOutput}[${input.segments.length + silentInputs.length + index}:v:0]overlay=x=0:y=0:shortest=0${nextOutput}`,
    );
    videoOutput = nextOutput;
  }
  const filter = [
    ...videoGraph.inputFilters,
    ...videoGraph.transitionFilters,
    ...audioGraph,
    ...overlayFilters,
  ].join(";");
  return [
    "-y",
    ...input.segments.flatMap((segment) => ["-i", segment.path]),
    ...silentInputs.flat(),
    ...overlayInputs.flatMap((overlay) => ["-loop", "1", "-i", overlay]),
    "-filter_complex",
    filter,
    "-map",
    videoOutput,
    "-map",
    "[aout]",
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

/** 从 `-version` 输出里提版本号；两种流都扫，取不到就返回 `unknown`。 */
function versionFrom(result: FfmpegCommandResult | unknown): string {
  const output =
    result && typeof result === "object"
      ? `${String((result as FfmpegCommandResult).stdout ?? "")}\n${String((result as FfmpegCommandResult).stderr ?? "")}`
      : "";
  return output.match(/\bversion\s+([^\s]+)/i)?.[1] ?? "unknown";
}

/**
 * 探测结果一次调用同时验 ffmpeg 与 ffprobe：只验一个会让后面用另一个时报出无关错误。
 * 任一步失败都记 `ffmpeg_not_found`，且不重试。
 */
async function probe(runCommand: FfmpegCommandRunner): Promise<FfmpegStatus> {
  try {
    const ffmpeg = await runCommand("ffmpeg", ["-version"]);
    await runCommand("ffprobe", ["-version"]);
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
  if (!cachedProbe) cachedProbe = probe(options.runCommand ?? defaultRunCommand);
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

/** 先做可用性检查再执行 ffmpeg；参数数组原样传递，返回子进程结果不做解析。 */
export async function runFfmpeg(
  args: string[],
  options: { runCommand?: FfmpegCommandRunner } = {},
): Promise<FfmpegCommandResult | unknown> {
  await requireFfmpeg(options);
  return (options.runCommand ?? defaultRunCommand)("ffmpeg", [...args]);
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
