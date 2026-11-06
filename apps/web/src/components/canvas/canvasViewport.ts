/**
 * 画布视口的纯几何 owner：缩放、滚轮归一、包围盒贴合，只算数不碰 DOM。
 *
 * 数据通道：InfiniteCanvas 的 graph 视图 → 本模块 → `ViewState`（视图状态由画布持久化）。
 * 坐标约定：世界坐标以画布内容左上角为原点，屏幕坐标以视口左上角为原点，两者关系是
 * `screen = world * scale + (x, y)`；`x`/`y` 单位 px，`scale` 无量纲。
 * 不变量：三个计算入口都不抛异常——非法输入（NaN/Infinity/非正尺寸）分别返回原视口、因子 1 或
 *   默认视口 `{ x: 0, y: 0, scale: 1 }`，因为调用方在 pointermove 里直接消费结果，没有 catch。
 * 边界：不读写 localStorage/服务端，不产生防抖；持久化由 `canvasLayoutPersistence.ts` 负责。
 * 被 `apps/web/src/components/canvas/canvasViewport.test.ts` 守护（缩放锚点、滚轮单位归一、贴合居中、解绑）。
 */

import type { NodeBounds } from "./canvasSnapping";

/** 画布视口：把世界坐标映射到屏幕的仿射参数（先缩放再平移）。 */
export interface CanvasViewport {
  /** 世界原点在视口内的横坐标，单位 px。 */
  x: number;
  /** 世界原点在视口内的纵坐标，单位 px。 */
  y: number;
  /** 缩放系数，取值域 `[CANVAS_MIN_SCALE, CANVAS_MAX_SCALE]`。 */
  scale: number;
}
/** 缩放下限：再小节点已退到 `resolveLodTier` 的 block 档（只剩色块），继续缩没有意义。 */
export const CANVAS_MIN_SCALE = 0.05;
/** 缩放上限：再放大只会看到媒体像素，且拖拽手感变差。 */
export const CANVAS_MAX_SCALE = 3;
/** 贴合包围盒时四周留的边距，单位 px。 */
const FIT_PADDING = 40;
/** `deltaMode === 1`（按行滚动）时一行折算的像素数；取 16 与浏览器默认行高一致。 */
const WHEEL_LINE_HEIGHT = 16;

/**
 * 以 `point` 为锚点缩放：缩放前后鼠标指向同一个世界坐标。
 * 先按边界夹取当前 scale（外部可能写入越界值），非法输入返回原视口对象，调用方据此跳过状态更新。
 */
export function zoomCanvasAt(
  view: CanvasViewport,
  point: { x: number; y: number },
  factor: number,
): CanvasViewport {
  if (
    ![view.x, view.y, view.scale, point.x, point.y, factor].every(Number.isFinite) ||
    view.scale <= 0 ||
    factor <= 0
  )
    return view;
  const fromScale = Math.min(CANVAS_MAX_SCALE, Math.max(CANVAS_MIN_SCALE, view.scale));
  const scale = Math.min(CANVAS_MAX_SCALE, Math.max(CANVAS_MIN_SCALE, fromScale * factor));
  return {
    scale,
    x: point.x - ((point.x - view.x) * scale) / fromScale,
    y: point.y - ((point.y - view.y) * scale) / fromScale,
  };
}

/**
 * 把 `WheelEvent` 的原始滚动量折算成缩放因子。`mode` 是浏览器的 `deltaMode`：
 * 0 = 像素、1 = 行（按 `WHEEL_LINE_HEIGHT` 折算）、2 = 页（按视口高度折算）。
 * 折算后再夹到 ±600 px 并按 `exp(-px * 0.0015)` 映射（`deltaY = 100` 时因子约 0.86）；
 * 限幅保证长时间或大惯性滚动不会把因子推到 0 或无穷。非有限输入返回 1（等同于不缩放）。
 */
export function wheelZoomFactor(delta: number, mode: number, height: number): number {
  if (!Number.isFinite(delta) || !Number.isFinite(mode) || !Number.isFinite(height)) return 1;
  const pixels = delta * (mode === 1 ? WHEEL_LINE_HEIGHT : mode === 2 ? height : 1);
  return Math.exp(-Math.max(-600, Math.min(600, pixels)) * 0.0015);
}

/**
 * 把一组节点的包围盒整体贴合到 `width × height` 的视口并居中，四周留 `FIT_PADDING`。
 * scale 只缩不放（上限 1）：单个小节点也保持原尺寸，不会为填满屏幕而放大。
 * 无有效节点、或视口尺寸非法时返回默认视口 `{ x: 0, y: 0, scale: 1 }`；宽高为 0 的节点直接忽略。
 */
export function fitCanvasBounds(
  nodes: NodeBounds[],
  width: number,
  height: number,
): CanvasViewport {
  const valid = nodes.filter(
    (n) => [n.x, n.y, n.width, n.height].every(Number.isFinite) && n.width > 0 && n.height > 0,
  );
  if (
    !valid.length ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  )
    return { x: 0, y: 0, scale: 1 };
  const left = Math.min(...valid.map((n) => n.x));
  const top = Math.min(...valid.map((n) => n.y));
  const right = Math.max(...valid.map((n) => n.x + n.width));
  const bottom = Math.max(...valid.map((n) => n.y + n.height));
  const scale = Math.max(
    CANVAS_MIN_SCALE,
    Math.min(
      1,
      Math.max(1, width - FIT_PADDING * 2) / (right - left),
      Math.max(1, height - FIT_PADDING * 2) / (bottom - top),
    ),
  );
  return {
    scale,
    x: (width - (right + left) * scale) / 2,
    y: (height - (bottom + top) * scale) / 2,
  };
}

/**
 * 把单个节点包围盒的中心放到视口中心：缩放取 `scale`（夹在合法范围内），搜索定位与返回节点共用。
 * 包围盒或视口尺寸非法时返回默认视口 `{ x: 0, y: 0, scale: 1 }`，与其它入口一样不抛异常。
 */
export function centerCanvasOn(
  bounds: NodeBounds,
  surface: { width: number; height: number },
  scale: number,
): CanvasViewport {
  if (
    ![bounds.x, bounds.y, bounds.width, bounds.height, surface.width, surface.height, scale].every(
      Number.isFinite,
    ) ||
    surface.width <= 0 ||
    surface.height <= 0
  )
    return { x: 0, y: 0, scale: 1 };
  const next = Math.min(CANVAS_MAX_SCALE, Math.max(CANVAS_MIN_SCALE, scale));
  return {
    scale: next,
    x: surface.width / 2 - (bounds.x + bounds.width / 2) * next,
    y: surface.height / 2 - (bounds.y + bounds.height / 2) * next,
  };
}

/**
 * 在 `surface` 上挂原生 `wheel` 监听并在回调前 `preventDefault`，返回解绑函数。
 * 必须用原生监听且显式 `passive: false`：React 的合成 wheel 监听是 passive 的，
 * 拦不住浏览器把 Ctrl+滚轮当成页面缩放，画布缩放会连带整页放大。
 */
export function bindCanvasWheel(
  surface: HTMLElement,
  onWheel: (event: WheelEvent) => void,
): () => void {
  const listener = (event: WheelEvent) => {
    event.preventDefault();
    onWheel(event);
  };
  surface.addEventListener("wheel", listener, { passive: false });
  return () => surface.removeEventListener("wheel", listener);
}
