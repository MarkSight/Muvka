/**
 * 媒体版本与制作页的展示格式化：资产选择器卡片、资产检查器的技术元数据，以及制作页分镜表 /
 * 轨道卡片的时长共用同一套取整与单位规则。
 *
 * 数据来源：`MediaVersionSummaryDto` 的字段（不透明 id + 技术元数据，没有物理路径，也没有
 * provider URL）；`formatDurationSeconds` 是通用秒格式化，不依赖该 DTO。
 * 单位约定：`durationMs` 是毫秒，展示时换算成秒并四舍五入到 0.1 秒（整数不补小数）；
 * 字节按 1024 进制在 B/KB/MB/GB/TB 间取最大合适单位，KB 起四舍五入到一位小数；宽高是像素，
 * 展示成 `宽x高`。
 * null 语义：字段缺失（null/undefined/NaN/±Infinity）时对应片段直接省略，不渲染 `null`；
 * 函数返回 null 表示「没有可展示的值」，由调用方决定省掉这段还是退回媒体类型。
 * 取舍：输出与语言无关（数字 + 单位符号 + UTC 日期），不用 `Intl` 做本地化数字或单位格式，
 * 小数最多一位；这样同一数值在各语言下一致，测试也能用字面量断言。
 */

import { DEFAULT_VIDEO_RATIO } from "@muvka/shared/projectOptions";

/**
 * 时长格式化，单位秒 → 秒：`5.166666666666667 → "5.2s"`、`5 → "5s"`（0.1 秒精度）。
 * 分镜表与轨道卡片的 `durationSec` 直接用它；模型写出的浮点秒数不能原样进 56px 的固定列。
 * null/undefined/非有限值返回 null，调用方据此省略时长片段。
 */
export function formatDurationSeconds(seconds: number | null | undefined): string | null {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return null;
  const rounded = Math.round(seconds * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}s`;
}

/**
 * 时长格式化，单位毫秒 → 秒：`12500 → "12.5s"`、`5000 → "5s"`（0.1 秒精度）。
 * null/undefined/非有限值返回 null，调用方据此省略时长片段。
 */
export function formatDurationMs(durationMs: number | null | undefined): string | null {
  if (durationMs === null || durationMs === undefined || !Number.isFinite(durationMs)) return null;
  return formatDurationSeconds(durationMs / 1000);
}

/**
 * 像素尺寸格式化：`1024 × 1024 → "1024x1024"`，单位 px 不写进字符串。
 * 宽高缺任意一边或不是有限值就返回 null——半张尺寸没有展示意义。
 */
export function formatDimensions(
  width: number | null | undefined,
  height: number | null | undefined,
): string | null {
  if (
    width === null ||
    width === undefined ||
    height === null ||
    height === undefined ||
    !Number.isFinite(width) ||
    !Number.isFinite(height)
  ) {
    return null;
  }
  return `${width}x${height}`;
}

/**
 * 人类可读的字节大小：小于 1 KB 按整数 B 展示，否则换算到最大的合适单位
 * （KB/MB/GB/TB）并四舍五入到一位小数，整数不补 `.0`。
 * null/非有限值返回 null；单位上限是 TB，更大的数仍按 TB 展示。
 */
export function formatByteLength(byteLength: number | null | undefined): string | null {
  if (byteLength === null || byteLength === undefined || !Number.isFinite(byteLength)) return null;
  if (byteLength < 1024) return `${byteLength} B`;
  const units = ["KB", "MB", "GB", "TB"] as const;
  let value = byteLength;
  let unitIndex = -1;
  do {
    value /= 1024;
    unitIndex += 1;
  } while (value >= 1024 && unitIndex < units.length - 1);
  return `${Math.round(value * 10) / 10} ${units[unitIndex]}`;
}

/**
 * 版本创建日期的 UTC `YYYY-MM-DD`（与项目架日期同一口径，不做时区转换）。
 * null/非有限值返回 null，调用方省略日期片段。
 */
export function formatVersionDate(createdAt: number | null | undefined): string | null {
  if (createdAt === null || createdAt === undefined || !Number.isFinite(createdAt)) return null;
  return new Date(createdAt).toISOString().slice(0, 10);
}

/**
 * 卡片上「时长或尺寸」的一行摘要：image 看像素尺寸，其它媒体先看时长、再退到尺寸。
 * 两者都没有时返回 null，卡片只显示媒体类型。
 */
export function formatMediaExtent(item: {
  mediaKind: string;
  durationMs: number | null;
  width: number | null;
  height: number | null;
}): string | null {
  if (item.mediaKind === "image") return formatDimensions(item.width, item.height);
  return formatDurationMs(item.durationMs) ?? formatDimensions(item.width, item.height);
}

/**
 * 候选预览的帧比例（F-016）：知道像素时直接用 `宽:高` 原值（不约简）。
 * 还没有像素时——2026-09-25 起这是所有生成中候选的必经路径，因为 `width`/`height` 要等媒体
 * 版本行出现才有——改用用户实际请求的画幅（冻结在配方上），而不是固定默认值，
 * 免得横向请求在生成期间预览成竖向。
 * `"adaptive"`（由模型决定）与无法解析的值都算未知，回退到应用级默认画幅。
 */
export function mediaRatioForOutput(
  output: { width: number | null; height: number | null },
  requestedAspect?: string | null,
): string {
  const { width, height } = output;
  if (width && height && Number.isFinite(width) && Number.isFinite(height)) {
    if (width > 0 && height > 0) return `${width}:${height}`;
  }
  if (requestedAspect && requestedAspect !== "adaptive" && parseAspectValue(requestedAspect)) {
    return requestedAspect;
  }
  return DEFAULT_VIDEO_RATIO;
}

/**
 * `"16:9" → 1.777…`；缺冒号、非数字、非正数一律返回 null（调用方据此判定「未知画幅」）。
 */
function parseAspectValue(aspect: string): number | null {
  const [wStr, hStr] = aspect.split(":");
  const w = Number(wStr);
  const h = Number(hStr);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
  return w / h;
}

/**
 * 欧几里得算法求最大公约数，用来把像素比约到最简整数比。
 * 调用方先 `Math.round`，这里只处理非负整数；`b` 为 0 时返回 `a`。
 */
function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

/**
 * 候选技术元数据徽标用的 `w:h` 画幅标签（2026-09-25）：有像素时取真实宽高并约到最简整数比
 * （`1920x1080 → "16:9"`，先四舍五入到整数再约分）；还没有像素时用请求画幅原值，
 * 生成中的候选也能显示正确的徽标。两者都没有时返回 null，调用方直接省略徽标。
 */
export function formatAspectRatioLabel(
  width: number | null | undefined,
  height: number | null | undefined,
  requestedAspect?: string | null,
): string | null {
  if (
    width &&
    height &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0
  ) {
    const w = Math.round(width);
    const h = Math.round(height);
    const divisor = gcd(w, h);
    if (divisor > 0) return `${w / divisor}:${h / divisor}`;
  }
  if (requestedAspect && requestedAspect !== "adaptive" && parseAspectValue(requestedAspect)) {
    return requestedAspect;
  }
  return null;
}

/**
 * 候选画框的比例桶（2026-09-24 letterbox 修复）：时间线网格只裁到两个固定框——
 * 4:3 横或 3:4 竖——而不是媒体的精确像素比，这样网格里每张卡片都是可预期的两种形状之一，
 * 不会出现带黑边的怪异尺寸。
 *
 * 2026-09-25：`width`/`height` 要等媒体版本行存在才有，生成中的候选从来拿不到，所以这里
 * 以前总是回退成竖框，用户请求 16:9 也会预览成 3:4。现在用 `requestedAspect`
 * （配方冻结的 `output.video.aspect` / `output.image.aspect`）作为像素出现前的方向信号，
 * 它优先于硬编码默认值；`"adaptive"` 因为不承诺固定形状，仍落到默认竖框。
 */
export function frameOrientationRatio(
  width: number | null | undefined,
  height: number | null | undefined,
  requestedAspect?: string | null,
): "4:3" | "3:4" {
  if (
    width &&
    height &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0
  ) {
    return width >= height ? "4:3" : "3:4";
  }
  if (requestedAspect && requestedAspect !== "adaptive") {
    const ratio = parseAspectValue(requestedAspect);
    if (ratio !== null) return ratio >= 1 ? "4:3" : "3:4";
  }
  return "3:4";
}
