import {
  PROMPT_HISTORY_WINDOW,
  deletePreset,
  listHistory,
  listPresets,
  pushHistory,
  savePreset,
} from "@/lib/client/genBarHistory";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it } from "vitest";
import { PromptPresetPanel } from "./PromptPresetPanel";

describe("D-014/D-015 genBarHistory 预设与历史存储", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    (globalThis as Record<string, unknown>).window = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
      },
    } as unknown as Window & typeof globalThis;
  });

  it("默认无预设、无历史", () => {
    expect(listPresets("prj_1")).toEqual([]);
    expect(listHistory("prj_1", "asset")).toEqual([]);
  });

  it("savePreset 同名覆盖不重复；name 去除首尾空白", () => {
    savePreset("prj_1", "  常规  ", "文本A");
    savePreset("prj_1", "常规", "文本B");
    expect(listPresets("prj_1")).toEqual([{ name: "常规", text: "文本B" }]);
  });

  it("deletePreset 按名删除", () => {
    savePreset("prj_1", "a", "1");
    savePreset("prj_1", "b", "2");
    deletePreset("prj_1", "a");
    expect(listPresets("prj_1")).toEqual([{ name: "b", text: "2" }]);
  });

  it("预设按项目隔离，不互相污染", () => {
    savePreset("prj_1", "a", "1");
    expect(listPresets("prj_2")).toEqual([]);
  });

  it("pushHistory 新条目置顶；相邻重复只记一次", () => {
    pushHistory("prj_1", "asset", "文本X");
    pushHistory("prj_1", "asset", "文本X"); // adjacent dedup
    pushHistory("prj_1", "asset", "文本Y");
    expect(listHistory("prj_1", "asset")).toEqual(["文本Y", "文本X"]);
  });

  it("历史按 projectId+targetKind 隔离", () => {
    pushHistory("prj_1", "asset", "A");
    pushHistory("prj_1", "video_track", "B");
    expect(listHistory("prj_1", "asset")).toEqual(["A"]);
    expect(listHistory("prj_1", "video_track")).toEqual(["B"]);
  });

  it("历史是滚动窗口，最多保留 PROMPT_HISTORY_WINDOW 条", () => {
    for (let i = 1; i <= PROMPT_HISTORY_WINDOW + 5; i++) {
      pushHistory("prj_1", "asset", `文本${i}`);
    }
    const history = listHistory("prj_1", "asset");
    expect(history).toHaveLength(PROMPT_HISTORY_WINDOW);
    expect(history[0]).toBe(`文本${PROMPT_HISTORY_WINDOW + 5}`);
  });

  it("空/纯空白文本不入历史", () => {
    pushHistory("prj_1", "asset", "  ");
    pushHistory("prj_1", "asset", "");
    expect(listHistory("prj_1", "asset")).toEqual([]);
  });
});

describe("D-014/D-015 PromptPresetPanel 渲染", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    (globalThis as Record<string, unknown>).window = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
      },
    } as unknown as Window & typeof globalThis;
  });

  it("渲染预设/历史区块与保存入口，空态显示占位文案", () => {
    const html = renderToStaticMarkup(
      <PromptPresetPanel
        projectId="prj_1"
        targetKind="asset"
        currentText=""
        onUseText={() => {}}
      />,
    );
    expect(html).toContain("My presets");
    expect(html).toContain("Prompt history");
    expect(html).toContain("Save as preset");
    expect(html).toContain("No history yet");
  });

  it("当前文本为空时保存按钮禁用", () => {
    const html = renderToStaticMarkup(
      <PromptPresetPanel
        projectId="prj_1"
        targetKind="asset"
        currentText=""
        onUseText={() => {}}
      />,
    );
    expect(html).toContain('disabled=""');
  });
});
