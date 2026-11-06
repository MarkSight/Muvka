import { describe, expect, it } from "vitest";
import { GRID_MIN_CELL_PX, GRID_PRESETS, GridLayoutSchema, computeGridCells } from "./imageGrid.js";

const plain = (rows: number, cols: number) =>
  GridLayoutSchema.parse({
    rows,
    cols,
    margin: { top: 0, right: 0, bottom: 0, left: 0 },
    gutter: { x: 0, y: 0 },
    insetPx: 0,
  });

describe("computeGridCells", () => {
  it("2x2 均分，格子按行优先排列", () => {
    const result = computeGridCells(200, 100, plain(2, 2));
    expect(result).toEqual({
      ok: true,
      cells: [
        { row: 0, col: 0, rect: { x: 0, y: 0, width: 100, height: 50 } },
        { row: 0, col: 1, rect: { x: 100, y: 0, width: 100, height: 50 } },
        { row: 1, col: 0, rect: { x: 0, y: 50, width: 100, height: 50 } },
        { row: 1, col: 1, rect: { x: 100, y: 50, width: 100, height: 50 } },
      ],
    });
  });

  it("3x3 余数像素落在右 / 下边缘，格子尺寸一致", () => {
    const result = computeGridCells(100, 100, plain(3, 3));
    if (!result.ok) throw new Error("expected ok");
    expect(result.cells).toHaveLength(9);
    for (const cell of result.cells) expect(cell.rect.width).toBe(33);
    expect(result.cells[2]?.rect.x).toBe(66);
    expect(66 + 33).toBeLessThan(100);
  });

  it("1x3 与 3x1 预设", () => {
    expect(GRID_PRESETS["1x3"]).toEqual({ rows: 1, cols: 3 });
    expect(GRID_PRESETS["3x1"]).toEqual({ rows: 3, cols: 1 });
    const row = computeGridCells(120, 40, plain(1, 3));
    const column = computeGridCells(40, 120, plain(3, 1));
    expect(row.ok && row.cells.map((cell) => cell.rect.x)).toEqual([0, 40, 80]);
    expect(column.ok && column.cells.map((cell) => cell.rect.y)).toEqual([0, 40, 80]);
  });

  it("边距、分隔线与内缩共同决定格子矩形", () => {
    const layout = GridLayoutSchema.parse({
      rows: 1,
      cols: 2,
      margin: { top: 10, right: 10, bottom: 10, left: 10 },
      gutter: { x: 20, y: 0 },
      insetPx: 2,
    });
    const result = computeGridCells(220, 120, layout);
    expect(result).toEqual({
      ok: true,
      cells: [
        { row: 0, col: 0, rect: { x: 12, y: 12, width: 86, height: 96 } },
        { row: 0, col: 1, rect: { x: 122, y: 12, width: 86, height: 96 } },
      ],
    });
  });

  it("6x6 的像素边界：格子恰为 32px 可行，31px 拒绝", () => {
    expect(GRID_MIN_CELL_PX).toBe(32);
    expect(computeGridCells(192, 192, plain(6, 6)).ok).toBe(true);
    expect(computeGridCells(191, 192, plain(6, 6))).toEqual({
      ok: false,
      code: "grid_cell_too_small",
    });
    expect(computeGridCells(192, 191, plain(6, 6))).toEqual({
      ok: false,
      code: "grid_cell_too_small",
    });
  });

  it("边距吃光画面或内缩使格子过小时拒绝；非法输入返回 grid_layout_invalid", () => {
    const layout = GridLayoutSchema.parse({
      rows: 2,
      cols: 2,
      margin: { top: 100, right: 100, bottom: 100, left: 100 },
      gutter: { x: 0, y: 0 },
      insetPx: 0,
    });
    expect(computeGridCells(150, 150, layout)).toEqual({ ok: false, code: "grid_cell_too_small" });
    expect(computeGridCells(0, 100, plain(2, 2))).toEqual({
      ok: false,
      code: "grid_layout_invalid",
    });
    expect(computeGridCells(100.5, 100, plain(2, 2))).toEqual({
      ok: false,
      code: "grid_layout_invalid",
    });
  });

  it("schema 拒绝越界行列与多余字段", () => {
    expect(GridLayoutSchema.safeParse({ ...plain(2, 2), rows: 7 }).success).toBe(false);
    expect(GridLayoutSchema.safeParse({ ...plain(2, 2), extra: 1 }).success).toBe(false);
    expect(GridLayoutSchema.safeParse({ ...plain(2, 2), insetPx: 65 }).success).toBe(false);
  });
});
