/**
 * 书稿导入草稿纯函数契约（D-606）：合并、按段拆分、改名、勾选与导出都保持顺序与正文不丢。
 */
import type { ManuscriptImportPreview } from "@muvka/shared";
import { describe, expect, it } from "vitest";
import {
  createDraft,
  defaultNovelTitle,
  draftImportable,
  mergeWithNext,
  rename,
  splitAt,
  toImportChapters,
  toggleInclude,
} from "./manuscriptImportDraft";

function previewOf(
  segments: Array<{
    key: string;
    role: "chapter" | "front_matter";
    title: string;
    content: string;
  }>,
): ManuscriptImportPreview {
  return {
    format: "text",
    fileName: "book.txt",
    sourceSha256: "0".repeat(64),
    metadata: {},
    encoding: null,
    segments: segments.map((segment) => ({
      ...segment,
      charCount: segment.content.length,
      origin: "heading" as const,
    })),
    totals: { chapters: segments.length, chars: 0 },
    warnings: [],
  };
}

const preview = previewOf([
  { key: "s0", role: "front_matter", title: "Preface", content: "front" },
  { key: "s1", role: "chapter", title: "Chapter 1", content: "a1\n\na2\n\na3" },
  { key: "s2", role: "chapter", title: "Chapter 2", content: "b1" },
]);

describe("manuscriptImportDraft", () => {
  it("excludes front matter by default and exports only included chapters in order", () => {
    const draft = createDraft(preview);
    expect(draft.chapters.map((chapter) => chapter.included)).toEqual([false, true, true]);
    expect(toImportChapters(draft)).toEqual([
      { title: "Chapter 1", content: "a1\n\na2\n\na3" },
      { title: "Chapter 2", content: "b1" },
    ]);
  });

  it("merges a chapter with the next one and keeps both texts", () => {
    const merged = mergeWithNext(createDraft(preview), "s1");
    expect(merged.chapters.map((chapter) => chapter.key)).toEqual(["s0", "s1"]);
    expect(toImportChapters(merged)).toEqual([
      { title: "Chapter 1", content: "a1\n\na2\n\na3\n\nChapter 2\n\nb1" },
    ]);
  });

  it("does nothing when merging the last chapter", () => {
    const draft = createDraft(preview);
    expect(mergeWithNext(draft, "s2")).toEqual(draft);
  });

  it("splits at a paragraph and takes the new title from the first line, 40 chars at most", () => {
    const long = "x".repeat(60);
    const draft = createDraft(
      previewOf([
        { key: "s0", role: "chapter", title: "One", content: `a\n\n\n${long}\nrest\n\nc` },
      ]),
    );
    const split = splitAt(draft, "s0", 1);
    expect(split.chapters).toHaveLength(2);
    expect(split.chapters[0]?.content).toBe("a");
    expect(split.chapters[1]?.title).toBe("x".repeat(40));
    expect(split.chapters[1]?.content).toBe(`${long}\nrest\n\nc`);
    expect(split.chapters[1]?.included).toBe(true);
    expect(new Set(split.chapters.map((chapter) => chapter.key)).size).toBe(2);
  });

  it("ignores a split point that would leave an empty side", () => {
    const draft = createDraft(preview);
    expect(splitAt(draft, "s1", 0)).toEqual(draft);
    expect(splitAt(draft, "s1", 3)).toEqual(draft);
  });

  it("renames and toggles one chapter without touching the others", () => {
    const draft = toggleInclude(rename(createDraft(preview), "s2", "  Finale "), "s0");
    expect(draft.chapters.map((chapter) => chapter.title)).toEqual([
      "Preface",
      "Chapter 1",
      "  Finale ",
    ]);
    expect(draft.chapters[0]?.included).toBe(true);
    expect(toImportChapters(draft).map((chapter) => chapter.title)).toEqual([
      "Preface",
      "Chapter 1",
      "Finale",
    ]);
  });

  it("is importable only with at least one included chapter and no blank titles", () => {
    const draft = createDraft(preview);
    expect(draftImportable(draft)).toBe(true);
    expect(draftImportable(rename(draft, "s1", "   "))).toBe(false);
    expect(draftImportable(toggleInclude(toggleInclude(draft, "s1"), "s2"))).toBe(false);
  });

  it("picks the default novel title from metadata, then file name", () => {
    expect(defaultNovelTitle({ ...preview, metadata: { title: "Meta" } })).toBe("Meta");
    expect(defaultNovelTitle(preview)).toBe("book");
    expect(defaultNovelTitle({ ...preview, fileName: null })).toBe("");
  });
});
