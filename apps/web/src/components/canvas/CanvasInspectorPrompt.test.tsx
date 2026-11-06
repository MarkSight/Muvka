import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { describe, expect, it } from "vitest";
import {
  buildCanvasMentionCatalog,
  canvasMediaFrameClass,
  canvasStructuredPromptView,
} from "./CanvasCard";

/*
 * G-1-2：Canvas 检查器提示词编辑框与「Structured prompt」不得露出 `@[asset:ast_…]` 与 JSON 键名；
 * 失败占位块不得落在固定近黑底上。夹具取自 EP19 分镜 `Storyboard 1-2` 的真实形态。
 */
const LIN_WAN = "ast_f25c29edaa1e44a8be40";
const CHEN = "ast_65f9517044144af1b351";
const catalog = buildCanvasMentionCatalog(
  [
    { id: LIN_WAN, type: "character", name: "林晚" },
    { id: CHEN, type: "character", name: "陈默" },
  ],
  [],
);
const RAW = `参考图：@[asset:${LIN_WAN}] @[asset:${CHEN}]\n画面事实：@[asset:${LIN_WAN}]低头`;
const STRUCTURED = JSON.stringify({
  shot: {
    scene_and_framing: `medium_close，@[asset:${LIN_WAN}] 坐在窗边`,
    subject_and_action: `@[asset:${CHEN}] 转头`,
    lighting: "冷色侧光",
  },
});

describe("检查器 Structured prompt", () => {
  for (const locale of ["en", "zh", "ja"] as const) {
    it(`${locale}：JSON 提示词显示本地化小节标题，不露键名与 id`, () => {
      const t = DICTIONARIES[locale];
      const view = canvasStructuredPromptView(STRUCTURED, catalog, t);
      expect(view).not.toBeNull();
      expect(view).not.toContain("scene_and_framing");
      expect(view).not.toContain("subject_and_action");
      expect(view).not.toMatch(/@\[asset:|ast_[a-z0-9]{6,}|medium_close/);
      expect(view).toContain(t.productionPromptSection_scene_and_framing);
      expect(view).toContain("林晚");
    });
  }

  it("普通文本提示词没有结构化视图（继续用槽位编辑器）", () => {
    expect(canvasStructuredPromptView(RAW, catalog, DICTIONARIES.en)).toBeNull();
  });
});

describe("检查器接线", () => {
  const source = readFileSync(
    fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url)),
    "utf8",
  );
  it("提示词编辑框直接传存储文本，结构化视图经目录渲染", () => {
    expect(source).toContain("canvasStructuredPromptView(");
    expect(source).toContain("onChange={setPrompt}");
  });
});

describe("失败占位块", () => {
  it("失败态画框用语义面板底覆盖近黑 letterbox，其余态不变", () => {
    expect(canvasMediaFrameClass("failed")).toContain("!bg-panel");
    expect(canvasMediaFrameClass("failed")).not.toMatch(/bg-(black|zinc|neutral|gray)|letterbox/);
    expect(canvasMediaFrameClass("succeeded")).toBe("w-full");
    expect(canvasMediaFrameClass(undefined)).toBe("w-full");
  });

  it("卡片、瀑布卡与检查器的画框都经这个类名", () => {
    for (const file of ["./InfiniteCanvas.tsx", "./CanvasCard.tsx"]) {
      const source = readFileSync(fileURLToPath(new URL(file, import.meta.url)), "utf8");
      expect(source).toContain("canvasMediaFrameClass(");
    }
    const source = readFileSync(
      fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url)),
      "utf8",
    );
    expect(source.split("canvasMediaFrameClass(node.state)").length - 1).toBe(2);
  });
});
