import { describe, expect, it } from "vitest";
import { CANVAS_MAX_SCALE, CANVAS_MIN_SCALE, centerCanvasOn } from "./canvasViewport";
import {
  CANVAS_FOCUS_MIN_SCALE,
  focusScaleFor,
  interpolateView,
  nodesOutOfView,
} from "./canvasViewportFocus";

const surface = { width: 800, height: 600 };
const box = (x: number, y: number, width = 100, height = 80) => ({
  id: "n",
  x,
  y,
  width,
  height,
});

describe("nodesOutOfView", () => {
  it("只有每个节点都不与视口相交才为真", () => {
    const view = { x: 0, y: 0, scale: 1 };
    expect(nodesOutOfView([box(2000, 2000), box(-500, -500)], view, surface)).toBe(true);
    expect(nodesOutOfView([box(2000, 2000), box(700, 500)], view, surface)).toBe(false);
    expect(nodesOutOfView([box(-100, 0)], view, surface)).toBe(true);
    expect(nodesOutOfView([box(-99, 0)], view, surface)).toBe(false);
  });

  it("缩放与平移后按世界坐标判断；没有节点或输入非法为假", () => {
    // 视口覆盖世界 [1000, 2600] × [500, 1700]。
    const view = { x: -500, y: -250, scale: 0.5 };
    expect(nodesOutOfView([box(1200, 600)], view, surface)).toBe(false);
    expect(nodesOutOfView([box(0, 0)], view, surface)).toBe(true);
    expect(nodesOutOfView([], view, surface)).toBe(false);
    expect(nodesOutOfView([box(0, 0)], { x: Number.NaN, y: 0, scale: 1 }, surface)).toBe(false);
    expect(nodesOutOfView([box(0, 0)], view, { width: 0, height: 0 })).toBe(false);
  });
});

describe("interpolateView", () => {
  const from = { x: 0, y: 0, scale: 0.25 };
  const to = { x: 100, y: -200, scale: 1 };

  it("端点精确，缩放按对数插值", () => {
    expect(interpolateView(from, to, 0)).toEqual(from);
    expect(interpolateView(from, to, 1)).toEqual(to);
    expect(interpolateView(from, to, -3)).toEqual(from);
    expect(interpolateView(from, to, 9)).toEqual(to);
    const mid = interpolateView(from, to, 0.5);
    expect(mid.scale).toBeCloseTo(0.5, 10);
    expect(mid.x).toBeCloseTo(50, 10);
    expect(mid.y).toBeCloseTo(-100, 10);
  });
});

describe("centerCanvasOn 与聚焦缩放", () => {
  it("把节点包围盒中心放到视口中心", () => {
    const target = { id: "n", x: 400, y: 300, width: 200, height: 100 };
    expect(centerCanvasOn(target, surface, 1)).toEqual({ x: 400 - 500, y: 300 - 350, scale: 1 });
    const scaled = centerCanvasOn(target, surface, 0.5);
    expect(scaled.x).toBe(400 - 250);
    expect(scaled.y).toBe(300 - 175);
  });

  it("缩放夹在合法范围内，非法输入返回默认视口", () => {
    expect(centerCanvasOn(box(0, 0), surface, 99).scale).toBe(CANVAS_MAX_SCALE);
    expect(centerCanvasOn(box(0, 0), surface, 0.0001).scale).toBe(CANVAS_MIN_SCALE);
    expect(centerCanvasOn(box(Number.NaN, 0), surface, 1)).toEqual({ x: 0, y: 0, scale: 1 });
    expect(centerCanvasOn(box(0, 0), { width: -1, height: 10 }, 1)).toEqual({
      x: 0,
      y: 0,
      scale: 1,
    });
  });

  it("聚焦缩放保持当前值但不低于 0.6", () => {
    expect(CANVAS_FOCUS_MIN_SCALE).toBe(0.6);
    expect(focusScaleFor(0.2)).toBe(0.6);
    expect(focusScaleFor(1.4)).toBe(1.4);
    expect(focusScaleFor(Number.NaN)).toBe(0.6);
  });
});
