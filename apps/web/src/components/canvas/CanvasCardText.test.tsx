import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  CanvasCard,
  buildCanvasMentionCatalog,
  canvasCardDisplayText,
  findUnresolvedMentionIds,
} from "./CanvasCard";

/*
 * F-139：Canvas 卡片文本不得露出 `@[asset:ast_…]` 与 close_up / static 等内部枚举。
 * 夹具取自真实库 storyboards.visual_prompt 的形态（项目 prj_e3de…，EP1 分镜 1-1 / 1-2 / 1-3）。
 */
const LIN_WAN = "ast_65f9517044144af1b351";
const REAL_PROMPT_1 = `参考图：@[asset:${LIN_WAN}]\n画面事实：镜头静定，@[asset:${LIN_WAN}]低头凝视手机；出租车后座；close_up；static；(开篇)@[asset:${LIN_WAN}]靠窗低头凝视手机；失魂落魄；关联对象：@[asset:${LIN_WAN}]\n@[asset:${LIN_WAN}] 为@[asset:${LIN_WAN}]角色,\n\n【画面】特写构图，@[asset:${LIN_WAN}] 坐于出租车后座。`;
const REAL_PROMPT_2 = `参考图：@[asset:${LIN_WAN}]\n画面事实：手机急震；出租车后座；medium_close；static；(承接上镜)抬眼`;
const REAL_PROMPT_3 = `参考图：@[asset:${LIN_WAN}]\n画面事实：车身启动；出租车后座；medium；tracking；(承接上镜)转头看窗外`;

const catalog = buildCanvasMentionCatalog([{ id: LIN_WAN, type: "character", name: "林晚" }], []);

const RAW_LEAKS = [
  /@\[asset:/,
  /ast_[a-z0-9]{6,}/,
  /close_up/,
  /medium_close/,
  /\bstatic\b/,
  /\btracking\b/,
];

describe("canvasCardDisplayText", () => {
  for (const locale of ["en", "zh", "ja"] as const) {
    it(`${locale}：真实形态提示词无资产标记与原始枚举，资产显示名称`, () => {
      const t = DICTIONARIES[locale];
      for (const raw of [REAL_PROMPT_1, REAL_PROMPT_2, REAL_PROMPT_3]) {
        const text = canvasCardDisplayText(raw, catalog, t);
        for (const leak of RAW_LEAKS) expect(text).not.toMatch(leak);
        expect(text).toContain("@林晚");
        expect(text).not.toContain("\n");
      }
      const first = canvasCardDisplayText(REAL_PROMPT_1, catalog, t);
      expect(first).toContain(t.shotSize_close_up);
      expect(first).toContain(t.cameraMovement_static);
      expect(canvasCardDisplayText(REAL_PROMPT_2, catalog, t)).toContain(t.shotSize_medium_close);
      expect(canvasCardDisplayText(REAL_PROMPT_3, catalog, t)).toContain(t.cameraMovement_tracking);
    });
  }

  it("目录里没有的资产显示「未命名资产」且不露 id", () => {
    const t = DICTIONARIES.zh;
    const text = canvasCardDisplayText(REAL_PROMPT_1, [], t);
    expect(text).toContain(`@${t.visualContinuityUnnamedAsset}`);
    expect(text).not.toContain("ast_");
  });

  it("JSON 提示词转成可读行，不露键名", () => {
    const raw = JSON.stringify({ shot: { scene_and_framing: "close_up of @[asset:x]" } });
    const text = canvasCardDisplayText(raw, [], DICTIONARIES.en);
    expect(text).not.toContain("scene_and_framing");
    expect(text).not.toContain("{");
  });
});

describe("提及缺口检测", () => {
  it("只返回目录里查不到的资产 id", () => {
    expect(findUnresolvedMentionIds([REAL_PROMPT_1], catalog)).toEqual([]);
    expect(findUnresolvedMentionIds([REAL_PROMPT_1], [])).toEqual([LIN_WAN]);
  });
});

describe("CanvasCard 标题", () => {
  it("用展示文本渲染时卡片 DOM 不含原始标记与枚举", () => {
    const t = DICTIONARIES.en;
    const title = `Storyboard 1-2 · ${canvasCardDisplayText(REAL_PROMPT_2, catalog, t)}`;
    const html = renderToStaticMarkup(
      createElement(CanvasCard, {
        projectId: "prj_x",
        item: {
          id: "sb:1",
          kind: "storyboard",
          title,
          state: "idle",
          previewRatio: "9:16",
          media: { kind: "image", src: null },
        },
        width: 240,
        selected: false,
        highlight: "none",
        primary: false,
        onSelect: () => {},
        onOpenLightbox: () => {},
        onPrimaryAction: () => {},
        onPreview: () => {},
        onGeneratePrompt: () => {},
        onConnect: () => {},
        onDelete: () => {},
        onNaturalSize: () => {},
      } as never),
    );
    for (const leak of RAW_LEAKS) expect(html).not.toMatch(leak);
    expect(html).toContain("林晚");
  });
});

describe("InfiniteCanvas 接线", () => {
  it("分镜节点的标题与提示用展示文本，编辑器 prompt 与存储保持原文", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url)),
      "utf8",
    );
    expect(source).toContain("canvasCardDisplayText(");
    expect(source).toMatch(/subtitle: displayPrompt/);
    expect(source).toMatch(/prompt: s\.visualPrompt,/);
    // 送模型的上下文用未加工的 name，不用展示用的 title。
    expect(source).toContain('${n.kind} "${n.name}" (id ${n.refId})');
  });
});
