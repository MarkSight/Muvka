/**
 * 导入预览路由（书稿导入设计 D-605）：只读，EPUB 上传与粘贴文本都返回分章预览，错误码按类别映射。
 *
 * 跨层：路由 → `readFormDataBody` / `extractDocumentText` → `segmentManuscript` →
 * `ManuscriptImportPreviewSchema`。真实依赖：文档抽取内核与测试内生成的 EPUB / PDF 夹具；
 * 替身：只 mock `requireProject`（鉴权）。预览没有数据库依赖，因此用例同时证明「不写库」：
 * `serverContext` 被替换成会抛错的实现，路由若碰库会直接失败。
 */
import { createHash } from "node:crypto";
import { buildPdf } from "@/lib/server/__fixtures__/documents/pdfFixture";
import { buildZip } from "@/lib/server/__fixtures__/documents/zipFixture";
import { DOCUMENT_MAX_BYTES, ManuscriptImportPreviewSchema } from "@muvka/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ requireProject: vi.fn(async () => ({ id: "prj_1" })) }));

vi.mock("@/lib/server/guard", () => ({ requireProject: mocks.requireProject }));
vi.mock("@/lib/server/context", () => ({
  serverContext: () => {
    throw new Error("import preview must not touch the database");
  },
}));

import { POST } from "./route";

const params = { params: Promise.resolve({ projectId: "prj_1" }) };
const URL_ = "http://localhost/api/projects/prj_1/novel/import-preview";

function epubBytes(): Uint8Array {
  const chapter = (id: string, title: string, body: string) =>
    `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1 id="${id}">${title}</h1>${body}</body></html>`;
  const nav = `<html xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>
    <li><a href="ch1.xhtml#c1">第一章</a></li><li><a href="ch2.xhtml#c2">第二章</a></li>
  </ol></nav></body></html>`;
  return buildZip([
    { name: "mimetype", data: "application/epub+zip" },
    {
      name: "META-INF/container.xml",
      data: '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>',
    },
    {
      name: "OEBPS/content.opf",
      data: `<package><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Book Title</dc:title><dc:creator>Book Author</dc:creator></metadata>
        <manifest>
          <item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
          <item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
        </manifest>
        <spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>`,
    },
    { name: "OEBPS/nav.xhtml", data: nav },
    { name: "OEBPS/ch1.xhtml", data: chapter("c1", "第一章", "<p>第一章的正文。</p>") },
    { name: "OEBPS/ch2.xhtml", data: chapter("c2", "第二章", "<p>第二章的正文。</p>") },
  ]);
}

function uploadRequest(file: File | null, fields: Record<string, string> = {}): Request {
  const form = new FormData();
  if (file) form.set("file", file);
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  return new Request(URL_, { method: "POST", body: form });
}

function jsonRequest(body: unknown): Request {
  return new Request(URL_, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function fileOf(bytes: Uint8Array, name: string, type = "application/octet-stream"): File {
  return new File([bytes as unknown as BlobPart], name, { type });
}

beforeEach(() => {
  mocks.requireProject.mockReset();
  mocks.requireProject.mockResolvedValue({ id: "prj_1" });
});

describe("D-605 import preview", () => {
  it("returns segments for an uploaded EPUB and for pasted text without writing rows", async () => {
    const bytes = epubBytes();
    const epub = await POST(
      uploadRequest(fileOf(bytes, "book.epub", "application/epub+zip")),
      params,
    );
    expect(epub.status).toBe(200);
    const preview = ManuscriptImportPreviewSchema.parse(await epub.json());
    expect(preview).toMatchObject({
      format: "epub",
      fileName: "book.epub",
      metadata: { title: "Book Title", author: "Book Author" },
      encoding: null,
      sourceSha256: createHash("sha256").update(bytes).digest("hex"),
      totals: { chapters: 2 },
    });
    expect(preview.segments.map((s) => [s.title, s.origin, s.content])).toEqual([
      ["第一章", "toc", "第一章的正文。"],
      ["第二章", "toc", "第二章的正文。"],
    ]);

    const text = "第一章 初遇\n她来到城门。\n\n第二章 重逢\n他打开城门。";
    const pasted = await POST(jsonRequest({ text }), params);
    expect(pasted.status).toBe(200);
    const pastedPreview = ManuscriptImportPreviewSchema.parse(await pasted.json());
    expect(pastedPreview).toMatchObject({
      format: "text",
      fileName: null,
      encoding: null,
      sourceSha256: createHash("sha256").update(text, "utf8").digest("hex"),
    });
    expect(pastedPreview.segments.map((s) => s.title)).toEqual(["第一章 初遇", "第二章 重逢"]);
    expect(pastedPreview.totals.chars).toBe(
      pastedPreview.segments.reduce((sum, s) => sum + s.charCount, 0),
    );
  });

  it("reports the detected encoding of an uploaded text file and honours an override", async () => {
    const bytes = new TextEncoder().encode("第一章 甲\n正文甲\n第二章 乙\n正文乙");
    const response = await POST(uploadRequest(fileOf(bytes, "novel.txt", "text/plain")), params);
    expect(response.status).toBe(200);
    const preview = ManuscriptImportPreviewSchema.parse(await response.json());
    expect(preview.encoding).toMatchObject({ name: "utf-8" });

    const bad = await POST(
      uploadRequest(fileOf(bytes, "novel.txt"), { encoding: "klingon" }),
      params,
    );
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: "invalid_input" });
  });

  it("returns 404 for another user's project, 413 for oversize files, 415 for unsupported formats, 422 for scanned PDFs", async () => {
    mocks.requireProject.mockResolvedValueOnce(null as never);
    const foreign = await POST(jsonRequest({ text: "x" }), params);
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toEqual({ error: "not_found" });

    const huge = new Uint8Array(DOCUMENT_MAX_BYTES + 1);
    const oversize = await POST(uploadRequest(fileOf(huge, "huge.txt")), params);
    expect(oversize.status).toBe(413);
    expect(await oversize.json()).toMatchObject({ error: "document_too_large" });

    const legacyDoc = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]);
    const unsupported = await POST(uploadRequest(fileOf(legacyDoc, "old.doc")), params);
    expect(unsupported.status).toBe(415);
    expect(await unsupported.json()).toMatchObject({ error: "document_format_unsupported" });

    const scanned = await POST(
      uploadRequest(fileOf(buildPdf({ pages: [[]] }), "scan.pdf", "application/pdf")),
      params,
    );
    expect(scanned.status).toBe(422);
    expect(await scanned.json()).toMatchObject({ error: "document_no_text_layer" });
  });

  it("rejects malformed requests with 400 and never leaks parser internals", async () => {
    const noFile = await POST(uploadRequest(null), params);
    expect(noFile.status).toBe(400);
    expect(await noFile.json()).toEqual({ error: "file_required" });

    for (const body of [{}, { text: "" }, { text: "x", extra: 1 }, { text: "x", format: "pdf" }]) {
      const response = await POST(jsonRequest(body), params);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "invalid_input" });
    }

    const wrongType = await POST(
      new Request(URL_, { method: "POST", headers: { "content-type": "text/plain" }, body: "x" }),
      params,
    );
    expect(wrongType.status).toBe(400);

    const corrupt = await POST(
      uploadRequest(fileOf(new TextEncoder().encode("PK\u0003\u0004 not a zip"), "bad.epub")),
      params,
    );
    expect([415, 422]).toContain(corrupt.status);
    const body = JSON.stringify(await corrupt.json());
    expect(body).not.toMatch(/at |node_modules|\\.ts:/);
  });

  it("marks pasted markdown as markdown and reports empty documents as 422", async () => {
    const markdown = await POST(
      jsonRequest({ text: "# 卷一\n甲\n\n# 卷二\n乙", format: "markdown" }),
      params,
    );
    expect(markdown.status).toBe(200);
    const preview = ManuscriptImportPreviewSchema.parse(await markdown.json());
    expect(preview.format).toBe("markdown");
    expect(preview.segments.map((s) => s.origin)).toEqual(["markdown", "markdown"]);

    const empty = await POST(jsonRequest({ text: "   " }), params);
    expect(empty.status).toBe(422);
    expect(await empty.json()).toMatchObject({ error: "document_empty" });
  });
});
