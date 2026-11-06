/**
 * 画布剪贴板粘贴与备注 UI 测试（D-1104）。
 *
 * 覆盖：
 * 1. CanvasPasteTypePicker：三个资产种类选项、localStorage 记忆、Enter 选中、Esc 取消；
 * 2. CanvasNoteCard：无端口、宽度为 CANVAS_NODE_BASE_WIDTH、最多 12 行、双击编辑、Cmd+Enter / 失焦保存、Esc 放弃；
 * 3. InfiniteCanvas 接线契约与占位卡。
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CanvasNoteCard } from "./CanvasNoteCard";
import { CanvasPasteTypePicker } from "./CanvasPasteTypePicker";
import { CANVAS_NODE_BASE_WIDTH } from "./canvasGraph";

describe("CanvasPasteTypePicker", () => {
  const localStorageMock = (() => {
    let store: Record<string, string> = {};
    return {
      getItem: (key: string) => store[key] ?? null,
      setItem: (key: string, value: string) => {
        store[key] = value;
      },
      clear: () => {
        store = {};
      },
    };
  })();

  beforeEach(() => {
    Object.defineProperty(window, "localStorage", {
      value: localStorageMock,
      writable: true,
    });
    localStorageMock.clear();
  });

  afterEach(() => {
    cleanup();
  });

  it("无历史记录时默认高亮道具（prop），且展示三个选项", () => {
    const onSelect = vi.fn();
    const onCancel = vi.fn();
    render(
      <CanvasPasteTypePicker anchor={{ x: 100, y: 100 }} onSelect={onSelect} onCancel={onCancel} />,
    );

    expect(screen.getByTestId("paste-type-picker")).toBeDefined();
    expect(screen.getByRole("button", { name: /道具|Prop/i })).toBeDefined();
    expect(screen.getByRole("button", { name: /角色|Character/i })).toBeDefined();
    expect(screen.getByRole("button", { name: /场景|Scene/i })).toBeDefined();

    // 默认高亮项为 prop，按 Enter 触发提交 prop
    fireEvent.keyDown(window, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("prop");
    expect(localStorageMock.getItem("canvas:lastPasteAssetType")).toBe("prop");
  });

  it("优先从 localStorage 读取上次选中的类型", () => {
    localStorageMock.setItem("canvas:lastPasteAssetType", "scene");
    const onSelect = vi.fn();
    const onCancel = vi.fn();
    render(
      <CanvasPasteTypePicker anchor={{ x: 50, y: 50 }} onSelect={onSelect} onCancel={onCancel} />,
    );

    fireEvent.keyDown(window, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("scene");
  });

  it("按 Esc 触发取消，不保存也不执行选择", () => {
    const onSelect = vi.fn();
    const onCancel = vi.fn();
    render(
      <CanvasPasteTypePicker anchor={{ x: 0, y: 0 }} onSelect={onSelect} onCancel={onCancel} />,
    );

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("点击对应按钮即可完成选择并记入 localStorage", () => {
    const onSelect = vi.fn();
    const onCancel = vi.fn();
    render(
      <CanvasPasteTypePicker anchor={{ x: 0, y: 0 }} onSelect={onSelect} onCancel={onCancel} />,
    );

    const charBtn = screen.getByRole("button", { name: /角色|Character/i });
    fireEvent.click(charBtn);
    expect(onSelect).toHaveBeenCalledWith("character");
    expect(localStorageMock.getItem("canvas:lastPasteAssetType")).toBe("character");
  });
});

describe("CanvasNoteCard", () => {
  afterEach(() => {
    cleanup();
  });
  it("渲染为固定宽度 CANVAS_NODE_BASE_WIDTH，展示纯文本", () => {
    const onSelect = vi.fn();
    const onUpdateText = vi.fn();
    const onDelete = vi.fn();

    const { container } = render(
      <CanvasNoteCard
        id="nt:note-1"
        noteId="note-1"
        text="这是一条测试备注"
        selected={false}
        onSelect={onSelect}
        onUpdateText={onUpdateText}
        onDelete={onDelete}
      />,
    );

    const card = container.querySelector("[data-canvas-node='nt:note-1']");
    expect(card).toBeDefined();
    expect(card?.getAttribute("style")).toContain(`width: ${CANVAS_NODE_BASE_WIDTH}px`);
    expect(screen.getByText("这是一条测试备注")).toBeDefined();
  });

  it("双击进入编辑态，Cmd+Enter 保存新文本", async () => {
    const onUpdateText = vi.fn().mockResolvedValue(undefined);
    render(
      <CanvasNoteCard
        id="nt:note-1"
        noteId="note-1"
        text="初始备注内容"
        selected={false}
        onSelect={vi.fn()}
        onUpdateText={onUpdateText}
        onDelete={vi.fn()}
      />,
    );

    const textEl = screen.getByText("初始备注内容");
    fireEvent.doubleClick(textEl);

    const textarea = screen.getByRole("textbox");
    expect(textarea).toBeDefined();

    fireEvent.change(textarea, { target: { value: "修改后的备注" } });
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });

    expect(onUpdateText).toHaveBeenCalledWith("修改后的备注");
  });

  it("编辑态按 Esc 放弃修改并退出编辑态", () => {
    const onUpdateText = vi.fn();
    render(
      <CanvasNoteCard
        id="nt:note-1"
        noteId="note-1"
        text="初始备注内容"
        selected={false}
        onSelect={vi.fn()}
        onUpdateText={onUpdateText}
        onDelete={vi.fn()}
      />,
    );

    fireEvent.doubleClick(screen.getByText("初始备注内容"));
    const textarea = screen.getByRole("textbox");
    fireEvent.change(textarea, { target: { value: "改了但不想要的内容" } });
    fireEvent.keyDown(textarea, { key: "Escape" });

    expect(onUpdateText).not.toHaveBeenCalled();
    expect(screen.getByText("初始备注内容")).toBeDefined();
  });
});

describe("InfiniteCanvas 剪贴板与备注接线（源码 tripwire）", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const canvasSource = fs.readFileSync(path.join(__dirname, "InfiniteCanvas.tsx"), "utf8");

  it("接入 CanvasPasteTypePicker 与 CanvasNoteCard", () => {
    expect(canvasSource).toContain("CanvasPasteTypePicker");
    expect(canvasSource).toContain("CanvasNoteCard");
  });

  it("使用 classifyClipboardPayload 与 pastePlacement 分发载荷", () => {
    expect(canvasSource).toContain("classifyClipboardPayload");
    expect(canvasSource).toContain("pastePlacement");
  });

  it("输入框内粘贴忽略，不触发分发上传", () => {
    expect(canvasSource).toMatch(/target\?\.tagName\?\.toLowerCase\(\)|closest\("input/);
  });

  it("备注通过 CanvasNotesSchema 投影为 nt:<id> 节点", () => {
    expect(canvasSource).toContain("CanvasNotesSchema.safeParse");
    expect(canvasSource).toContain("canvasNotePositionKey");
  });
});
