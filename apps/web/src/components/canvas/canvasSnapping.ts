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
  const best: { selected: { guide: SnapGuide; distance: number } | null } = { selected: null };
  const right = dragged.x + dragged.width;
  const bottom = dragged.y + dragged.height;

  const considerAxis = (
    axis: "x" | "y",
    target: number,
    offset: number,
    kind: SnapKind,
    other: NodeBounds,
  ) => {
    const actual = dragged[axis] + offset;
    const distance = Math.abs(actual - target);
    if (distance > threshold) return;
    const position = { x: dragged.x, y: dragged.y, [axis]: target - offset };
    best.selected = candidate(
      best.selected,
      {
        kind,
        from:
          axis === "x"
            ? { x: target, y: Math.min(dragged.y, other.y) }
            : { x: Math.min(dragged.x, other.x), y: target },
        to:
          axis === "x"
            ? { x: target, y: Math.max(bottom, other.y + other.height) }
            : { x: Math.max(right, other.x + other.width), y: target },
        snapPosition: position,
      },
      distance,
    );
  };
  for (const other of validOthers) {
    for (const target of [other.x, other.x + other.width]) {
      for (const offset of [0, dragged.width]) considerAxis("x", target, offset, "edge", other);
    }
    for (const target of [other.y, other.y + other.height]) {
      for (const offset of [0, dragged.height]) considerAxis("y", target, offset, "edge", other);
    }
    considerAxis("x", other.x + other.width / 2, dragged.width / 2, "anchor", other);
    considerAxis("y", other.y + other.height / 2, dragged.height / 2, "anchor", other);
  }
  // Extend an existing interval on either side, or center a node inside it.
  for (let i = 0; i < validOthers.length; i++) {
    for (let j = i + 1; j < validOthers.length; j++) {
      const a = validOthers[i];
      const b = validOthers[j];
      if (!a || !b) continue;
      for (const axis of ["x", "y"] as const) {
        const size = axis === "x" ? "width" : "height";
        const [first, second] = a[axis] <= b[axis] ? [a, b] : [b, a];
        const gap = second[axis] - first[axis] - first[size];
        if (gap < 0) continue;
        for (const target of [
          first[axis] - gap - dragged[size],
          second[axis] + second[size] + gap,
        ]) {
          considerAxis(axis, target, 0, "gap", second);
        }
        if (gap >= dragged[size])
          considerAxis(
            axis,
            first[axis] + first[size] + (gap - dragged[size]) / 2,
            0,
            "gap",
            second,
          );
      }
    }
  }

  return best.selected ? [best.selected.guide] : [];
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
