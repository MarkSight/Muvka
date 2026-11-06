/**
 * 画布选区排列的纯几何：六向对齐、水平 / 垂直分布、成行 / 成列 / 宫格排布。
 *
 * 只算数不碰 DOM：入参是世界坐标下的节点包围盒（宽高含身份条与操作条，由调用方用 `boundsAt` 给出），
 * 返回「位置有变化的节点」的新坐标；调用方把结果并入布局并走既有的撤销与持久化路径。
 * 不变量：坐标四舍五入为整数 px；不可执行（数量不足）返回 `null`，与按钮置灰是同一判据
 * （`arrangeAvailability`）；已经满足排列的节点不出现在结果里。
 * 设计：docs/designs/2026-11-05-画布与项目归档.md D-1105。
 */

/** 排列间距：成行 / 成列 / 宫格相邻节点之间的空隙，单位世界坐标 px。 */
export const CANVAS_ARRANGE_GAP_PX = 40;

export type ArrangeOp =
  | "align_left"
  | "align_center"
  | "align_right"
  | "align_top"
  | "align_middle"
  | "align_bottom"
  | "distribute_horizontal"
  | "distribute_vertical"
  | "row"
  | "column"
  | "grid";

/** 世界坐标 px 下的节点包围盒。 */
export interface ArrangeItem {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

type Positions = Record<string, { x: number; y: number }>;

/** 该操作最少需要的节点数：分布 3 个（首尾不动、中间才有意义），其余 2 个。 */
function minimumCount(op: ArrangeOp): number {
  return op === "distribute_horizontal" || op === "distribute_vertical" ? 3 : 2;
}

/** 当前选中的数量能否执行该操作；工具条按钮置灰用的就是它。 */
export function arrangeAvailability(count: number, op: ArrangeOp): boolean {
  return count >= minimumCount(op);
}

/** 只保留相对原位置有变化的条目，并把坐标取整。 */
function changedOnly(
  items: ArrangeItem[],
  target: Map<string, { x: number; y: number }>,
): Positions {
  const out: Positions = {};
  for (const item of items) {
    const next = target.get(item.id);
    if (!next) continue;
    const x = Math.round(next.x);
    const y = Math.round(next.y);
    if (x !== item.x || y !== item.y) out[item.id] = { x, y };
  }
  return out;
}

/** 阅读顺序：按 y 排序后，与行首 y 相差不超过最小节点高一半的归同一行，行内按 x。 */
function readingOrder(items: ArrangeItem[]): ArrangeItem[] {
  const tolerance = Math.min(...items.map((item) => item.h)) / 2;
  const byY = [...items].sort((left, right) => left.y - right.y || left.x - right.x);
  const rows: ArrangeItem[][] = [];
  let rowStart = Number.NEGATIVE_INFINITY;
  for (const item of byY) {
    const row = rows[rows.length - 1];
    if (row && item.y - rowStart <= tolerance) {
      row.push(item);
    } else {
      rows.push([item]);
      rowStart = item.y;
    }
  }
  return rows.flatMap((row) => row.sort((left, right) => left.x - right.x));
}

/** 按选区排列；数量不足返回 `null`。 */
export function arrangeSelection(
  items: ArrangeItem[],
  op: ArrangeOp,
  gapPx = CANVAS_ARRANGE_GAP_PX,
): Positions | null {
  if (!arrangeAvailability(items.length, op)) return null;
  const minX = Math.min(...items.map((item) => item.x));
  const minY = Math.min(...items.map((item) => item.y));
  const maxRight = Math.max(...items.map((item) => item.x + item.w));
  const maxBottom = Math.max(...items.map((item) => item.y + item.h));
  const target = new Map<string, { x: number; y: number }>();
  const place = (item: ArrangeItem, x: number, y: number) => target.set(item.id, { x, y });

  switch (op) {
    case "align_left":
      for (const item of items) place(item, minX, item.y);
      break;
    case "align_center":
      for (const item of items) place(item, (minX + maxRight) / 2 - item.w / 2, item.y);
      break;
    case "align_right":
      for (const item of items) place(item, maxRight - item.w, item.y);
      break;
    case "align_top":
      for (const item of items) place(item, item.x, minY);
      break;
    case "align_middle":
      for (const item of items) place(item, item.x, (minY + maxBottom) / 2 - item.h / 2);
      break;
    case "align_bottom":
      for (const item of items) place(item, item.x, maxBottom - item.h);
      break;
    case "distribute_horizontal": {
      const sorted = [...items].sort((left, right) => left.x - right.x);
      const last = sorted[sorted.length - 1] as ArrangeItem;
      const first = sorted[0] as ArrangeItem;
      const gap =
        (last.x + last.w - first.x - sorted.reduce((sum, item) => sum + item.w, 0)) /
        (sorted.length - 1);
      let cursor = first.x;
      for (const item of sorted) {
        place(item, cursor, item.y);
        cursor += item.w + gap;
      }
      break;
    }
    case "distribute_vertical": {
      const sorted = [...items].sort((left, right) => left.y - right.y);
      const last = sorted[sorted.length - 1] as ArrangeItem;
      const first = sorted[0] as ArrangeItem;
      const gap =
        (last.y + last.h - first.y - sorted.reduce((sum, item) => sum + item.h, 0)) /
        (sorted.length - 1);
      let cursor = first.y;
      for (const item of sorted) {
        place(item, item.x, cursor);
        cursor += item.h + gap;
      }
      break;
    }
    case "row": {
      let cursor = minX;
      for (const item of [...items].sort((left, right) => left.x - right.x)) {
        place(item, cursor, minY);
        cursor += item.w + gapPx;
      }
      break;
    }
    case "column": {
      let cursor = minY;
      for (const item of [...items].sort((left, right) => left.y - right.y)) {
        place(item, minX, cursor);
        cursor += item.h + gapPx;
      }
      break;
    }
    case "grid": {
      const columns = Math.ceil(Math.sqrt(items.length));
      const cellW = Math.max(...items.map((item) => item.w));
      const cellH = Math.max(...items.map((item) => item.h));
      readingOrder(items).forEach((item, index) => {
        place(
          item,
          minX + (index % columns) * (cellW + gapPx),
          minY + Math.floor(index / columns) * (cellH + gapPx),
        );
      });
      break;
    }
  }
  return changedOnly(items, target);
}
