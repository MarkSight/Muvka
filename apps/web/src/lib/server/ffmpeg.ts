import { execFile as execFileCallback } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  type PromoExportAspect,
  type PromoExportLocale,
  buildPromoExportFileName,
} from "./exportFilename";

export { buildPromoExportFileName } from "./exportFilename";
export type { PromoExportAspect, PromoExportLocale } from "./exportFilename";

const execFile = promisify(execFileCallback);

export type FfmpegCommandResult = {
  stdout?: string;
  stderr?: string;
};

export type FfmpegCommandRunner = (
  command: string,
  args: string[],
) => Promise<FfmpegCommandResult | unknown>;

export type FfmpegStatus =
  | { available: true; version: string }
  | { available: false; code: "ffmpeg_not_found" };

export interface CompositeSegment {
  path: string;
  kind: "cg" | "gameplay" | "card";
  /** Required when a multi-segment composite uses a timed transition preset. */
  durationSec?: number;
}

export const COMPOSITE_TRANSITION_PRESETS = ["hard_cut", "match_cut", "crossfade"] as const;
export type CompositeTransitionPreset = (typeof COMPOSITE_TRANSITION_PRESETS)[number];

type TimedCompositeTransitionPreset = Exclude<CompositeTransitionPreset, "hard_cut">;

const COMPOSITE_TRANSITION_FILTERS = {
  // The caller selects visually aligned boundaries; this is only a short, deterministic
  // approximation and deliberately does not perform automatic content matching.
  match_cut: { filter: "fadefast", durationSec: 0.1 },
  crossfade: { filter: "fade", durationSec: 0.5 },
} as const satisfies Record<
  TimedCompositeTransitionPreset,
  { filter: string; durationSec: number }
>;

export type PromoOverlayAspect = PromoExportAspect;
export type PromoOverlayAnchor = "top" | "bottom";

const PROMO_OVERLAY_SAFE_MARGINS: Record<
  PromoOverlayAspect,
  { left: number; right: number; top: number; bottom: number }
> = {
  "16:9": { left: 0.08, right: 0.08, top: 0.08, bottom: 0.08 },
  "9:16": { left: 0.08, right: 0.08, top: 0.1, bottom: 0.1 },
};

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

export interface PromoOverlayFilterInput {
  inputIndex: number;
  width: number;
  height: number;
  anchor: PromoOverlayAnchor;
}

/** Builds code-composed PNG overlay filters; model output never carries readable in-frame text. */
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

export type PromoVisualGateStatus = "pass" | "fail" | "unchecked";

export interface SampledPromoFrames {
  framePaths: string[];
  positionsSec: number[];
  gate: PromoVisualGateStatus;
  reason?: "frame_extraction_unavailable" | "vision_model_unavailable";
  checks?: unknown[];
}

function seededUnit(seed: string, index: number): number {
  let hash = 2166136261 ^ index;
  for (const char of seed) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) / 0x100000000;
}

function plannedPromoFramePositions(durationSec: number, seed: string): number[] {
  const randomPositions = [0, 1, 2].map((index) => {
    const position = durationSec * (0.1 + seededUnit(seed, index) * 0.8);
    return Number(position.toFixed(3));
  });
  return [0, Number((durationSec / 2).toFixed(3)), durationSec, ...randomPositions];
}

/** Extracts six deterministic frames and optionally sends their paths to a vision scorer. */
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

export interface AudioGraphSegment {
  inputIndex: number;
}

/**
 * Builds the promo audio chain from each segment's native synchronized audio:
 * optional adjacent crossfades, then deterministic -14 LUFS normalization.
 * There is deliberately no music input in this contract.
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

/** Build the deterministic concat or caller-selected transition graph used by the composite worker. */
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
  const audioGraph = buildAudioGraph({
    segments: input.segments.map((_, index) => ({ inputIndex: index })),
    ...(transition ? { crossfadeMs: Math.round(transition.durationSec * 1000) } : {}),
  });
  const overlayInputs = input.overlays ?? [];
  const overlayFilters: string[] = [];
  let videoOutput = "[vout]";
  for (const [index] of overlayInputs.entries()) {
    const nextOutput = `[voverlay${index}]`;
    overlayFilters.push(
      `${videoOutput}[${input.segments.length + index}:v:0]overlay=x=0:y=0:shortest=0${nextOutput}`,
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

/** Builds the fixed hook-first concat graph while reusing one body input path per output. */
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

export class FfmpegNotFoundError extends Error {
  readonly code = "ffmpeg_not_found" as const;

  constructor() {
    super("ffmpeg_not_found");
    this.name = "FfmpegNotFoundError";
  }
}

const defaultRunCommand: FfmpegCommandRunner = async (command, args) => {
  return execFile(command, args, { windowsHide: true });
};

let cachedProbe: Promise<FfmpegStatus> | null = null;

function versionFrom(result: FfmpegCommandResult | unknown): string {
  const output =
    result && typeof result === "object"
      ? `${String((result as FfmpegCommandResult).stdout ?? "")}\n${String((result as FfmpegCommandResult).stderr ?? "")}`
      : "";
  return output.match(/\bversion\s+([^\s]+)/i)?.[1] ?? "unknown";
}

async function probe(runCommand: FfmpegCommandRunner): Promise<FfmpegStatus> {
  try {
    const ffmpeg = await runCommand("ffmpeg", ["-version"]);
    await runCommand("ffprobe", ["-version"]);
    return { available: true, version: versionFrom(ffmpeg) };
  } catch {
    return { available: false, code: "ffmpeg_not_found" };
  }
}

export function clearFfmpegProbeCache(): void {
  cachedProbe = null;
}

/** Detects both system binaries once per process; it never installs or retries them. */
export function detectFfmpeg(
  options: { runCommand?: FfmpegCommandRunner } = {},
): Promise<FfmpegStatus> {
  if (!cachedProbe) cachedProbe = probe(options.runCommand ?? defaultRunCommand);
  return cachedProbe;
}

export async function requireFfmpeg(
  options: { runCommand?: FfmpegCommandRunner } = {},
): Promise<{ available: true; version: string }> {
  const status = await detectFfmpeg(options);
  if (!status.available) throw new FfmpegNotFoundError();
  return status;
}

/** Executes ffmpeg with an argument array after the deterministic availability check. */
export async function runFfmpeg(
  args: string[],
  options: { runCommand?: FfmpegCommandRunner } = {},
): Promise<FfmpegCommandResult | unknown> {
  await requireFfmpeg(options);
  return (options.runCommand ?? defaultRunCommand)("ffmpeg", [...args]);
}
