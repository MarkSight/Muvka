/**
 * 媒体真实比例的学习、防抖门槛与容量裁剪，供瀑布视图使用。
 *
 * 边界（D-028）：只做纯判断——不含 React、不挂 DOM 监听、不排队节流；批处理与监听在
 *   `CanvasWaterfallView.tsx`。这样比例算法可以脱离 DOM 单测。
 */
import { RATIO_REFLOW_THRESHOLD } from "./canvasViewModel";

export { RATIO_REFLOW_THRESHOLD };

/**
 * 把学到的 width/height 归一成 height/width 比例，保留 4 位小数。
 *
 * 非正数、NaN、Infinity 一律返回 null（不抛错）；调用方拿到 null 表示这次学习作废。
 */
export function normalizeRatio(width: number, height: number): number | null {
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
  if (!(width > 0) || !(height > 0)) return null;
  const ratio = height / width;
  if (!Number.isFinite(ratio) || !(ratio > 0)) return null;
  return Math.round(ratio * 10000) / 10000;
}

/**
 * 防抖门槛：新学到的比例与在用比例的相对差达到 `RATIO_REFLOW_THRESHOLD` 才采纳（触发回流）。
 *
 * 低于门槛就忽略——图片尺寸的亚像素抖动不该让整列重新排版。
 */
export function shouldAdoptRatio(current: number, learned: number): boolean {
  if (!Number.isFinite(current) || !Number.isFinite(learned)) return false;
  if (!(current > 0) || !(learned > 0)) return false;
  const relativeDiff = Math.abs(learned - current) / current;
  return relativeDiff >= RATIO_REFLOW_THRESHOLD;
}

/**
 * 把持久化的比例表裁剪到当前在用的节点集合，避免它随会话累积无限增长。
 *
 * 只保留 `liveKeys` 里存在的键；该函数在每次写布局前调用（见 `canvasLayoutPersistence.ts`）。
 */
export function pruneRatios(
  stored: Record<string, number>,
  liveKeys: string[],
): Record<string, number> {
  const live = new Set(liveKeys);
  const pruned: Record<string, number> = {};
  for (const [key, value] of Object.entries(stored)) {
    if (live.has(key)) pruned[key] = value;
  }
  return pruned;
}

/**
 * 构造布局函数要的 `ratioOf` 解析器：优先用已学到的比例，缺失或非法时退回占位比例。
 *
 * 返回的函数对任何 itemId 都给出一个正数，调用方不必再判空。
 */
export function ratioResolver(
  stored: Record<string, number>,
  placeholderOf: (itemId: string) => number,
): (itemId: string) => number {
  return (itemId: string) => {
    const learned = stored[itemId];
    return typeof learned === "number" && learned > 0 ? learned : placeholderOf(itemId);
  };
}
