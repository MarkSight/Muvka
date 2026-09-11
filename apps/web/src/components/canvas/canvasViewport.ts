import type { NodeBounds } from "./canvasSnapping";

export interface CanvasViewport {
  x: number;
  y: number;
  scale: number;
}
export const CANVAS_MIN_SCALE = 0.05;
export const CANVAS_MAX_SCALE = 3;
const FIT_PADDING = 40;
const WHEEL_LINE_HEIGHT = 16;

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

export function wheelZoomFactor(delta: number, mode: number, height: number): number {
  if (!Number.isFinite(delta) || !Number.isFinite(mode) || !Number.isFinite(height)) return 1;
  const pixels = delta * (mode === 1 ? WHEEL_LINE_HEIGHT : mode === 2 ? height : 1);
  return Math.exp(-Math.max(-600, Math.min(600, pixels)) * 0.0015);
}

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

/** The listener must be native and explicitly non-passive to cancel browser zoom. */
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
