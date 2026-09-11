import { describe, expect, it } from "vitest";
import { bindCanvasWheel, fitCanvasBounds, wheelZoomFactor, zoomCanvasAt } from "./canvasViewport";

describe("regression: 画布局部缩放与贴合（2026-09-11）", () => {
  it("缩放前后鼠标指向同一世界坐标", () => {
    const before = { x: -70, y: 35, scale: 0.7 };
    const point = { x: 250, y: 180 };
    const after = zoomCanvasAt(before, point, 1.5);
    expect((point.x - after.x) / after.scale).toBeCloseTo((point.x - before.x) / before.scale);
    expect((point.y - after.y) / after.scale).toBeCloseTo((point.y - before.y) / before.scale);
    expect(zoomCanvasAt(before, point, Number.NaN)).toEqual(before);
  });
  it("滚轮单位归一且大滚动不会产生负缩放", () => {
    expect(wheelZoomFactor(1, 1, 800)).toBe(wheelZoomFactor(16, 0, 800));
    expect(wheelZoomFactor(10000, 0, 800)).toBeGreaterThan(0);
    expect(wheelZoomFactor(Number.NaN, 0, 800)).toBe(1);
  });
  it("不同尺寸和负坐标节点居中且落在可见范围", () => {
    const nodes = [
      { id: "a", x: -500, y: -300, width: 200, height: 100 },
      { id: "b", x: 300, y: 200, width: 400, height: 200 },
    ];
    const view = fitCanvasBounds(nodes, 800, 600);
    expect(((-500 + 700) / 2) * view.scale + view.x).toBeCloseTo(400);
    expect(((-300 + 400) / 2) * view.scale + view.y).toBeCloseTo(300);
    expect(-500 * view.scale + view.x).toBeGreaterThanOrEqual(39.9);
    expect(fitCanvasBounds([], 800, 600)).toEqual({ x: 0, y: 0, scale: 1 });
    expect(fitCanvasBounds(nodes, Number.NaN, 600)).toEqual({ x: 0, y: 0, scale: 1 });
  });
  it("原生监听取消默认页面缩放且卸载后恢复", () => {
    const surface = new EventTarget();
    let calls = 0;
    const dispose = bindCanvasWheel(surface as HTMLElement, () => {
      calls++;
    });
    const event = new Event("wheel", { cancelable: true });
    surface.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    dispose();
    surface.dispatchEvent(new Event("wheel"));
    expect(calls).toBe(1);
  });
});
