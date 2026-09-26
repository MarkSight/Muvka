/**
 * 画布方向键导航：在二维排布的节点里找指定方向上最近的邻居。
 *
 * 单位：`x`/`y` 是画布世界坐标（px），只比较相对位置，因此与缩放无关。
 * 调用方是 `InfiniteCanvas.tsx` 的键盘处理；改这里的锥形判定会同时影响四个方向键的落点。
 */

/** 四个方向键对应的移动方向。 */
export type CanvasDirection = "up" | "down" | "left" | "right";
/** 参与方向导航的节点焦点位置（世界坐标 px）。 */
export interface CanvasFocusPoint {
  id: string;
  x: number;
  y: number;
}

/**
 * 返回指定方向上最近的节点 id；没有候选时返回 null（调用方保持当前焦点）。
 *
 * 候选条件是一个 45° 锥形：前向投影必须为正，且横向偏移不超过前向距离，
 * 因此斜后方的节点不会被选中。距离相同时按 id 字典序取，保证结果稳定可测。
 */
export function findNearestInDirection(
  from: CanvasFocusPoint,
  candidates: CanvasFocusPoint[],
  direction: CanvasDirection,
): string | null {
  const vector =
    direction === "up"
      ? { x: 0, y: -1 }
      : direction === "down"
        ? { x: 0, y: 1 }
        : direction === "left"
          ? { x: -1, y: 0 }
          : { x: 1, y: 0 };
  const matching = candidates
    .filter((candidate) => candidate.id !== from.id)
    .map((candidate) => {
      const dx = candidate.x - from.x;
      const dy = candidate.y - from.y;
      return {
        candidate,
        forward: dx * vector.x + dy * vector.y,
        lateral: Math.abs(dx * vector.y - dy * vector.x),
        distance: Math.hypot(dx, dy),
      };
    })
    // 只留 45° 锥形内的候选：forward > 0 必须在前方，lateral <= forward 排除斜后方。
    .filter(({ forward, lateral }) => forward > 0 && lateral <= forward);
  matching.sort((a, b) => a.distance - b.distance || a.candidate.id.localeCompare(b.candidate.id));
  return matching[0]?.candidate.id ?? null;
}
