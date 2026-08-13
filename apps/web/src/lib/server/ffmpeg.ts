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

export type FfmpegCommandResult = {
  stdout?: string;
  stderr?: string;
};

export type FfmpegCommandOptions = {
  signal?: AbortSignal;
  timeoutMs?: number;
};

export type FfmpegCommandRunner = (
  command: string,
  args: string[],
  options?: FfmpegCommandOptions,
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

const defaultRunCommand: FfmpegCommandRunner = async (command, args, options) => {
  return execFile(command, args, {
    windowsHide: true,
    ...(options?.signal ? { signal: options.signal } : {}),
    ...(options?.timeoutMs ? { timeout: options.timeoutMs } : {}),
  });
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

export class LastFrameExtractionError extends Error {
  readonly code: LastFrameExtractionErrorCode;
  readonly attempts: number;

  constructor(code: LastFrameExtractionErrorCode, message?: string, attempts = 0) {
    super(message ?? code);
    this.name = "LastFrameExtractionError";
    this.code = code;
    this.attempts = attempts;
  }
}

export interface LastFrameArtifact {
  path: string;
  sourcePath: string;
  durationSec: number;
  positionSec: number;
  epsilonSec: number;
  attempts: number;
  sizeBytes: number;
}

export interface ExtractLastFrameInput {
  sourcePath: string;
  outputPath: string;
  /** Probe-to-frame safety margin. The first sample is max(0, duration - epsilon). */
  epsilonSec?: number;
  /** Bounded offsets from the end used when the first sample reaches EOF or is empty. */
  fallbackOffsetsSec?: number[];
  timeoutMs?: number;
  signal?: AbortSignal;
  runCommand?: FfmpegCommandRunner;
}

const DEFAULT_LAST_FRAME_EPSILON_SEC = 0.05;
const DEFAULT_LAST_FRAME_FALLBACK_OFFSETS_SEC = [0.1, 0.25, 0.5, 1];
const DEFAULT_LAST_FRAME_TIMEOUT_MS = 30_000;

function commandOutput(result: FfmpegCommandResult | unknown): string {
  if (!result || typeof result !== "object") return "";
  return String((result as FfmpegCommandResult).stdout ?? "").trim();
}

function throwIfLastFrameAborted(signal: AbortSignal | undefined, attempts = 0): void {
  if (signal?.aborted) {
    throw new LastFrameExtractionError(
      "ffmpeg_last_frame_cancelled",
      "ffmpeg_last_frame_cancelled",
      attempts,
    );
  }
}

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

function parseDuration(result: FfmpegCommandResult | unknown): number {
  const value = Number.parseFloat(commandOutput(result));
  if (!Number.isFinite(value) || value <= 0) {
    throw new LastFrameExtractionError("ffmpeg_last_frame_duration_invalid");
  }
  return value;
}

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
 * Extracts a verifiable final frame without ever publishing a partial artifact.
 * Duration is probed first, then a bounded set of end-relative positions is tried.
 * The temporary image lives beside the requested output and is atomically renamed
 * only after ffmpeg produced non-empty bytes; every failure path removes it.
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

/** Explicit alias for callers that name the produced file rather than the operation. */
export const extractLastFrameArtifact = extractLastFrame;
