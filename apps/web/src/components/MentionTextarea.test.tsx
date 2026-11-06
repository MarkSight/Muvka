import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import React, { useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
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
              { id: "ast_3", type: "character", name: "同名" },
              { id: "ast_4", type: "character", name: "同名" },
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

afterEach(() => cleanup());

/** 受控外壳：把存储文本记下来，才能断言组件对外输出的是 id。 */
function Harness({ initial = "", onStored }: { initial?: string; onStored: (v: string) => void }) {
  const [stored, setStored] = useState(initial);
  return (
    <MentionTextarea
      projectId="prj_1"
      value={stored}
      onChange={(next) => {
        setStored(next);
        onStored(next);
      }}
      catalog={CATALOG}
    />
  );
}

function typeAt(text: string) {
  const box = document.querySelector("textarea") as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: text, selectionStart: text.length } });
  return box;
}

describe("D-609 编辑显示名称、存储写 id", () => {
  it("插入资产后输入框显示名称，对外 onChange 输出 id token", () => {
    const stored: string[] = [];
    render(<Harness onStored={(v) => stored.push(v)} />);
    const box = typeAt("看 @少");
    fireEvent.click(screen.getByText("少女", { selector: "span.truncate" }));
    expect(stored.at(-1)).toBe("看 @[asset:ast_1] ");
    expect(box.value).toBe("看 @[asset:少女] ");
  });

  it("两个同名资产：保持用户点选的那个 id", () => {
    const stored: string[] = [];
    render(<Harness onStored={(v) => stored.push(v)} />);
    typeAt("@同");
    const items = screen.getAllByText("同名", { selector: "span.truncate" });
    expect(items).toHaveLength(2);
    fireEvent.click(items[1] as HTMLElement);
    expect(stored.at(-1)).toBe("@[asset:ast_4] ");
  });

  it("已存的 id 在编辑框里显示为名称，继续输入后 id 不变", () => {
    const stored: string[] = [];
    render(<Harness initial="图 @[asset:ast_2]" onStored={(v) => stored.push(v)} />);
    const box = document.querySelector("textarea") as HTMLTextAreaElement;
    expect(box.value).toBe("图 @[asset:街道]");
    fireEvent.change(box, { target: { value: "图 @[asset:街道]。", selectionStart: 12 } });
    expect(stored.at(-1)).toBe("图 @[asset:ast_2]。");
  });

  it("目录里查不到的 id 原样保留并标为未解析", () => {
    const html = renderToStaticMarkup(
      <MentionTextarea
        projectId="prj_1"
        value="@[asset:ast_gone]"
        onChange={() => {}}
        catalog={CATALOG}
      />,
    );
    expect(html).toContain("@[asset:ast_gone]");
    expect(html).toContain("bg-status-danger-soft");
  });

  it("衍生资产目录项按 assetKind 参与解析，不被固定成基础资产", () => {
    const html = renderToStaticMarkup(
      <MentionTextarea
        projectId="prj_1"
        value="@[asset:das_1]"
        onChange={() => {}}
        catalog={[{ id: "das_1", type: "variant", name: "雨夜版", assetKind: "derived_asset" }]}
      />,
    );
    expect(html).toContain("@[asset:雨夜版]");
    expect(html).toContain("bg-accent/25");
  });
});
