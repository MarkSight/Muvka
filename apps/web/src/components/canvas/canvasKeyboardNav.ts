export type CanvasDirection = "up" | "down" | "left" | "right";
export interface CanvasFocusPoint {
  id: string;
  x: number;
  y: number;
}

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
    .filter(({ forward, lateral }) => forward > 0 && lateral <= forward);
  matching.sort((a, b) => a.distance - b.distance || a.candidate.id.localeCompare(b.candidate.id));
  return matching[0]?.candidate.id ?? null;
}
