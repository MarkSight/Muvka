/**
 * 媒体展示的几何计算：比例解析、卡片栏宽度、网格最小列宽、舞台画框尺寸。
 *
 * 只算展示几何；生成用的比例归媒体域所有，本模块不改它。
 * 各表数值来自 `docs/designs/2026-09-25-视觉规范.md` §7.4（网格列宽）与 §7.5（舞台尺寸），
 * 页面不写死这些数字；几何 golden 与对照测试见 `mediaPreviewLayout.test.ts`。
 * 纯函数模块：无 React 状态、无 DOM 测量、无副作用。
 */
import type { CSSProperties } from "react";
import type { ViewportTier } from "./home/viewportModel";

/**
 * 把 `"W:H"` 解析成宽高比（宽 / 高）。
 *
 * 段数不对、非有限数、非正数，以及比值超出 `[0.1, 10]` 的极端值都返回 `fallback`（默认 16:9）——
 * 极端比会让卡片高度失控，宁可退回默认也不按它排版。
 */
export function previewAspect(ratio: string, fallback = 16 / 9): number {
  const parts = ratio.split(":");
  if (parts.length !== 2) return fallback;
  const width = Number(parts[0]);
  const height = Number(parts[1]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return fallback;
  }
  const aspect = width / height;
  return aspect >= 0.1 && aspect <= 10 ? aspect : fallback;
}

/**
 * 卡片左侧预览栏的宽度：竖幅可以窄，但栏高不得超过 18rem。
 *
 * 取可用宽度的 42% 与「比例 × 18rem」中的较小值：竖幅由比例项决定宽度（高度封顶 18rem），
 * 横幅由 42% 决定宽度。
 */
export function assetPreviewRailStyle(ratio: string): CSSProperties {
  return { width: `min(42%, ${previewAspect(ratio) * 18}rem)` };
}

/**
 * B4 / §7.4：按集合比例与视口档位给出网格最小列宽。
 *
 * `desktop`/`laptop`/`tablet` 都读 desktop 列宽；只有 `mobile` 读自己的列宽，并在最宽的两种比例上
 * 直接标记单列（规范表里写的是 100%），而不是靠 `minmax()` 自动收敛。
 */
interface MediaGridRow {
  /** 规范表里的比例字符串，精确匹配时直接用这一行。 */
  readonly ratio: string;
  /** 比例的数值形式，用于给非规范比例找最接近的一行。 */
  readonly aspect: number;
  /** desktop/laptop/tablet 的最小列宽，单位 px。 */
  readonly desktopMinPx: number;
  /** mobile 的最小列宽，单位 px。 */
  readonly mobileMinPx: number;
  /** mobile 上是否强制单列（此时的 `mobileMinPx` 等于 desktop 值，仅作兜底）。 */
  readonly singleColumnMobile: boolean;
}

/** §7.4 的六行 golden：9:16 / 3:4 / 1:1 / 4:3 / 16:9 / 21:9。 */
const MEDIA_GRID_TABLE: readonly MediaGridRow[] = [
  { ratio: "9:16", aspect: 9 / 16, desktopMinPx: 168, mobileMinPx: 140, singleColumnMobile: false },
  { ratio: "3:4", aspect: 3 / 4, desktopMinPx: 184, mobileMinPx: 150, singleColumnMobile: false },
  { ratio: "1:1", aspect: 1, desktopMinPx: 200, mobileMinPx: 156, singleColumnMobile: false },
  { ratio: "4:3", aspect: 4 / 3, desktopMinPx: 232, mobileMinPx: 160, singleColumnMobile: false },
  { ratio: "16:9", aspect: 16 / 9, desktopMinPx: 264, mobileMinPx: 264, singleColumnMobile: true },
  { ratio: "21:9", aspect: 21 / 9, desktopMinPx: 320, mobileMinPx: 320, singleColumnMobile: true },
];

/**
 * 兜底行固定取 1:1；表被改动到找不到 1:1 时直接在模块加载期抛错，而不是悄悄用别的行。
 * 模块级立即执行，保证错误在启动时就暴露。
 */
const MEDIA_GRID_FALLBACK_ROW: MediaGridRow = (() => {
  const row = MEDIA_GRID_TABLE.find((candidate) => candidate.ratio === "1:1");
  if (!row) {
    throw new Error("mediaPreviewLayout: MEDIA_GRID_TABLE is missing its 1:1 fallback row");
  }
  return row;
})();

/** 把 `"W:H"` 解析成正的有限比值；段数不对或非法返回 `null`（与 `previewAspect` 的上下限不同，这里不夹取）。 */
function parseLegalAspect(ratio: string): number | null {
  const parts = ratio.split(":");
  if (parts.length !== 2) return null;
  const width = Number(parts[0]);
  const height = Number(parts[1]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  return width / height;
}

/**
 * 把比例映射到 §7.4 的一行：与表中字符串完全相同就直接用；合法但不在表里的比例（如 `2:3`）
 * 取数值上最接近的一行；不合法或无法解析的退回 1:1 行。
 */
function resolveMediaGridRow(ratio: string): MediaGridRow {
  const exact = MEDIA_GRID_TABLE.find((row) => row.ratio === ratio);
  if (exact) return exact;

  const aspect = parseLegalAspect(ratio);
  if (aspect === null) return MEDIA_GRID_FALLBACK_ROW;

  let nearest = MEDIA_GRID_FALLBACK_ROW;
  let nearestDistance = Number.POSITIVE_INFINITY;
  for (const row of MEDIA_GRID_TABLE) {
    const distance = Math.abs(row.aspect - aspect);
    if (distance < nearestDistance) {
      nearest = row;
      nearestDistance = distance;
    }
  }
  return nearest;
}

/**
 * 卡片网格的最小列宽与是否单列。
 *
 * `tier` 为 `mobile` 时读 mobile 列宽并带上单列标记；其余档位（含 `tablet`）走 desktop 列宽，
 * `singleColumn` 恒为 false。调用方拿到的 `minPx` 直接进 `minmax(<minPx>px, 1fr)`。
 */
export function mediaGridMinColumn(
  ratio: string,
  tier: ViewportTier,
): { minPx: number; singleColumn: boolean } {
  const row = resolveMediaGridRow(ratio);
  if (tier === "mobile") {
    return { minPx: row.mobileMinPx, singleColumn: row.singleColumnMobile };
  }
  return { minPx: row.desktopMinPx, singleColumn: false };
}

/**
 * §7.5 舞台画框尺寸：宽取「可用盒宽」与「比例 × 可用盒高」中的较小值，高由宽按比例推回。
 *
 * 比例非有限或非正时按 16:9 处理（与 `previewAspect` 同一默认）。盒子的宽或高非正时返回 0×0——
 * 布局还没测出来，没有可算的尺寸。结果取整到整像素，避免亚像素抖动。
 * 返回单位是 px（调用方直接写进 style）。
 */
export function stageFrameSize(
  aspect: number,
  box: { width: number; height: number },
): { width: number; height: number } {
  if (box.width <= 0 || box.height <= 0) {
    return { width: 0, height: 0 };
  }
  const safeAspect = Number.isFinite(aspect) && aspect > 0 ? aspect : 16 / 9;
  const width = Math.min(box.width, safeAspect * box.height);
  const height = width / safeAspect;
  return { width: Math.round(width), height: Math.round(height) };
}
