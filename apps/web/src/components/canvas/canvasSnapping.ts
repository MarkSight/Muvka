/**
 * 画布拖拽吸附：计算对齐辅助线，以及松手时端点落在目标中心还是指针精确位置。
 *
 * 单位与阈值：阈值是屏幕像素 `SNAP_THRESHOLD_SCREEN_PX = 8`，进世界坐标前除以缩放
 *   （`threshold = 8 / scale`）——放大后更精细，缩小后也不会变得过粘。
 * 不变量：
 *   1. 一次最多返回一条辅助线：按 `SNAP_KIND_PRIORITY`（边 → 中心 → 间距）取优先级最高的，
 *      同级比距离；
 *   2. 缩放非正或拖动节点几何非法时返回空数组，不会产出 NaN 坐标；
 *   3. 只给建议落点（`snapPosition`），不改传入的节点数据。
 * 影响面：节点拖拽（对齐辅助线与落点）与连线松手（端点绑定）都读这里的判定，
 *   改阈值或优先级会同时改变这两种交互的手感。
 * 回归：`canvasSnapping.test.ts` 锁住右边缘对齐与中心对齐两个 2026-09-11 的修复，
 *   改偏移量算法前先看那两条断言。
 */
import type { CanvasPoint } from "./canvasGraph";

/** 吸附阈值（屏幕像素），单位是屏幕不是世界坐标。 */
export const SNAP_THRESHOLD_SCREEN_PX = 8;
/** 「快速拖拽」阈值（世界坐标 px/s）：超过它且没按修饰键时，端点吸附到目标中心。 */
export const SNAP_FAST_VELOCITY = 800;
/** 候选辅助线的优先级顺序，也是 `candidate` 的比较依据；改顺序会改变同位置选哪条线。 */
export const SNAP_KIND_PRIORITY = ["edge", "anchor", "gap"] as const;
/** 辅助线种类，即 `SNAP_KIND_PRIORITY` 里的取值（边对齐、中心锚点、等距间距）。 */
export type SnapKind = (typeof SNAP_KIND_PRIORITY)[number];

/** 参与吸附计算的节点矩形，世界坐标 px。 */
export interface NodeBounds {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * 一条辅助线。
 *
 * `from`/`to` 是辅助线两端的画布世界坐标（用于画 SVG 线）；`label` 是显示在线上方的数字；
 * `snapPosition` 是采纳后拖动节点应取的左上角，缺省表示这条线只是提示、不移动节点。
 */
export interface SnapGuide {
  kind: SnapKind;
  from: CanvasPoint;
  to: CanvasPoint;
  label?: string;
  snapPosition?: CanvasPoint;
}

/**
 * 带时间的指针采样：`clientX/clientY` 是屏幕坐标，`x/y` 是世界坐标，`t` 是毫秒时间戳。
 *
 * 速度判定用世界坐标差值除以时间差，因此缩放不影响「甩一下」的手感判定。
 */
export interface TimedPointerSample {
  pointerId: number;
  clientX: number;
  clientY: number;
  x: number;
  y: number;
  t: number;
}

/** 松手时端点的落法：`center` 吸到目标中心，`precise` 用指针最后的世界坐标。 */
export interface EndpointBinding {
  mode: "center" | "precise";
  point: CanvasPoint;
}

/** 几何必须四个数都有限且宽高非负；零尺寸节点仍参与（刚建、还没量过尺寸）。 */
const validBounds = (node: NodeBounds) =>
  [node.x, node.y, node.width, node.height].every(Number.isFinite) &&
  node.width >= 0 &&
  node.height >= 0;

/** 在已有最优候选与一个新候选之间取优：先比种类优先级，同级再比距离。 */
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

/**
 * 计算拖动节点对其它节点的吸附辅助线；没有命中阈值内的对齐关系时返回空数组。
 *
 * 阈值随缩放换算成世界坐标；依次考虑边对齐（左/右、上/下互相贴合）、中心锚点对齐，
 * 以及任意两个其它节点形成的区间（等距延伸、在区间内居中）。
 * 横纵两轴共用同一个「最优」槽位，不按轴分开，因此返回值最多 1 条。
 */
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
  // 在已有区间两侧按同样的间距扩展，或在区间内居中——「复制间距」的手感来源。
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

/**
 * 松手时决定端点落法：按住修饰键（Alt）始终精确落点；没按且甩得够快（>= `SNAP_FAST_VELOCITY`）
 * 时吸附到命中目标的中心，方便快速连线。
 *
 * 没有命中目标时返回 null（调用方据此取消这次连线）。速度由最后两条采样算出；
 * 采样不足两条按 0 速度处理，即第一次松手总是精确落点。
 */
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
