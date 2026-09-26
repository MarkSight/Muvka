/**
 * 主片源的交付画幅重构：算出原生直通或一条完整的 ffmpeg 滤镜图与参数数组。
 *
 * 数据流：`deliveryProfiles` 的档位规格 + 主片源尺寸/旋转 → 本模块 → `runFfmpeg` 执行。
 * 边界：本模块只规划，不落地文件、不改主片源；原生路径不产生任何媒体调用。
 * 不变量：走重构必须先有 `gateAssertion` 且 `allowed` 为真，过期或未取证的证据进不来；
 * 裁切尺寸与偏移一律取偶数（yuv420 要求 2 的倍数）。
 * 单位：`timeSec`、`durationSec` 单位秒；`width`/`height` 单位 px；旋转单位度，取值 0/90/180/270；
 * cropRect 与焦点坐标都是归一化值（0～1），以呈像方向的主片源画幅为基准。
 * 设计来源：D-027（ffmpeg 参数与滤镜图注释）。
 */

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

/** 裁切矩形，取值按呈像方向（即已应用旋转）的主片源画幅归一化。 */
export interface NormalizedCropRect {
  /** 左上角 x，归一化 0～1。 */
  x: number;
  /** 左上角 y，归一化 0～1。 */
  y: number;
  /** 宽，归一化 0～1，`x + width` 不得超过 1。 */
  width: number;
  /** 高，归一化 0～1，`y + height` 不得超过 1。 */
  height: number;
}

/** 焦点关键帧：归一化坐标，按给定时间点取值并在其间线性插值。 */
export interface ReframeFocalKeyframe {
  /** 时间点，单位秒；必须严格递增且不超出主片源时长。 */
  timeSec: number;
  /** 归一化 0～1。 */
  x: number;
  /** 归一化 0～1。 */
  y: number;
}

export interface DeliveryReframeMaster extends MasterReframeSource {
  sourcePath: string;
  /** 原始像素宽，单位 px；旋转不改这个值。 */
  width: number;
  /** 原始像素高，单位 px。 */
  height: number;
  /** 主片源自带的旋转标记，缺省 0。 */
  rotation?: DeliveryReframeRotation;
  /** 主片源时长，单位秒；用于校验关键帧与取中点焦点。 */
  durationSec?: number;
}

export interface DeliveryReframeInput {
  profileId: string;
  mode?: "native_generate" | "master_reframe" | null;
  master?: DeliveryReframeMaster | null;
  /** 缺省 `fit`；`crop` 必须给 `cropRect` 或可推导的焦点。 */
  strategy?: DeliveryReframeStrategy;
  /** 只在不传时按目标画幅比例与焦点自动推导。 */
  cropRect?: NormalizedCropRect;
  focalKeyframes?: ReframeFocalKeyframe[];
  /** 只有共享的当前交付断言允许后才创建；`allowed` 为假即抛错。 */
  gateAssertion?: DeliveryGateAssertionEvaluation;
  outputPath?: string;
}

/** 安全区的像素形态，`x`/`y`/`width`/`height` 单位 px。 */
export interface DeliverySafeAreaPixels {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 原生交付直通：没有滤镜、参数与输出路径，只有档位与安全区。 */
export interface NativeDeliveryPassthrough {
  kind: "native_passthrough";
  profile: DeliveryProfile;
  safeArea: DeliverySafeAreaPixels;
}

/** 重构计划：`filters` 是未经 `-filter_complex` 包装的滤镜链，`args` 是可直接执行的参数数组。 */
export interface MasterReframePlan {
  kind: "master_reframe";
  profile: DeliveryProfile;
  strategy: DeliveryReframeStrategy;
  sourcePath: string;
  outputPath: string;
  rotation: DeliveryReframeRotation;
  /** 只有 `crop` 策略非 null；其余策略为 null 表示不做显式裁切。 */
  cropRect: NormalizedCropRect | null;
  focalKeyframes: ReframeFocalKeyframe[];
  safeArea: DeliverySafeAreaPixels;
  filters: string[];
  args: string[];
}

export type DeliveryReframePlan = NativeDeliveryPassthrough | MasterReframePlan;

/** 重构规划失败；`code` 是稳定字符串，调用方按它区分不可用原因，不做文本匹配。 */
export class DeliveryReframeError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "DeliveryReframeError";
  }
}

/**
 * 按档位规格把归一化安全区换算成像素，x/y 四舍五入、宽高向下取整，
 * 避免取整后越出画幅。安全区本身不合法时抛 `delivery_safe_area_invalid`。
 */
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

/**
 * 在关键帧之间线性插值取焦点；时间点落在区间外时钳到首/末关键帧。
 * 一个关键帧都没有时返回 null，不凭空造一个中心焦点。
 */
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
 * 规划一次交付：原生交付与显式重构分开处理。原生路径不接源路径也不产出 ffmpeg 计划；
 * 重构要求主片源质量 `sufficient` 且有当前断言，过期或未取证的证据进不来。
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

/** 用注入的参数数组 runner 执行；原生直通路径刻意不发起任何媒体调用，返回 null。 */
export async function executeDeliveryReframe(
  plan: DeliveryReframePlan,
  options: { runCommand?: FfmpegCommandRunner } = {},
): Promise<FfmpegCommandResult | unknown | null> {
  if (plan.kind === "native_passthrough") return null;
  return runFfmpeg(plan.args, options);
}

/**
 * 断言共享交付门禁允许本次创建，否则抛 `delivery_reframe_gate_not_current`。
 * 断言类型收窄成已判定，调用方之后可直接读 `allowed`。
 */
export function assertCurrentDeliveryGate(
  evaluation: DeliveryGateAssertionEvaluation | undefined,
): asserts evaluation is DeliveryGateAssertionEvaluation {
  if (!evaluation?.allowed) throw new DeliveryReframeError("delivery_reframe_gate_not_current");
}

/**
 * 重构用的 ffmpeg 参数数组。逐项意图：
 * - `-y`：输出路径由调用方决定，同名时直接覆盖、不交互；
 * - `-noautorotate`：旋转已由滤镜图显式处理，若让 ffmpeg 再自动转一次会重复旋转；
 * - `-filter_complex`：滤镜图用 `,` 串成一条链，输入是 `0:v`，输出 pad 名固定 `[vout]`；
 * - `-map [vout]`：只取滤镜图产出的视频；`-map 0:a?`/`0:s?` 的 `?` 表示音频/字幕缺失也照跑；
 * - `-c:v libx264`：交付统一转成 h264（档位规格只认 h264/hevc，重编码保证画幅已改）；
 * - `-c:a copy`/`-c:s copy`：音频与字幕不改画幅，直接复制，省一次重编码；
 * - `-movflags +faststart`：moov 前置，边下边播；
 * - 最后是输出路径，路径原样传入，不经过 shell。
 */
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

/**
 * 拼滤镜链：先按旋转标记做几何变换，再按策略变换画幅，最后统一 sar/dar 并落到 `[vout]`。
 *
 * 输入 pad 是源视频（隐式 `0:v`），输出 pad 固定 `[vout]`，与 `buildFfmpegArgs` 的 `-map` 对应。
 * `crop` 缺矩形直接抛 `delivery_crop_rect_missing`，不回退到别的策略——策略是用户选的。
 * 焦点取时长中点；没有关键帧时用画面中心。
 */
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

/**
 * 显式裁切的滤镜：先把归一化矩形换算成偶数像素（yuv420 要求宽高为 2 的倍数），
 * 再把偏移钳进画幅内，最后 `scale` 到档位分辨率。`flags=lanczos` 用于缩放质量。
 */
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

/** `fit`：按比例放大到铺满档位画幅，围绕选定焦点裁掉溢出部分（不拉伸、不留黑边）。 */
function coverTransform(width: number, height: number, focal: { x: number; y: number }): string {
  const x = normalizedCropPosition("iw-ow", focal.x);
  const y = normalizedCropPosition("ih-oh", focal.y);
  return `scale=${width}:${height}:force_original_aspect_ratio=increase:flags=lanczos,crop=${width}:${height}:${x}:${y}`;
}

/** `pad`：完整装下主片源，多出来的部分显式补边，不悄悄裁掉像素。 */
function padTransform(width: number, height: number): string {
  return `scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`;
}

/**
 * 焦点 0.5 居中，0 靠左/上，1 靠右/下。
 * `min`/`max` 把偏移钳在 [0, 可移动范围] 内，外层 `trunc(...)/2*2` 再对齐到偶数像素，
 * 因为 yuv420 的宽高与偏移都必须是 2 的倍数。
 */
function normalizedCropPosition(available: string, focus: number): string {
  const position = Number((focus - 0.5).toFixed(6));
  return `trunc(max(0,min(${available},${available}/2+${available}*${position}))/2)*2`;
}

/**
 * 旋转滤镜：90 = 顺时针 `transpose=clock`，270 = 逆时针 `transpose=cclock`，
 * 180 用两次轴翻转（`hflip`+`vflip`），不需要引入 rotate 的角度参数。
 */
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

/**
 * 没给裁切矩形时按目标画幅比例推导一个：源比目标宽就按比例收窄宽度，反之收窄高度，
 * 再以焦点居中并钳进画幅。推导结果同样要过 `validateCropRect`。
 */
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

/**
 * 裁切矩形校验：必须在画幅内、宽高为正，换算后的像素比例与目标画幅相差不超过 0.001，
 * 且偶数取整后仍有至少 2 px——再小就没有有效像素可编码。
 */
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

/**
 * 关键帧必须是严格递增的时间序列（重复时间点会让插值除零），坐标归一化 0～1；
 * 主片源时长已知时不得有帧超出时长。
 */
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

/**
 * 主片源校验：源路径非空、宽高是 ≥2 的整数、时长（给了的话）为正、旋转在支持集合里。
 * 宽高下限取 2 是因为下游按 2 的倍数取整，更小的尺寸取整后会变成 0。
 */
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

/** 四边内缩都须在 0～1，且左右之和、上下之和都不得达到 1（否则安全区没有面积）。 */
function validateSafeArea(safeArea: DeliverySafeArea): void {
  for (const value of [safeArea.left, safeArea.right, safeArea.top, safeArea.bottom]) {
    if (!inNormalizedRange(value)) throw new DeliveryReframeError("delivery_safe_area_invalid");
  }
  if (safeArea.left + safeArea.right >= 1 || safeArea.top + safeArea.bottom >= 1) {
    throw new DeliveryReframeError("delivery_safe_area_invalid");
  }
}

/** 90/270 度旋转会交换宽高；0/180 保持不变。 */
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
