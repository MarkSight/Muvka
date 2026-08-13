import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PromptDiffReview, mergePromptDiff, segmentPromptDiff } from "./PromptDiffReview";

describe("D-008 segmentPromptDiff 分段规则", () => {
  it("分段数相等时按下标一一对应", () => {
    const before = "第一段\n\n第二段\n\n第三段";
    const after = "候选1\n\n候选2\n\n候选3";
    const segments = segmentPromptDiff(before, after);
    expect(segments).toHaveLength(3);
    expect(segments.map((s) => s.index)).toEqual([0, 1, 2]);
    expect(segments[1]?.beforeText).toBe("第二段");
    expect(segments[1]?.afterText).toBe("候选2");
    expect(segments.every((s) => s.accepted)).toBe(true);
  });

  it("分段数不一致时退化为单一整体分组（index=-1）", () => {
    const segments = segmentPromptDiff("一段\n\n两段", "模型改变了结构，变成一整段");
    expect(segments).toHaveLength(1);
    expect(segments[0]?.index).toBe(-1);
    expect(segments[0]?.beforeText).toBe("一段\n\n两段");
    expect(segments[0]?.afterText).toBe("模型改变了结构，变成一整段");
  });

  it("无空行的文本视为单段", () => {
    expect(segmentPromptDiff("只有一段", "也只有一段")).toHaveLength(1);
  });
});

describe("D-008 mergePromptDiff 输出", () => {
  it("accepted 段取候选、未 accepted 段保留原文，段间用空行还原", () => {
    const merged = mergePromptDiff([
      { index: 0, beforeText: "原文A", afterText: "候选A", accepted: true },
      { index: 1, beforeText: "原文B", afterText: "候选B", accepted: false },
    ]);
    expect(merged).toBe("候选A\n\n原文B");
  });

  it("全部保留等价于从未生成过（before 原样返回）", () => {
    const segments = segmentPromptDiff("a\n\nb", "x\n\ny").map((s) => ({ ...s, accepted: false }));
    expect(mergePromptDiff(segments)).toBe("a\n\nb");
  });

  it("全部采纳等价于直接使用候选", () => {
    const segments = segmentPromptDiff("a\n\nb", "x\n\ny").map((s) => ({ ...s, accepted: true }));
    expect(mergePromptDiff(segments)).toBe("x\n\ny");
  });
});

describe("D-008 PromptDiffReview 渲染", () => {
  it("generating 态显示生成中提示与实时预览", () => {
    const html = renderToStaticMarkup(
      <PromptDiffReview
        before=""
        after="部分候选文本"
        status="generating"
        onAccept={() => {}}
        onDiscard={() => {}}
      />,
    );
    expect(html).toContain("animate-spin");
    expect(html).toContain("部分候选文本");
  });

  it("ready 态渲染逐段控件与全部采纳/全部保留", () => {
    const html = renderToStaticMarkup(
      <PromptDiffReview
        before="原段1\n\n原段2"
        after="候选1\n\n候选2"
        status="ready"
        onAccept={() => {}}
        onDiscard={() => {}}
      />,
    );
    expect(html).toContain("Accept all");
    expect(html).toContain("Keep all");
    expect(html).toContain("候选1");
    expect(html).toContain("候选2");
  });

  it("ready 态退化分组（段数不等）显示 Added 标签", () => {
    const html = renderToStaticMarkup(
      <PromptDiffReview
        before={"一段\n\n两段"}
        after="新结构变成一整段"
        status="ready"
        onAccept={() => {}}
        onDiscard={() => {}}
      />,
    );
    expect(html).toContain("Added");
  });
});
