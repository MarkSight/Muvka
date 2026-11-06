/**
 * 宫格几何：把一张图按行列、边距、分隔线与内缩切成格子矩形。
 *
 * 浏览器预览线与服务端裁切都调 `computeGridCells`，保证所见即所切；本模块只算矩形，不读图。
 */
import { z } from "zod";

/** 像素矩形，单位 px，原点在图左上角。 */
export interface PixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 宫格版式：行列 1～6，边距 / 分隔线 / 内缩均为整数像素。 */
export const GridLayoutSchema = z
  .object({
    rows: z.number().int().min(1).max(6),
    cols: z.number().int().min(1).max(6),
    margin: z
      .object({
        top: z.number().int().min(0).max(512),
        right: z.number().int().min(0).max(512),
        bottom: z.number().int().min(0).max(512),
        left: z.number().int().min(0).max(512),
      })
      .strict(),
    gutter: z
      .object({ x: z.number().int().min(0).max(256), y: z.number().int().min(0).max(256) })
      .strict(),
    /** 每格四边再内缩，切掉残留分隔线。 */
    insetPx: z.number().int().min(0).max(64),
  })
  .strict();

/** 宫格版式的推断类型。 */
export type GridLayout = z.infer<typeof GridLayoutSchema>;

/** 常用行列预设；边距、分隔线与内缩由界面另行给出。 */
export const GRID_PRESETS = {
  "2x2": { rows: 2, cols: 2 },
  "3x3": { rows: 3, cols: 3 },
  "1x3": { rows: 1, cols: 3 },
  "3x1": { rows: 3, cols: 1 },
} as const;

/** 内缩后格子的最小边长，单位 px；更小的格子没有切分价值。 */
export const GRID_MIN_CELL_PX = 32;

/** 一个格子：行列从 0 起，`rect` 已扣除内缩。 */
export interface GridCell {
  row: number;
  col: number;
  rect: PixelRect;
}

/**
 * 计算全部格子，行优先。
 *
 * 单格宽 = floor((宽 − 左右边距 − 列间分隔线) / 列数)，高同理；余数像素留在右 / 下边缘，不分摊，
 * 这样结果确定、可预期。内缩后任一格边长小于 {@link GRID_MIN_CELL_PX} 即拒绝。
 */
export function computeGridCells(
  width: number,
  height: number,
  layout: GridLayout,
):
  | { ok: true; cells: GridCell[] }
  | { ok: false; code: "grid_cell_too_small" | "grid_layout_invalid" } {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    return { ok: false, code: "grid_layout_invalid" };
  }
  if (!GridLayoutSchema.safeParse(layout).success)
    return { ok: false, code: "grid_layout_invalid" };
  const { rows, cols, margin, gutter, insetPx } = layout;
  const usableW = width - margin.left - margin.right - gutter.x * (cols - 1);
  const usableH = height - margin.top - margin.bottom - gutter.y * (rows - 1);
  const cellW = Math.floor(usableW / cols);
  const cellH = Math.floor(usableH / rows);
  const innerW = cellW - insetPx * 2;
  const innerH = cellH - insetPx * 2;
  if (usableW < 1 || usableH < 1 || innerW < GRID_MIN_CELL_PX || innerH < GRID_MIN_CELL_PX) {
    return { ok: false, code: "grid_cell_too_small" };
  }
  const cells: GridCell[] = [];
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      cells.push({
        row,
        col,
        rect: {
          x: margin.left + col * (cellW + gutter.x) + insetPx,
          y: margin.top + row * (cellH + gutter.y) + insetPx,
          width: innerW,
          height: innerH,
        },
      });
    }
  }
  return { ok: true, cells };
}
