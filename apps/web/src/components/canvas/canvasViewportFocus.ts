/**
 * 画布「返回节点」与视口过渡的纯函数：判断节点是否全部离屏、两个视口之间的插值、聚焦缩放。
 *
 * 只算数不碰 DOM，也不读 CSS：过渡时长与曲线由调用方运行时从 CSS 变量读取。
 * 判定在视口提交（指针抬起、滚轮结束、过渡结束）后算一次，不在每帧算；输入非法一律按「不离屏」处理，
 * 避免非法视口把「返回节点」按钮错误地亮出来。
 * 设计：docs/designs/2026-11-05-画布与项目归档.md D-1106、D-1107。
 */

import type { NodeBounds } from "./canvasSnapping";
import { CANVAS_MAX_SCALE, type CanvasViewport } from "./canvasViewport";

/** 搜索定位时视口缩放的下限：保持当前缩放，但不低于它，免得定位到一个看不清的小点。 */
export const CANVAS_FOCUS_MIN_SCALE = 0.6;

/** 搜索定位用的缩放：当前值与 `CANVAS_FOCUS_MIN_SCALE` 取大，再不超过画布缩放上限；非法值按下限。 */
export function focusScaleFor(currentScale: number): number {
  if (!Number.isFinite(currentScale)) return CANVAS_FOCUS_MIN_SCALE;
  return Math.min(CANVAS_MAX_SCALE, Math.max(CANVAS_FOCUS_MIN_SCALE, currentScale));
}

/** 有节点，且全部节点都不与当前视口相交（仅边相接不算相交）时为真。 */
export function nodesOutOfView(
  bounds: NodeBounds[],
  view: CanvasViewport,
  surface: { width: number; height: number },
): boolean {
  if (bounds.length === 0) return false;
  if (
    ![view.x, view.y, view.scale, surface.width, surface.height].every(Number.isFinite) ||
    view.scale <= 0 ||
    surface.width <= 0 ||
    surface.height <= 0
  ) {
    return false;
  }
  const left = -view.x / view.scale;
  const top = -view.y / view.scale;
  const right = left + surface.width / view.scale;
  const bottom = top + surface.height / view.scale;
  return bounds.every(
    (node) =>
      !(
        node.x < right &&
        node.x + node.width > left &&
        node.y < bottom &&
        node.y + node.height > top
      ),
  );
}

/**
 * 两个视口之间的插值，`t` 夹在 [0, 1]；位置线性、缩放按对数插值（缩放感知是乘性的）。
 * 端点原样返回，不经过浮点运算。
 */
export function interpolateView(
  from: CanvasViewport,
  to: CanvasViewport,
  t: number,
): CanvasViewport {
  if (!(t > 0)) return { ...from };
  if (t >= 1) return { ...to };
  return {
    x: from.x + (to.x - from.x) * t,
    y: from.y + (to.y - from.y) * t,
    scale: Math.exp(Math.log(from.scale) + (Math.log(to.scale) - Math.log(from.scale)) * t),
  };
}
