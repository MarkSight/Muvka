/**
 * 画布选区排列界面测试（D-1105）。
 *
 * 覆盖：
 * 1. CanvasArrangeMenu 展开、三组排列项（对齐 6 项 / 分布 2 项 / 排布 3 项）；
 * 2. 数量门禁与置灰提示：< 2 个不可用、< 3 个分布不可用并带 title 说明；
 * 3. 触发 op 回调。
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CanvasArrangeMenu } from "./CanvasArrangeMenu";

describe("CanvasArrangeMenu", () => {
  afterEach(() => {
    cleanup();
  });
  it("点击触发按钮展开下拉菜单，展示对齐、分布、排布三组", () => {
    const onArrange = vi.fn();
    render(<CanvasArrangeMenu selectedCount={3} onArrange={onArrange} />);

    const trigger = screen.getByTestId("canvas-arrange-menu-trigger");
    expect(trigger).toBeDefined();

    fireEvent.click(trigger);

    expect(screen.getByTestId("canvas-arrange-menu-content")).toBeDefined();
    // 6 个对齐
    expect(screen.getByTestId("arrange-op-align_left")).toBeDefined();
    expect(screen.getByTestId("arrange-op-align_center")).toBeDefined();
    expect(screen.getByTestId("arrange-op-align_right")).toBeDefined();
    expect(screen.getByTestId("arrange-op-align_top")).toBeDefined();
    expect(screen.getByTestId("arrange-op-align_middle")).toBeDefined();
    expect(screen.getByTestId("arrange-op-align_bottom")).toBeDefined();
    // 2 个分布
    expect(screen.getByTestId("arrange-op-distribute_horizontal")).toBeDefined();
    expect(screen.getByTestId("arrange-op-distribute_vertical")).toBeDefined();
    // 3 个排布
    expect(screen.getByTestId("arrange-op-row")).toBeDefined();
    expect(screen.getByTestId("arrange-op-column")).toBeDefined();
    expect(screen.getByTestId("arrange-op-grid")).toBeDefined();
  });

  it("当节点数为 2 时，分布选项置灰且带有至少需要 3 个节点的提示", () => {
    render(<CanvasArrangeMenu selectedCount={2} onArrange={vi.fn()} />);
    fireEvent.click(screen.getByTestId("canvas-arrange-menu-trigger"));

    const distH = screen.getByTestId("arrange-op-distribute_horizontal");
    const distV = screen.getByTestId("arrange-op-distribute_vertical");
    const alignL = screen.getByTestId("arrange-op-align_left");

    expect(distH.getAttribute("disabled")).not.toBeNull();
    expect(distV.getAttribute("disabled")).not.toBeNull();
    expect(alignL.getAttribute("disabled")).toBeNull();

    expect(distH.getAttribute("title")).toMatch(/3/);
  });

  it("点击可用项触发 onArrange 并关闭菜单", () => {
    const onArrange = vi.fn();
    render(<CanvasArrangeMenu selectedCount={3} onArrange={onArrange} />);
    fireEvent.click(screen.getByTestId("canvas-arrange-menu-trigger"));

    const alignL = screen.getByTestId("arrange-op-align_left");
    fireEvent.click(alignL);

    expect(onArrange).toHaveBeenCalledWith("align_left");
    expect(screen.queryByTestId("canvas-arrange-menu-content")).toBeNull();
  });
});

describe("InfiniteCanvas 排列接线（源码 tripwire）", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const canvasSource = fs.readFileSync(path.join(__dirname, "InfiniteCanvas.tsx"), "utf8");

  it("多选工具条接入 CanvasArrangeMenu", () => {
    expect(canvasSource).toContain("<CanvasArrangeMenu");
  });

  it("arrangeSelected 使用 arrangeSelection 算位置并持久化", () => {
    expect(canvasSource).toContain("arrangeSelection(");
    expect(canvasSource).toContain("arrangeSelected");
  });
});
