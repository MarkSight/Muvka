import { describe, expect, it } from "vitest";
import {
  type ArrangeItem,
  CANVAS_ARRANGE_GAP_PX,
  arrangeAvailability,
  arrangeSelection,
} from "./canvasSelectionArrange";

const items: ArrangeItem[] = [
  { id: "a", x: 0, y: 10, w: 100, h: 50 },
  { id: "b", x: 300, y: 80, w: 60, h: 40 },
  { id: "c", x: 150, y: 30, w: 80, h: 100 },
];

describe("arrangeSelection 对齐", () => {
  it("六向对齐只返回位置变化的条目", () => {
    expect(arrangeSelection(items, "align_left")).toEqual({
      b: { x: 0, y: 80 },
      c: { x: 0, y: 30 },
    });
    expect(arrangeSelection(items, "align_right")).toEqual({
      a: { x: 260, y: 10 },
      c: { x: 280, y: 30 },
    });
    // 包围盒横向 [0, 360]，中线 180。
    expect(arrangeSelection(items, "align_center")).toEqual({
      a: { x: 130, y: 10 },
      b: { x: 150, y: 80 },
      c: { x: 140, y: 30 },
    });
    expect(arrangeSelection(items, "align_top")).toEqual({
      b: { x: 300, y: 10 },
      c: { x: 150, y: 10 },
    });
    expect(arrangeSelection(items, "align_bottom")).toEqual({
      a: { x: 0, y: 80 },
      b: { x: 300, y: 90 },
    });
    // 包围盒纵向 [10, 130]，中线 70。
    expect(arrangeSelection(items, "align_middle")).toEqual({
      a: { x: 0, y: 45 },
      b: { x: 300, y: 50 },
      c: { x: 150, y: 20 },
    });
  });

  it("已经对齐时返回空对象而不是 null", () => {
    expect(
      arrangeSelection(
        [
          { id: "a", x: 5, y: 0, w: 10, h: 10 },
          { id: "b", x: 5, y: 40, w: 10, h: 10 },
        ],
        "align_left",
      ),
    ).toEqual({});
  });
});

describe("arrangeSelection 分布与排布", () => {
  it("分布保持首尾端点，中间按等间隙", () => {
    // 按 x 排序 a(0..100) c(150..230) b(300..360)：跨度 360，宽度和 240，间隙 60。
    expect(arrangeSelection(items, "distribute_horizontal")).toEqual({ c: { x: 160, y: 30 } });
    const vertical: ArrangeItem[] = [
      { id: "t", x: 0, y: 0, w: 10, h: 20 },
      { id: "m", x: 0, y: 25, w: 10, h: 20 },
      { id: "u", x: 0, y: 100, w: 10, h: 20 },
    ];
    // 跨度 120，高度和 60，间隙 30。
    expect(arrangeSelection(vertical, "distribute_vertical")).toEqual({ m: { x: 0, y: 50 } });
  });

  it("row / column 以包围盒左上角为锚，间距 40px", () => {
    expect(CANVAS_ARRANGE_GAP_PX).toBe(40);
    // 按 x 排序 a c b；锚 (0, 10)；a 不动，c 在 x=140，b 在 x=140+80+40=260。
    expect(arrangeSelection(items, "row")).toEqual({
      c: { x: 140, y: 10 },
      b: { x: 260, y: 10 },
    });
    // 按 y 排序 a(10) c(30) b(80)；锚 (0, 10)；c 在 y=10+50+40=100，b 在 y=100+100+40=240。
    expect(arrangeSelection(items, "column")).toEqual({
      c: { x: 0, y: 100 },
      b: { x: 0, y: 240 },
    });
  });

  it("grid 列数 ceil(sqrt(n))，按阅读顺序排，格取最大宽高", () => {
    const four: ArrangeItem[] = [
      { id: "p1", x: 0, y: 0, w: 100, h: 50 },
      { id: "p2", x: 400, y: 5, w: 60, h: 80 },
      { id: "p3", x: 10, y: 300, w: 50, h: 50 },
      { id: "p4", x: 380, y: 310, w: 90, h: 40 },
    ];
    // 阅读顺序 p1 p2 / p3 p4，2 列；格宽 100、格高 80，间距 40；锚 (0, 0)。
    expect(arrangeSelection(four, "grid")).toEqual({
      p2: { x: 140, y: 0 },
      p3: { x: 0, y: 120 },
      p4: { x: 140, y: 120 },
    });
  });

  it("坐标四舍五入为整数 px", () => {
    const result = arrangeSelection(
      [
        { id: "a", x: 0, y: 0, w: 11, h: 10 },
        { id: "b", x: 100, y: 0, w: 10, h: 10 },
      ],
      "align_center",
    );
    // 中线 55：a 的 x = 55 - 5.5 = 49.5 → 50；b 的 x = 50。
    expect(result).toEqual({ a: { x: 50, y: 0 }, b: { x: 50, y: 0 } });
    expect(Number.isInteger(result?.a?.x)).toBe(true);
  });
});

describe("arrangeAvailability", () => {
  it("对齐与排布需 ≥ 2 个，分布需 ≥ 3 个；不可用时 arrangeSelection 返回 null", () => {
    expect(arrangeAvailability(1, "align_left")).toBe(false);
    expect(arrangeAvailability(2, "align_left")).toBe(true);
    expect(arrangeAvailability(2, "distribute_horizontal")).toBe(false);
    expect(arrangeAvailability(3, "distribute_vertical")).toBe(true);
    expect(arrangeAvailability(1, "grid")).toBe(false);
    expect(arrangeAvailability(2, "row")).toBe(true);
    expect(arrangeSelection(items.slice(0, 2), "distribute_horizontal")).toBeNull();
    expect(arrangeSelection(items.slice(0, 1), "row")).toBeNull();
  });
});
