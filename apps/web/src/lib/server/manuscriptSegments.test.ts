/**
 * 书稿分章 owner 的用例（书稿导入设计 D-604）：策略优先级、前置内容、空章节与零章节。
 * 纯函数测试：文档夹具直接手写 `ExtractedDocument`，不经抽取内核。
 */
import { describe, expect, it } from "vitest";
import { type DocumentBlock, DocumentTextError, type ExtractedDocument } from "./documentText";
import { segmentManuscript } from "./manuscriptSegments";

function docOf(
  blocks: DocumentBlock[],
  extra: Partial<Omit<ExtractedDocument, "blocks" | "text">> = {},
): ExtractedDocument {
  return {
    format: "text",
    text: blocks.map((block) => block.text).join("\n\n"),
    blocks,
    structure: null,
    metadata: {},
    encoding: null,
    warnings: [],
    ...extra,
  };
}

const p = (text: string): DocumentBlock => ({ kind: "paragraph", text });
const h = (text: string, level = 1): DocumentBlock => ({ kind: "heading", level, text });

/** 同时满足 structure、Markdown 标题、章标题正则三种策略的文档。 */
function layeredBlocks(): DocumentBlock[] {
  return [h("第一章 起点"), p("起点的正文。"), h("第二章 转折"), p("转折的正文。")];
}

describe("segmentManuscript 策略优先级", () => {
  it("prefers structure over markdown over heading regex over length fallback", () => {
    const blocks = layeredBlocks();
    const structure = [
      { title: "目录一", blockIndex: 0, source: "toc" as const },
      { title: "目录二", blockIndex: 2, source: "toc" as const },
    ];

    const byStructure = segmentManuscript(docOf(blocks, { structure }));
    expect(byStructure.segments.map((s) => [s.title, s.origin])).toEqual([
      ["目录一", "toc"],
      ["目录二", "toc"],
    ]);
    // 标题块不进正文。
    expect(byStructure.segments[0]?.content).toBe("起点的正文。");

    const byMarkdown = segmentManuscript(docOf(blocks));
    expect(byMarkdown.segments.map((s) => [s.title, s.origin])).toEqual([
      ["第一章 起点", "markdown"],
      ["第二章 转折", "markdown"],
    ]);

    // 去掉 heading 块，只剩正文里的章标题行：走正则。
    const flat = docOf([p("第一章 起点\n起点的正文。"), p("第二章 转折\n转折的正文。")]);
    const byRegex = segmentManuscript(flat);
    expect(byRegex.segments.map((s) => [s.title, s.content, s.origin])).toEqual([
      ["第一章 起点", "起点的正文。", "heading"],
      ["第二章 转折", "转折的正文。", "heading"],
    ]);

    // 没有任何标题：按长度兜底，段落不跨章。
    const paragraphs = Array.from({ length: 7 }, (_, i) => p(`${i}`.repeat(1000)));
    const byLength = segmentManuscript(docOf(paragraphs));
    expect(
      byLength.segments.map((s) => [s.title, s.origin, s.content.split("\n\n").length]),
    ).toEqual([
      ["Chapter 1", "fallback", 3],
      ["Chapter 2", "fallback", 3],
      ["Chapter 3", "fallback", 1],
    ]);
    for (const segment of byLength.segments) {
      for (const paragraph of segment.content.split("\n\n")) expect(paragraph).toHaveLength(1000);
    }
  });

  it("structure that yields fewer than two non-empty chapters falls through to the next strategy", () => {
    const blocks = layeredBlocks();
    const onlyOne = [{ title: "唯一目录", blockIndex: 0, source: "outline" as const }];
    const result = segmentManuscript(docOf(blocks, { structure: onlyOne }));
    expect(result.segments[0]?.origin).toBe("markdown");
  });

  it("markdown uses the smallest heading level that occurs at least twice", () => {
    const blocks = [
      h("书名", 1),
      h("卷一", 2),
      p("正文甲"),
      h("小节", 3),
      p("正文乙"),
      h("卷二", 2),
      p("正文丙"),
    ];
    const result = segmentManuscript(docOf(blocks));
    // 一级标题只出现一次，不作章边界；二级是最小的出现 ≥ 2 次的级别，三级留在正文里。
    expect(result.segments.map((s) => [s.role, s.title, s.origin])).toEqual([
      ["front_matter", "Front matter", "markdown"],
      ["chapter", "卷一", "markdown"],
      ["chapter", "卷二", "markdown"],
    ]);
    expect(result.segments[1]?.content).toBe("正文甲\n\n小节\n\n正文乙");
  });
});

describe("segmentManuscript 前置内容", () => {
  it("keeps content before the first boundary as a front_matter segment instead of dropping it", () => {
    const withTitle = docOf([p("书名与作者"), ...layeredBlocks()], {
      metadata: { title: "我的书" },
    });
    const result = segmentManuscript(withTitle);
    expect(result.segments.map((s) => [s.role, s.title])).toEqual([
      ["front_matter", "我的书"],
      ["chapter", "第一章 起点"],
      ["chapter", "第二章 转折"],
    ]);
    expect(result.segments[0]?.content).toBe("书名与作者");

    const regexDoc = docOf([p("前言文字"), p("第一章 甲\n正文甲"), p("第二章 乙\n正文乙")]);
    const regex = segmentManuscript(regexDoc);
    expect(regex.segments[0]).toMatchObject({
      role: "front_matter",
      content: "前言文字",
      origin: "heading",
    });
    expect(regex.segments.filter((s) => s.role === "chapter")).toHaveLength(2);
  });

  it("does not invent front matter when the document starts at a boundary or uses the length fallback", () => {
    const starts = segmentManuscript(docOf(layeredBlocks()));
    expect(starts.segments.every((s) => s.role === "chapter")).toBe(true);
    const fallback = segmentManuscript(docOf([p("甲"), p("乙")]));
    expect(fallback.segments.map((s) => s.role)).toEqual(["chapter"]);
  });
});

describe("segmentManuscript 空章节与零章节", () => {
  it("drops empty sections with a warning and fails document_empty when nothing remains", () => {
    const blocks = [h("第一章 空"), h("第二章 有内容"), p("正文甲"), h("第三章 也有"), p("正文乙")];
    const result = segmentManuscript(docOf(blocks));
    expect(result.segments.map((s) => s.title)).toEqual(["第二章 有内容", "第三章 也有"]);
    expect(result.warnings).toContainEqual({
      code: "empty_sections_dropped",
      detail: { count: 1 },
    });

    const empty = docOf([h("第一章 空"), h("第二章 也空")]);
    expect(() => segmentManuscript(empty)).toThrow(DocumentTextError);
    try {
      segmentManuscript(empty);
    } catch (error) {
      expect((error as DocumentTextError).code).toBe("document_empty");
    }
    expect(() => segmentManuscript(docOf([]))).toThrow(DocumentTextError);
  });

  it("passes the extraction warnings through ahead of its own", () => {
    const result = segmentManuscript(
      docOf([h("第一章 空"), h("第二章 甲"), p("正文"), h("第三章 乙"), p("正文")], {
        warnings: [{ code: "unknown_entity", detail: { count: 2 } }],
      }),
    );
    expect(result.warnings.map((w) => w.code)).toEqual([
      "unknown_entity",
      "empty_sections_dropped",
    ]);
  });
});

describe("segmentManuscript 字段口径", () => {
  it("assigns stable keys, counts CJK characters one by one and truncates long titles", () => {
    const longTitle = `第一章 ${"长".repeat(300)}`;
    const result = segmentManuscript(
      docOf([h(longTitle), p("汉字四个"), h("第二章 乙"), p("hello 世界")]),
    );
    expect(result.segments.map((s) => s.key)).toEqual(["s0", "s1"]);
    expect(result.segments[0]?.title).toHaveLength(200);
    expect(result.segments[0]?.charCount).toBe(4);
    expect(result.segments[1]?.charCount).toBe("hello 世界".length);
    for (const segment of result.segments) expect(segment.charCount).toBe(segment.content.length);
  });

  it("is deterministic for the same input", () => {
    const doc = docOf([p("前言"), ...layeredBlocks()]);
    expect(segmentManuscript(doc)).toEqual(segmentManuscript(structuredClone(doc)));
  });
});
