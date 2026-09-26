/**
 * 画布布局 blob 里 `view` 段的解析与旧数据安全合并。
 *
 * 数据通道：服务端布局 blob → 本模块 → InfiniteCanvas 的视图偏好状态；写入方向是
 *   `canvasLayoutPersistence.ts` 的防抖写入器，本模块不直接调 `@/lib/api`。
 * 兼容性：布局 blob 是历史累积的 JSON，只能加字段不能改语义——老 blob 没有 `view`、`view` 类型不对、
 *   或单个字段是非法值（如未知的 `mode` 字符串）时逐个字段回落到默认值，绝不抛异常。
 * 不变量：`mergeLayoutBlob` 保持 patch 未提到的键原样（含更新版本客户端写入的未知字段），
 *   `positions` 按节点 id 逐个合并而不是整体替换，两次并发拖拽不会互相抹掉对方的节点。
 * 边界：纯函数；不含 React、不含 InfiniteCanvas、不含查询层（模块边界见
 *   docs/designs/2026-08-12-无限画布瀑布视图.md 的 D-028 与 `canvasViewModel.ts` 的同款约定）。
 * 测试：`canvasViewPreferences.test.ts`（默认值、未知 mode、合并保旧）与 `InfiniteCanvasWaterfall.test.ts`
 *   的视图模式用例，都是运行时断言，没有源码文本扫描。
 */

import {
  type CanvasViewMode,
  DEFAULT_INSPECTOR_WIDTH,
  INSPECTOR_WIDTH_RANGE,
  type WaterfallDensity,
} from "./canvasViewModel";

/** 画布持久化的视图偏好：模式、密度与检查器宽度。 */
export interface CanvasViewPrefs {
  /** 当前视图模式；未知值在解析时回落成 `waterfall`。 */
  mode: CanvasViewMode;
  /** 瀑布视图卡片密度档位，决定列宽与列间距。 */
  density: WaterfallDensity;
  /** 检查器面板宽度，单位 px，解析时夹到 `INSPECTOR_WIDTH_RANGE`。 */
  inspectorWidth: number;
}

/** 新画布与解析失败时的偏好：瀑布视图 + comfortable 密度 + 默认面板宽。 */
export const DEFAULT_VIEW_PREFS: CanvasViewPrefs = {
  mode: "waterfall",
  density: "comfortable",
  inspectorWidth: DEFAULT_INSPECTOR_WIDTH,
};

/** 解析时的合法取值白名单；`CanvasViewMode` 之外的值一律视为旧数据或损坏数据。 */
const VALID_MODES: readonly CanvasViewMode[] = ["waterfall", "graph"];
const VALID_DENSITIES: readonly WaterfallDensity[] = ["compact", "comfortable", "spacious"];

/** 排掉数组与 `null`：布局 blob 里这两者都不是对象，取字段会踩 `undefined`。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 把 `inspectorWidth` 夹进 `INSPECTOR_WIDTH_RANGE`。
 * 非数字或非有限值（老 blob 里的字符串、NaN）用默认宽度，不保留越界的历史值。
 */
function clampInspectorWidth(value: unknown): number {
  const [min, max] = INSPECTOR_WIDTH_RANGE;
  const numeric =
    typeof value === "number" && Number.isFinite(value) ? value : DEFAULT_INSPECTOR_WIDTH;
  return Math.min(max, Math.max(min, numeric));
}

/**
 * 从布局 blob 里解出 `view` 段。每个字段独立回落默认值，永不抛异常：
 * 老 blob 完全没有 `view`、`view` 类型不对、或某个字段是非法值（如未知的 `mode` 字符串）都得到安全默认值。
 */
export function parseViewPrefs(blob: unknown): CanvasViewPrefs {
  const view = isRecord(blob) && isRecord(blob.view) ? blob.view : undefined;
  const mode =
    view && typeof view.mode === "string" && (VALID_MODES as string[]).includes(view.mode)
      ? (view.mode as CanvasViewMode)
      : DEFAULT_VIEW_PREFS.mode;
  const density =
    view && typeof view.density === "string" && (VALID_DENSITIES as string[]).includes(view.density)
      ? (view.density as WaterfallDensity)
      : DEFAULT_VIEW_PREFS.density;
  const inspectorWidth = clampInspectorWidth(view?.inspectorWidth);
  return { mode, density, inspectorWidth };
}

/**
 * 把 `patch` 浅合并进 `base`；旧数据兼容只在这里做（waterfall 设计文档 D-021）：`patch` 没提到的键原样保留，
 * 包括当前版本不认识、由更新客户端写入的字段。`positions` 按节点 id 逐个合并（不是整体替换），
 * 两次并发拖拽不会互相抹掉对方的节点。`base` 不是对象时按 `{}` 处理。
 */
export function mergeLayoutBlob(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const safeBase = isRecord(base) ? base : {};
  const merged: Record<string, unknown> = { ...safeBase };
  for (const [key, value] of Object.entries(patch)) {
    if (key === "positions" && isRecord(value)) {
      const basePositions = isRecord(safeBase.positions) ? safeBase.positions : {};
      merged.positions = { ...basePositions, ...value };
    } else {
      merged[key] = value;
    }
  }
  return merged;
}
