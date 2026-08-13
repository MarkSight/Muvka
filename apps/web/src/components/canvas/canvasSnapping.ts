import type { CanvasPoint } from "./canvasGraph";

export const SNAP_THRESHOLD_SCREEN_PX = 8;
export const SNAP_FAST_VELOCITY = 800;
export const SNAP_KIND_PRIORITY = ["edge", "anchor", "gap"] as const;
export type SnapKind = (typeof SNAP_KIND_PRIORITY)[number];

export interface NodeBounds {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SnapGuide {
  kind: SnapKind;
  from: CanvasPoint;
  to: CanvasPoint;
  label?: string;
  snapPosition?: CanvasPoint;
}

export interface TimedPointerSample {
  pointerId: number;
  clientX: number;
  clientY: number;
  x: number;
  y: number;
  t: number;
}

export interface EndpointBinding {
  mode: "center" | "precise";
  point: CanvasPoint;
}

const validBounds = (node: NodeBounds) =>
  [node.x, node.y, node.width, node.height].every(Number.isFinite) &&
  node.width >= 0 &&
  node.height >= 0;

function candidate(
  current: { guide: SnapGuide; distance: number } | null,
  guide: SnapGuide,
  distance: number,
) {
  if (!current) return { guide, distance };
  const currentPriority = SNAP_KIND_PRIORITY.indexOf(current.guide.kind);
  const nextPriority = SNAP_KIND_PRIORITY.indexOf(guide.kind);
  if (
    nextPriority < currentPriority ||
    (nextPriority === currentPriority && distance < current.distance)
  )
    return { guide, distance };
  return current;
}

export function computeSnapGuides(
  dragged: NodeBounds,
  others: NodeBounds[],
  scale: number,
): SnapGuide[] {
  if (!validBounds(dragged) || !Number.isFinite(scale) || scale <= 0) return [];
  const threshold = SNAP_THRESHOLD_SCREEN_PX / scale;
  const validOthers = others.filter((node) => node.id !== dragged.id && validBounds(node));
  let selected: { guide: SnapGuide; distance: number } | null = null;
  const right = dragged.x + dragged.width;
  const bottom = dragged.y + dragged.height;
  const centerX = dragged.x + dragged.width / 2;
  const centerY = dragged.y + dragged.height / 2;

  for (const other of validOthers) {
    const otherRight = other.x + other.width;
    const otherBottom = other.y + other.height;
    const otherCenterX = other.x + other.width / 2;
    const otherCenterY = other.y + other.height / 2;
    const edgeX: [number, number][] = [
      [dragged.x, other.x],
      [dragged.x, otherRight - dragged.width],
      [right, otherRight - dragged.width],
      [right, other.x - dragged.width],
    ];
    const edgeY: [number, number][] = [
      [dragged.y, other.y],
      [dragged.y, otherBottom - dragged.height],
      [bottom, otherBottom - dragged.height],
      [bottom, other.y - dragged.height],
    ];
    for (const [actual, snapped] of edgeX) {
      const distance = Math.abs(actual - snapped);
      if (distance <= threshold)
        selected = candidate(
          selected,
          {
            kind: "edge",
            from: { x: snapped, y: Math.min(dragged.y, other.y) },
            to: { x: snapped, y: Math.max(bottom, otherBottom) },
            snapPosition: { x: snapped, y: dragged.y },
          },
          distance,
        );
    }
    for (const [actual, snapped] of edgeY) {
      const distance = Math.abs(actual - snapped);
      if (distance <= threshold)
        selected = candidate(
          selected,
          {
            kind: "edge",
            from: { x: Math.min(dragged.x, other.x), y: snapped },
            to: { x: Math.max(right, otherRight), y: snapped },
            snapPosition: { x: dragged.x, y: snapped },
          },
          distance,
        );
    }
    const anchorX: [number, number][] = [
      [centerX, otherCenterX],
      [dragged.x, other.x],
      [right, otherRight],
    ];
    const anchorY: [number, number][] = [
      [centerY, otherCenterY],
      [dragged.y, other.y],
      [bottom, otherBottom],
    ];
    for (const [actual, snapped] of anchorX) {
      const distance = Math.abs(actual - snapped);
      if (distance <= threshold)
        selected = candidate(
          selected,
          {
            kind: "anchor",
            from: { x: snapped, y: Math.min(dragged.y, other.y) },
            to: { x: snapped, y: Math.max(bottom, otherBottom) },
            snapPosition: { x: snapped - dragged.width / 2, y: dragged.y },
          },
          distance,
        );
    }
    for (const [actual, snapped] of anchorY) {
      const distance = Math.abs(actual - snapped);
      if (distance <= threshold)
        selected = candidate(
          selected,
          {
            kind: "anchor",
            from: { x: Math.min(dragged.x, other.x), y: snapped },
            to: { x: Math.max(right, otherRight), y: snapped },
            snapPosition: { x: dragged.x, y: snapped - dragged.height / 2 },
          },
          distance,
        );
    }
  }

  if (!selected) {
    for (let i = 0; i < validOthers.length && !selected; i += 1) {
      for (let j = i + 1; j < validOthers.length && !selected; j += 1) {
        const first = validOthers[i];
        const second = validOthers[j];
        if (!first || !second) continue;
        const horizontal: [NodeBounds, NodeBounds] =
          first.x <= second.x ? [first, second] : [second, first];
        const gapX = horizontal[1].x - (horizontal[0].x + horizontal[0].width);
        const desiredX = horizontal[0].x + horizontal[0].width + gapX;
        const distanceX = Math.abs(dragged.x - desiredX);
        if (gapX >= 0 && distanceX <= threshold) {
          selected = {
            guide: {
              kind: "gap",
              from: { x: desiredX, y: Math.min(first.y, second.y) },
              to: { x: desiredX, y: Math.max(first.y + first.height, second.y + second.height) },
              label: String(Math.round(gapX)),
              snapPosition: { x: desiredX, y: dragged.y },
            },
            distance: distanceX,
          };
        }
        const vertical: [NodeBounds, NodeBounds] =
          first.y <= second.y ? [first, second] : [second, first];
        const gapY = vertical[1].y - (vertical[0].y + vertical[0].height);
        const desiredY = vertical[0].y + vertical[0].height + gapY;
        const distanceY = Math.abs(dragged.y - desiredY);
        if (!selected && gapY >= 0 && distanceY <= threshold) {
          selected = {
            guide: {
              kind: "gap",
              from: { x: Math.min(first.x, second.x), y: desiredY },
              to: { x: Math.max(first.x + first.width, second.x + second.width), y: desiredY },
              label: String(Math.round(gapY)),
              snapPosition: { x: dragged.x, y: desiredY },
            },
            distance: distanceY,
          };
        }
      }
    }
  }

  return selected ? [selected.guide] : [];
}

export function resolveEndpointBinding(
  samples: TimedPointerSample[],
  modifierActive: boolean,
  hitTarget: { id: string; x: number; y: number } | null,
): EndpointBinding | null {
  if (!hitTarget) return null;
  const last = samples.at(-1);
  const previous = samples.at(-2);
  const seconds = last && previous ? Math.max(0, last.t - previous.t) / 1000 : 0;
  const distance = last && previous ? Math.hypot(last.x - previous.x, last.y - previous.y) : 0;
  const velocity = seconds > 0 ? distance / seconds : 0;
  const center = !modifierActive && velocity >= SNAP_FAST_VELOCITY;
  return {
    mode: center ? "center" : "precise",
    point: center
      ? { x: hitTarget.x, y: hitTarget.y }
      : { x: last?.x ?? hitTarget.x, y: last?.y ?? hitTarget.y },
  };
}
