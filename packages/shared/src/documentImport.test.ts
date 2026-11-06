import { describe, expect, it } from "vitest";
import {
  DOCUMENT_MAX_BYTES,
  DOCUMENT_MAX_CHARS,
  DOCUMENT_MAX_PAGES,
  DOCUMENT_PARSE_TIMEOUT_MS,
  DOCUMENT_TEXT_ENCODINGS,
  DOCUMENT_ZIP_LIMITS,
  DocumentWarningCodeSchema,
  ManuscriptImportConfirmSchema,
  ManuscriptImportPreviewSchema,
} from "./documentImport.js";

const segment = {
  key: "s0",
  role: "chapter",
  title: "第一章",
  content: "正文",
  charCount: 2,
  origin: "heading",
};

const preview = {
  format: "text",
  fileName: "a.txt",
  sourceSha256: "a".repeat(64),
  metadata: {},
  encoding: {
    name: "gb18030",
    confidence: "low",
    alternatives: [{ name: "big5", sample: "示例" }],
  },
  segments: [segment],
  totals: { chapters: 1, chars: 2 },
  warnings: [{ code: "pages_without_text", detail: { pages: [3] } }],
};

describe("文档导入常量", () => {
  it("上限数值与单位固定", () => {
    expect(DOCUMENT_MAX_BYTES).toBe(30 * 1024 * 1024);
    expect(DOCUMENT_MAX_CHARS).toBe(8_000_000);
    expect(DOCUMENT_MAX_PAGES).toBe(3000);
    expect(DOCUMENT_PARSE_TIMEOUT_MS).toBe(120_000);
    expect(DOCUMENT_ZIP_LIMITS).toEqual({
      maxEntries: 10_000,
      maxTotalUncompressedBytes: 256 * 1024 * 1024,
      maxEntryUncompressedBytes: 64 * 1024 * 1024,
      maxCompressionRatio: 200,
    });
    expect(DOCUMENT_TEXT_ENCODINGS).toEqual([
      "utf-8",
      "utf-16le",
      "utf-16be",
      "gb18030",
      "big5",
      "shift_jis",
    ]);
  });
});

describe("ManuscriptImportPreviewSchema", () => {
  it("接受完整预览，encoding 可为 null（粘贴文本）", () => {
    expect(ManuscriptImportPreviewSchema.safeParse(preview).success).toBe(true);
    expect(ManuscriptImportPreviewSchema.safeParse({ ...preview, encoding: null }).success).toBe(
      true,
    );
  });

  it("拒绝未知编码、非法哈希、未知警告码与多余字段", () => {
    const bad = (patch: object) =>
      ManuscriptImportPreviewSchema.safeParse({ ...preview, ...patch }).success;
    expect(bad({ encoding: { ...preview.encoding, name: "latin1" } })).toBe(false);
    expect(bad({ sourceSha256: "xyz" })).toBe(false);
    expect(bad({ warnings: [{ code: "made_up" }] })).toBe(false);
    expect(bad({ extra: 1 })).toBe(false);
    expect(DocumentWarningCodeSchema.options).toContain("empty_sections_dropped");
  });
});

describe("ManuscriptImportConfirmSchema", () => {
  const confirm = { mode: "import", title: "书", chapters: [{ title: "一", content: "正文" }] };

  it("接受 1 到 5000 章", () => {
    expect(ManuscriptImportConfirmSchema.safeParse(confirm).success).toBe(true);
    const many = Array.from({ length: 5000 }, (_, index) => ({ title: `c${index}`, content: "x" }));
    expect(ManuscriptImportConfirmSchema.safeParse({ ...confirm, chapters: many }).success).toBe(
      true,
    );
    expect(
      ManuscriptImportConfirmSchema.safeParse({ ...confirm, chapters: [...many, many[0]] }).success,
    ).toBe(false);
  });

  it("拒绝零章、空标题 / 空正文，以及已删除的 text 字段", () => {
    expect(ManuscriptImportConfirmSchema.safeParse({ ...confirm, chapters: [] }).success).toBe(
      false,
    );
    expect(
      ManuscriptImportConfirmSchema.safeParse({
        ...confirm,
        chapters: [{ title: "", content: "x" }],
      }).success,
    ).toBe(false);
    expect(
      ManuscriptImportConfirmSchema.safeParse({
        ...confirm,
        chapters: [{ title: "a", content: "" }],
      }).success,
    ).toBe(false);
    expect(ManuscriptImportConfirmSchema.safeParse({ ...confirm, text: "整本" }).success).toBe(
      false,
    );
  });
});
