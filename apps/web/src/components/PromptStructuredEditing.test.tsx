import { REFERENCE_STRENGTH_DEFAULT, referenceStrengthPhrase } from "@markartland/shared";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  type MentionTextareaCatalogItem,
  computeMentionParseResult,
  extractBareMentions,
} from "./MentionTextarea";
import { PromptSlotEditor } from "./PromptSlotEditor";

const CATALOG: MentionTextareaCatalogItem[] = [
  { id: "ast_1", type: "asset", name: "少女" },
  { id: "ast_2", type: "asset", name: "街道" },
];

describe("D-010~D-012 PromptSlotEditor 槽位编辑视图", () => {
  it("可解析文本渲染六个槽位输入与应用按钮", () => {
    const html = renderToStaticMarkup(
      <PromptSlotEditor text="少女，回头，特写" onApply={() => {}} />,
    );
    expect(html).toContain("Subject");
    expect(html).toContain("Action");
    expect(html).toContain("Scene");
    expect(html).toContain("Camera");
    expect(html).toContain("Style");
    expect(html).toContain("Audio");
    expect(html).toContain("Apply slot content");
  });

  it("不可解析文本（段数超槽位数）提示留在自由文本视图，不产生半成品槽位", () => {
    const html = renderToStaticMarkup(
      <PromptSlotEditor text="a，b，c，d，e，f，g，h" onApply={() => {}} />,
    );
    expect(html).toContain("not structured enough");
    expect(html).not.toContain("Apply slot content");
  });
});

describe("D-013 MentionTextarea 解析反馈（resolved/unresolved/looksLikeMissedMention）", () => {
  it("结构化引用命中 catalog → resolved 计数，unresolved 与疑似遗漏为空", () => {
    const result = computeMentionParseResult("引用 @[asset:ast_1] 和 @[asset:ast_2]", CATALOG);
    expect(result).toEqual({ resolved: 2, unresolved: [], looksLikeMissedMention: [] });
  });

  it("结构化引用未命中 catalog → 进 unresolved，不当作疑似遗漏", () => {
    const result = computeMentionParseResult("引用 @[asset:nope]", CATALOG);
    expect(result).toEqual({ resolved: 0, unresolved: ["nope"], looksLikeMissedMention: [] });
  });

  it("裸 @词 未写成结构化区间 → 进 looksLikeMissedMention（可一键转成引用）", () => {
    const result = computeMentionParseResult("看这个@少女", CATALOG);
    expect(result?.looksLikeMissedMention).toEqual(["少女"]);
  });

  it("无任何引用时返回 null（组件不渲染反馈）", () => {
    expect(computeMentionParseResult("普通文本没有引用", CATALOG)).toBeNull();
  });

  it("extractBareMentions 排除结构化区间并去重", () => {
    expect(extractBareMentions("@[asset:ast_1] 和 @少女 @少女")).toEqual(["少女"]);
    expect(extractBareMentions("没有 at 符号")).toEqual([]);
  });
});

describe("D-025 referenceStrengthPhrase 三档语义", () => {
  it("默认档位 medium，三档各有非空短语", () => {
    expect(REFERENCE_STRENGTH_DEFAULT).toBe("medium");
    for (const strength of ["low", "medium", "high"] as const) {
      expect(referenceStrengthPhrase(strength).trim().length).toBeGreaterThan(0);
    }
  });
});
