import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { MentionTextarea, type MentionTextareaCatalogItem } from "./MentionTextarea";

// MentionTextarea 的解析核心（computeMentionParseResult / extractBareMentions）
// 已在 PromptStructuredEditing.test.tsx 覆盖；本文件锁定 D-013 的渲染侧：高亮
// 三类 span 与解析反馈行。useQuery 仅用于联想下拉，测试中 mock 成空资产。

vi.mock("@tanstack/react-query", () => ({
  // mention-assets 联想查询返回与 CATALOG 一致的资产：合并自 origin/main 的
  // resolveMentionFeedback 依赖 assets 判定 recognized/unrecognized，空数组会把
  // catalog 命中项误标为 unrecognized（渲染 amber chips），破坏"全部解析成功"断言。
  useQuery: (options: { queryKey?: unknown[] }) =>
    options.queryKey?.[0] === "mention-assets"
      ? {
          data: {
            assets: [
              { id: "ast_1", type: "character", name: "少女" },
              { id: "ast_2", type: "location", name: "街道" },
            ],
          },
          isLoading: false,
        }
      : { data: undefined, isLoading: false },
}));

const CATALOG: MentionTextareaCatalogItem[] = [
  { id: "ast_1", type: "character", name: "少女" },
  { id: "ast_2", type: "location", name: "街道" },
];

describe("D-013 MentionTextarea 高亮渲染", () => {
  it("结构化引用命中 catalog（按名称）→ accent 高亮；未命中 → 红色 unresolved 高亮", () => {
    const html = renderToStaticMarkup(
      <MentionTextarea
        projectId="prj_1"
        value="引用 @[asset:少女] 和 @[asset:nope]"
        onChange={() => {}}
        catalog={CATALOG}
      />,
    );
    // 命中 → accent 背景
    expect(html).toContain("bg-accent/25");
    // 未命中 → 红色背景
    expect(html).toContain("bg-status-danger-soft");
  });

  it("裸 @词 → amber 疑似遗漏高亮，且不误标结构化区间", () => {
    const html = renderToStaticMarkup(
      <MentionTextarea
        projectId="prj_1"
        value="看这个@少女 还有 @[asset:街道]"
        onChange={() => {}}
        catalog={CATALOG}
      />,
    );
    expect(html).toContain("bg-status-warning-soft");
    // 结构化区间命中只出现一次 accent（街道），不因内部的@被二次误标
    expect(html.match(/bg-accent\/25/g)?.length).toBe(1);
  });

  it("解析反馈行：未识别计数 chip + 可点击的疑似遗漏按钮", () => {
    const html = renderToStaticMarkup(
      <MentionTextarea
        projectId="prj_1"
        value="引用 @[asset:unk] 和 @少女"
        onChange={() => {}}
        catalog={CATALOG}
      />,
    );
    // 计数 chip（问题数 = unresolved 1 + missed 1）
    expect(html).toContain("unrecognized");
    // 疑似遗漏是按钮（可一键转引用）
    expect(html).toContain('type="button"');
    expect(html).toContain("bg-status-warning-soft");
  });

  it("全部解析成功 → 无反馈行（无 chip、无按钮）", () => {
    const html = renderToStaticMarkup(
      <MentionTextarea
        projectId="prj_1"
        value="引用 @[asset:少女] 和 @[asset:街道]"
        onChange={() => {}}
        catalog={CATALOG}
      />,
    );
    expect(html).not.toContain("unrecognized");
    expect(html).not.toContain("bg-status-warning-soft");
  });
});

describe("D-013 catalog 缺省时解析反馈不渲染", () => {
  it("未提供 catalog → 不渲染解析反馈行（高亮仍保留）", () => {
    const html = renderToStaticMarkup(
      <MentionTextarea
        projectId="prj_1"
        value="引用 @[asset:少女] 和 @[asset:nope]"
        onChange={() => {}}
      />,
    );
    expect(html).not.toContain("unrecognized");
    // 无 catalog 时所有结构化引用视为未解析 → 红色高亮仍显示
    expect(html).toContain("bg-status-danger-soft");
  });
});
