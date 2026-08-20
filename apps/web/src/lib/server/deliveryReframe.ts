import type { DeliveryGateAssertionEvaluation } from "./deliveryGateAssertion";
import {
  type DeliveryProfile,
  type DeliverySafeArea,
  type MasterReframeSource,
  resolveDeliveryProfile,
} from "./deliveryProfiles";
import { type FfmpegCommandResult, type FfmpegCommandRunner, runFfmpeg } from "./ffmpeg";

export const DELIVERY_REFRAME_STRATEGIES = ["crop", "fit", "pad"] as const;
export type DeliveryReframeStrategy = (typeof DELIVERY_REFRAME_STRATEGIES)[number];

export const DELIVERY_REFRAME_ROTATIONS = [0, 90, 180, 270] as const;
export type DeliveryReframeRotation = (typeof DELIVERY_REFRAME_ROTATIONS)[number];

/** A crop rectangle is expressed against the presentation-oriented master frame. */
export interface NormalizedCropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Focal points are normalized coordinates and are evaluated at the requested media timestamp. */
export interface ReframeFocalKeyframe {
  timeSec: number;
  x: number;
  y: number;
}

export interface DeliveryReframeMaster extends MasterReframeSource {
  sourcePath: string;
  width: number;
  height: number;
  rotation?: DeliveryReframeRotation;
  durationSec?: number;
}

export interface DeliveryReframeInput {
  profileId: string;
  mode?: "native_generate" | "master_reframe" | null;
  master?: DeliveryReframeMaster | null;
  strategy?: DeliveryReframeStrategy;
  cropRect?: NormalizedCropRect;
  focalKeyframes?: ReframeFocalKeyframe[];
  /** Creation is permitted only after the shared, current delivery assertion has allowed it. */
  gateAssertion?: DeliveryGateAssertionEvaluation;
  outputPath?: string;
}

export interface DeliverySafeAreaPixels {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface NativeDeliveryPassthrough {
  kind: "native_passthrough";
  profile: DeliveryProfile;
  safeArea: DeliverySafeAreaPixels;
}

export interface MasterReframePlan {
  kind: "master_reframe";
  profile: DeliveryProfile;
  strategy: DeliveryReframeStrategy;
  sourcePath: string;
  outputPath: string;
  rotation: DeliveryReframeRotation;
  cropRect: NormalizedCropRect | null;
  focalKeyframes: ReframeFocalKeyframe[];
  safeArea: DeliverySafeAreaPixels;
  filters: string[];
  args: string[];
}

export type DeliveryReframePlan = NativeDeliveryPassthrough | MasterReframePlan;

export class DeliveryReframeError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "DeliveryReframeError";
  }
}

/** Recomputes the profile's normalized safe area after its final dimensions are known. */
export function deliverySafeAreaPixels(
  profile: Pick<DeliveryProfile, "resolution" | "safeArea">,
): DeliverySafeAreaPixels {
  const { resolution, safeArea } = profile;
  validateSafeArea(safeArea);
  return {
    x: Math.round(resolution.width * safeArea.left),
    y: Math.round(resolution.height * safeArea.top),
    width: Math.floor(resolution.width * (1 - safeArea.left - safeArea.right)),
    height: Math.floor(resolution.height * (1 - safeArea.top - safeArea.bottom)),
  };
}

/** Interpolates a focal path without inventing a focus point when none was supplied. */
export function focalPointAt(
  keyframes: readonly ReframeFocalKeyframe[],
  timeSec: number,
): { x: number; y: number } | null {
  if (keyframes.length === 0) return null;
  const first = keyframes.at(0);
  const last = keyframes.at(-1);
  if (!first || !last) return null;
  if (timeSec <= first.timeSec) return pointOf(first);
  if (timeSec >= last.timeSec) return pointOf(last);
  for (let index = 1; index < keyframes.length; index += 1) {
    const right = keyframes.at(index);
    const left = keyframes.at(index - 1);
    if (!right || !left) continue;
    if (timeSec <= right.timeSec) {
      const progress = (timeSec - left.timeSec) / (right.timeSec - left.timeSec);
      return {
        x: left.x + (right.x - left.x) * progress,
        y: left.y + (right.y - left.y) * progress,
      };
    }
  }
  return pointOf(last);
}

/**
 * Separates legacy native delivery from an explicit master transform. Native delivery never
 * receives a source path or an ffmpeg plan. Master delivery requires both sufficient source
 * quality and the shared current gate assertion, so stale or unchecked evidence cannot leak in.
 */
export function buildDeliveryReframePlan(input: DeliveryReframeInput): DeliveryReframePlan {
  const resolved = resolveDeliveryProfile({
    profileId: input.profileId,
    mode: input.mode,
    master: input.master,
  });
  const safeArea = deliverySafeAreaPixels(resolved.profile);
  if (resolved.mode === "native_generate") {
    return { kind: "native_passthrough", profile: resolved.profile, safeArea };
  }

  const master = input.master;
  if (!master) throw new DeliveryReframeError("delivery_master_required");
  assertCurrentDeliveryGate(input.gateAssertion);
  validateMaster(master);
  const strategy = input.strategy ?? "fit";
  if (!isStrategy(strategy)) throw new DeliveryReframeError("delivery_reframe_strategy_invalid");
  const keyframes = input.focalKeyframes ?? [];
  validateFocalKeyframes(keyframes, master.durationSec);
  const rotation = master.rotation ?? 0;
  const dimensions = orientedDimensions(master.width, master.height, rotation);
  const cropRect =
    strategy === "crop"
      ? resolveCropRect(input.cropRect, dimensions, resolved.profile, keyframes, master.durationSec)
      : null;
  const filters = buildFilters({
    strategy,
    rotation,
    dimensions,
    profile: resolved.profile,
    cropRect,
    keyframes,
    durationSec: master.durationSec,
  });
  const outputPath = nonBlank(input.outputPath, "delivery_reframe_output_required");
  return {
    kind: "master_reframe",
    profile: resolved.profile,
    strategy,
    sourcePath: master.sourcePath,
    outputPath,
    rotation,
    cropRect,
    focalKeyframes: [...keyframes],
    safeArea,
    filters,
    args: buildFfmpegArgs(master.sourcePath, outputPath, filters),
  };
}

/** Uses the injectable argument-array runner; native output deliberately makes no media call. */
export async function executeDeliveryReframe(
  plan: DeliveryReframePlan,
  options: { runCommand?: FfmpegCommandRunner } = {},
): Promise<FfmpegCommandResult | unknown | null> {
  if (plan.kind === "native_passthrough") return null;
  return runFfmpeg(plan.args, options);
}

export function assertCurrentDeliveryGate(
  evaluation: DeliveryGateAssertionEvaluation | undefined,
): asserts evaluation is DeliveryGateAssertionEvaluation {
  if (!evaluation?.allowed) throw new DeliveryReframeError("delivery_reframe_gate_not_current");
}

function buildFfmpegArgs(sourcePath: string, outputPath: string, filters: string[]): string[] {
  return [
    "-y",
    "-noautorotate",
    "-i",
    sourcePath,
    "-filter_complex",
    filters.join(","),
    "-map",
    "[vout]",
    "-map",
    "0:a?",
    "-map",
    "0:s?",
    "-c:v",
    "libx264",
    "-c:a",
    "copy",
    "-c:s",
    "copy",
    "-movflags",
    "+faststart",
    outputPath,
  ];
}

function buildFilters(input: {
  strategy: DeliveryReframeStrategy;
  rotation: DeliveryReframeRotation;
  dimensions: { width: number; height: number };
  profile: DeliveryProfile;
  cropRect: NormalizedCropRect | null;
  keyframes: readonly ReframeFocalKeyframe[];
  durationSec?: number;
}): string[] {
  const rotationFilters = rotationFiltersFor(input.rotation);
  const { width: targetWidth, height: targetHeight } = input.profile.resolution;
  const focal = focalPointAt(
    input.keyframes,
    input.durationSec === undefined ? 0 : input.durationSec / 2,
  ) ?? {
    x: 0.5,
    y: 0.5,
  };
  const transform =
    input.strategy === "crop"
      ? input.cropRect
        ? cropTransform(input.cropRect, input.dimensions, targetWidth, targetHeight)
        : (() => {
            throw new DeliveryReframeError("delivery_crop_rect_missing");
          })()
      : input.strategy === "fit"
        ? coverTransform(targetWidth, targetHeight, focal)
        : padTransform(targetWidth, targetHeight);
  return [...rotationFilters, transform, "setsar=1", `setdar=${targetWidth}/${targetHeight}[vout]`];
}

function cropTransform(
  rect: NormalizedCropRect,
  dimensions: { width: number; height: number },
  targetWidth: number,
  targetHeight: number,
): string {
  const width = evenFloor(dimensions.width * rect.width);
  const height = evenFloor(dimensions.height * rect.height);
  const x = Math.min(evenRound(dimensions.width * rect.x), evenFloor(dimensions.width - width));
  const y = Math.min(evenRound(dimensions.height * rect.y), evenFloor(dimensions.height - height));
  return `crop=${width}:${height}:${x}:${y},scale=${targetWidth}:${targetHeight}:flags=lanczos`;
}

/** "fit" fills the profile by scaling proportionally and cropping around the chosen focus. */
function coverTransform(width: number, height: number, focal: { x: number; y: number }): string {
  const x = normalizedCropPosition("iw-ow", focal.x);
  const y = normalizedCropPosition("ih-oh", focal.y);
  return `scale=${width}:${height}:force_original_aspect_ratio=increase:flags=lanczos,crop=${width}:${height}:${x}:${y}`;
}

/** "pad" contains the full master and makes padding explicit rather than silently cutting pixels. */
function padTransform(width: number, height: number): string {
  return `scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`;
}

function normalizedCropPosition(available: string, focus: number): string {
  const position = Number((focus - 0.5).toFixed(6));
  return `trunc(max(0,min(${available},${available}/2+${available}*${position}))/2)*2`;
}

function rotationFiltersFor(rotation: DeliveryReframeRotation): string[] {
  switch (rotation) {
    case 0:
      return [];
    case 90:
      return ["transpose=clock"];
    case 180:
      return ["hflip", "vflip"];
    case 270:
      return ["transpose=cclock"];
  }
}

function resolveCropRect(
  supplied: NormalizedCropRect | undefined,
  dimensions: { width: number; height: number },
  profile: DeliveryProfile,
  keyframes: readonly ReframeFocalKeyframe[],
  durationSec: number | undefined,
): NormalizedCropRect {
  if (supplied) {
    validateCropRect(supplied, dimensions, profile);
    return { ...supplied };
  }
  const targetAspect = profile.resolution.width / profile.resolution.height;
  const sourceAspect = dimensions.width / dimensions.height;
  const rect =
    sourceAspect > targetAspect
      ? { width: targetAspect / sourceAspect, height: 1 }
      : { width: 1, height: sourceAspect / targetAspect };
  const focal = focalPointAt(keyframes, durationSec === undefined ? 0 : durationSec / 2) ?? {
    x: 0.5,
    y: 0.5,
  };
  const generated = {
    x: clamp(focal.x - rect.width / 2, 0, 1 - rect.width),
    y: clamp(focal.y - rect.height / 2, 0, 1 - rect.height),
    width: rect.width,
    height: rect.height,
  };
  validateCropRect(generated, dimensions, profile);
  return generated;
}

function validateCropRect(
  rect: NormalizedCropRect,
  dimensions: { width: number; height: number },
  profile: DeliveryProfile,
): void {
  for (const value of [rect.x, rect.y, rect.width, rect.height]) {
    if (!Number.isFinite(value)) throw new DeliveryReframeError("delivery_crop_rect_invalid");
  }
  if (
    rect.x < 0 ||
    rect.y < 0 ||
    rect.width <= 0 ||
    rect.height <= 0 ||
    rect.x + rect.width > 1 ||
    rect.y + rect.height > 1
  ) {
    throw new DeliveryReframeError("delivery_crop_rect_out_of_bounds");
  }
  const aspect = (dimensions.width * rect.width) / (dimensions.height * rect.height);
  const targetAspect = profile.resolution.width / profile.resolution.height;
  if (Math.abs(aspect - targetAspect) > 0.001) {
    throw new DeliveryReframeError("delivery_crop_rect_aspect_invalid");
  }
  if (
    evenFloor(dimensions.width * rect.width) < 2 ||
    evenFloor(dimensions.height * rect.height) < 2
  ) {
    throw new DeliveryReframeError("delivery_crop_rect_too_small");
  }
}

function validateFocalKeyframes(
  keyframes: readonly ReframeFocalKeyframe[],
  durationSec?: number,
): void {
  let previous = -1;
  for (const keyframe of keyframes) {
    if (
      !Number.isFinite(keyframe.timeSec) ||
      keyframe.timeSec < 0 ||
      keyframe.timeSec <= previous
    ) {
      throw new DeliveryReframeError("delivery_focal_keyframes_invalid");
    }
    if (durationSec !== undefined && keyframe.timeSec > durationSec) {
      throw new DeliveryReframeError("delivery_focal_keyframe_outside_duration");
    }
    if (!inNormalizedRange(keyframe.x) || !inNormalizedRange(keyframe.y)) {
      throw new DeliveryReframeError("delivery_focal_keyframe_invalid");
    }
    previous = keyframe.timeSec;
  }
}

function validateMaster(master: DeliveryReframeMaster): void {
  nonBlank(master.sourcePath, "delivery_master_source_required");
  if (
    !Number.isInteger(master.width) ||
    master.width < 2 ||
    !Number.isInteger(master.height) ||
    master.height < 2
  ) {
    throw new DeliveryReframeError("delivery_master_dimensions_invalid");
  }
  if (
    master.durationSec !== undefined &&
    (!Number.isFinite(master.durationSec) || master.durationSec <= 0)
  ) {
    throw new DeliveryReframeError("delivery_master_duration_invalid");
  }
  if (!isRotation(master.rotation ?? 0))
    throw new DeliveryReframeError("delivery_master_rotation_invalid");
}

function validateSafeArea(safeArea: DeliverySafeArea): void {
  for (const value of [safeArea.left, safeArea.right, safeArea.top, safeArea.bottom]) {
    if (!inNormalizedRange(value)) throw new DeliveryReframeError("delivery_safe_area_invalid");
  }
  if (safeArea.left + safeArea.right >= 1 || safeArea.top + safeArea.bottom >= 1) {
    throw new DeliveryReframeError("delivery_safe_area_invalid");
  }
}

function orientedDimensions(
  width: number,
  height: number,
  rotation: DeliveryReframeRotation,
): { width: number; height: number } {
  return rotation === 90 || rotation === 270 ? { width: height, height: width } : { width, height };
}

function isStrategy(value: string): value is DeliveryReframeStrategy {
  return (DELIVERY_REFRAME_STRATEGIES as readonly string[]).includes(value);
}

function isRotation(value: number): value is DeliveryReframeRotation {
  return (DELIVERY_REFRAME_ROTATIONS as readonly number[]).includes(value);
}

function nonBlank(value: string | undefined, code: string): string {
  if (!value?.trim()) throw new DeliveryReframeError(code);
  return value;
}

function pointOf(keyframe: ReframeFocalKeyframe): { x: number; y: number } {
  return { x: keyframe.x, y: keyframe.y };
}

function inNormalizedRange(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 1;
}

function evenFloor(value: number): number {
  return Math.floor(value / 2) * 2;
}

function evenRound(value: number): number {
  return Math.round(value / 2) * 2;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(maximum, value));
}
