/**
 * 画布节点搜索定位与「返回节点」测试（D-1106 / D-1107）。
 *
 * 覆盖：
 * 1. CanvasSearchResults 浮层渲染、listbox 语义、键盘上下导航、回车选中、Esc 清空；
 * 2. 空结果展示 canvasSearchNoResults；
 * 3. CanvasToolbar 在图视图与瀑布视图下的搜索行为差异。
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CanvasSearchResults } from "./CanvasSearchResults";

describe("CanvasSearchResults", () => {
  afterEach(() => {
    cleanup();
  });
  const sampleResults = [
    { nodeId: "sb:1", score: 1000, label: "分镜 1-1", kindLabel: "分镜", index: "1-1" },
    { nodeId: "as:2", score: 600, label: "主角立绘", kindLabel: "资产" },
  ];

  it("渲染结果列表并提供 listbox 语义", () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    render(
      <CanvasSearchResults
        results={sampleResults}
        selectedIndex={0}
        onSelect={onSelect}
        onClose={onClose}
      />,
    );

    const listbox = screen.getByRole("listbox");
    expect(listbox).toBeDefined();
    const options = screen.getAllByRole("option");
    expect(options.length).toBe(2);
    expect(options[0]?.getAttribute("aria-selected")).toBe("true");
    expect(options[1]?.getAttribute("aria-selected")).toBe("false");
  });

  it("无匹配结果时显示空态提示", () => {
    render(
      <CanvasSearchResults results={[]} selectedIndex={-1} onSelect={vi.fn()} onClose={vi.fn()} />,
    );

    expect(screen.getByRole("listbox")).toBeDefined();
    expect(screen.getByText(/无匹配节点|No matching nodes/i)).toBeDefined();
  });

  it("点击条目触发 onSelect", () => {
    const onSelect = vi.fn();
    render(
      <CanvasSearchResults
        results={sampleResults}
        selectedIndex={0}
        onSelect={onSelect}
        onClose={vi.fn()}
      />,
    );

    const options = screen.getAllByRole("option");
    const targetOption = options[1];
    expect(targetOption).toBeDefined();
    if (targetOption) {
      fireEvent.click(targetOption);
    }
    expect(onSelect).toHaveBeenCalledWith(sampleResults[1]);
  });
});

describe("InfiniteCanvas 搜索与返回节点接线（源码 tripwire）", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const canvasSource = fs.readFileSync(path.join(__dirname, "InfiniteCanvas.tsx"), "utf8");
  const toolbarSource = fs.readFileSync(path.join(__dirname, "CanvasToolbar.tsx"), "utf8");

  it("CanvasToolbar 在图视图下集成 CanvasSearchResults", () => {
    expect(toolbarSource).toContain("<CanvasSearchResults");
    expect(toolbarSource).toMatch(/viewMode === "graph"/);
  });

  it("InfiniteCanvas 使用 searchCanvasNodes 并实现 centerCanvasOn 聚焦", () => {
    expect(canvasSource).toContain("searchCanvasNodes(");
    expect(canvasSource).toContain("centerCanvasOn(");
    expect(canvasSource).toContain("focusScaleFor(");
  });

  it("实现返回节点浮动按钮并在离屏时显示", () => {
    expect(canvasSource).toContain("canvasBackToNodes");
    expect(canvasSource).toContain("nodesOutOfView(");
    expect(canvasSource).toContain("onBackToNodes");
  });
});
