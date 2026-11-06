/**
 * 文档文本抽取用例（D-603）。DOCX / EPUB / PDF 夹具全部在测试内生成，不提交二进制。
 */
import { DOCUMENT_MAX_CHARS, DOCUMENT_ZIP_LIMITS } from "@muvka/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCjkPdf, buildPdf } from "./__fixtures__/documents/pdfFixture";
import { buildZip } from "./__fixtures__/documents/zipFixture";
import {
  DocumentTextError,
  type DocumentTextErrorCode,
  extractDocumentText,
  sniffDocumentFormat,
} from "./documentText";
import { decodeXmlEntities, unknownEntityCollector, xmlTokens } from "./documentText/xmlTokens";

const encoder = new TextEncoder();

async function codeOf(promise: Promise<unknown>): Promise<DocumentTextErrorCode> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof DocumentTextError) return error.code;
    throw error;
  }
  throw new Error("expected DocumentTextError");
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';

function buildDocx(
  bodyXml: string,
  stylesXml?: string,
  extra: Array<{ name: string; data: string }> = [],
) {
  return buildZip([
    { name: "[Content_Types].xml", data: "<Types/>" },
    {
      name: "word/document.xml",
      data: `<w:document ${W}><w:body>${bodyXml}</w:body></w:document>`,
    },
    ...(stylesXml
      ? [{ name: "word/styles.xml", data: `<w:styles ${W}>${stylesXml}</w:styles>` }]
      : []),
    {
      name: "docProps/core.xml",
      data: "<cp:coreProperties><dc:title>Doc Title</dc:title><dc:creator>An Author</dc:creator></cp:coreProperties>",
    },
    ...extra,
  ]);
}

function paragraph(text: string, style?: string, extraPPr = ""): string {
  const pPr =
    style || extraPPr
      ? `<w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ""}${extraPPr}</w:pPr>`
      : "";
  return `<w:p>${pPr}<w:r><w:t>${text}</w:t></w:r></w:p>`;
}

function epubFixture(options: { nav: boolean }) {
  const chapter = (id: string, title: string, body: string) =>
    `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>ignored</title><style>p{}</style></head><body><h1 id="${id}">${title}</h1>${body}</body></html>`;
  const opfNav = options.nav
    ? '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>'
    : '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>';
  const navDoc = `<html xmlns:epub="http://www.idpf.org/2007/ops"><body>
    <nav epub:type="landmarks"><ol><li><a href="ch1.xhtml">Landmark</a></li></ol></nav>
    <nav epub:type="toc"><ol>
      <li><a href="ch1.xhtml#c1">第一章</a></li>
      <li><a href="ch2.xhtml#c2">第二章</a><ol><li><a href="ch2.xhtml#c2b">二之一</a></li></ol></li>
      <li><a href="missing.xhtml">丢失</a></li>
    </ol></nav></body></html>`;
  const ncxDoc = `<ncx><navMap>
    <navPoint id="a"><navLabel><text>第一章</text></navLabel><content src="ch1.xhtml#c1"/></navPoint>
    <navPoint id="b"><navLabel><text>第二章</text></navLabel><content src="ch2.xhtml#c2"/></navPoint>
  </navMap></ncx>`;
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
          <item id="c3" href="side.xhtml" media-type="application/xhtml+xml"/>
          ${opfNav}
        </manifest>
        <spine ${options.nav ? "" : 'toc="ncx"'}><itemref idref="c1"/><itemref idref="c3" linear="no"/><itemref idref="c2"/></spine></package>`,
    },
    {
      name: "OEBPS/ch1.xhtml",
      data: chapter(
        "c1",
        "第一章",
        "<p>漢<ruby>字<rp>(</rp><rt>かん</rt><rp>)</rp></ruby>です。&nbsp;&hellip;</p><p>第二段<br/>换行</p>",
      ),
    },
    { name: "OEBPS/side.xhtml", data: chapter("s", "旁注", "<p>不应出现</p>") },
    {
      name: "OEBPS/ch2.xhtml",
      data: chapter("c2", "第二章", '<p>正文二</p><p id="c2b">子节开头</p>'),
    },
    ...(options.nav
      ? [{ name: "OEBPS/nav.xhtml", data: navDoc }]
      : [{ name: "OEBPS/toc.ncx", data: ncxDoc }]),
  ]);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("sniffDocumentFormat", () => {
  it("sniffs format by bytes regardless of extension and rejects legacy binary documents", async () => {
    expect(await sniffDocumentFormat(buildPdf({ pages: [[{ text: "x" }]] }), "book.txt")).toBe(
      "pdf",
    );
    expect(await sniffDocumentFormat(buildDocx(paragraph("a")), "book.pdf")).toBe("docx");
    expect(await sniffDocumentFormat(epubFixture({ nav: true }), "book.docx")).toBe("epub");
    expect(await sniffDocumentFormat(encoder.encode("plain"), "a.json")).toBe("text");
    expect(await sniffDocumentFormat(encoder.encode("# T"), "a.MD")).toBe("markdown");
    expect(await sniffDocumentFormat(encoder.encode("# T"), "a.markdown")).toBe("markdown");

    const ole = Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]);
    for (const bytes of [ole, Uint8Array.from([1, 2, 0, 3, 4])]) {
      await expect(sniffDocumentFormat(bytes, "x.doc")).rejects.toMatchObject({
        code: "document_format_unsupported",
        detail: { hint: "save_as_docx_or_epub" },
      });
    }
    // 其他压缩包（既不是电子书也不是文字处理文档）同样不支持。
    await expect(
      sniffDocumentFormat(buildZip([{ name: "a.txt", data: "x" }]), "a.zip"),
    ).rejects.toMatchObject({ code: "document_format_unsupported" });
  });
});

describe("text and markdown", () => {
  it("splits paragraphs on blank lines and marks ATX headings in markdown only", async () => {
    const source = "# Title\nfirst line\nsecond line\n\n\n## Part ##\nbody\n";
    const markdown = await extractDocumentText({ bytes: encoder.encode(source), fileName: "n.md" });
    expect(markdown.format).toBe("markdown");
    expect(markdown.blocks).toEqual([
      { kind: "heading", level: 1, text: "Title" },
      { kind: "paragraph", text: "first line\nsecond line" },
      { kind: "heading", level: 2, text: "Part" },
      { kind: "paragraph", text: "body" },
    ]);
    expect(markdown.text).toBe("Title\n\nfirst line\nsecond line\n\nPart\n\nbody");
    expect(markdown.encoding).toMatchObject({ encoding: "utf-8", confidence: "high" });

    const text = await extractDocumentText({ bytes: encoder.encode(source), fileName: "n.txt" });
    expect(text.blocks.every((block) => block.kind === "paragraph")).toBe(true);
  });

  it("reports empty input and an unknown encoding with stable codes", async () => {
    expect(await codeOf(extractDocumentText({ bytes: new Uint8Array(0), fileName: "a.txt" }))).toBe(
      "document_empty",
    );
    expect(
      await codeOf(extractDocumentText({ bytes: encoder.encode("  \n\n "), fileName: "a.txt" })),
    ).toBe("document_empty");
    expect(
      await codeOf(
        extractDocumentText({
          bytes: Uint8Array.from([0x81, 0x20, 0x81, 0x20]),
          fileName: "a.txt",
        }),
      ),
    ).toBe("document_encoding_unknown");
    expect(
      await codeOf(
        extractDocumentText({
          bytes: Uint8Array.from([0xc4, 0xe3]),
          fileName: "a.txt",
          encodingOverride: "utf-8",
        }),
      ),
    ).toBe("document_encoding_mismatch");
  });
});

describe("DOCX", () => {
  const styles = `
    <w:style w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>
    <w:style w:styleId="ChapterTitle"><w:basedOn w:val="Heading1"/></w:style>
    <w:style w:styleId="Normal"><w:name w:val="Normal"/></w:style>`;

  it("extracts DOCX paragraphs, skips deleted revisions and field codes, and derives outline structure from heading styles", async () => {
    const body = [
      paragraph("第一章", "Heading1"),
      "<w:p><w:r><w:t>保留</w:t></w:r><w:del><w:r><w:delText>被删除</w:delText></w:r></w:del><w:ins><w:r><w:t>新增</w:t></w:r></w:ins><w:r><w:tab/><w:t>制表</w:t></w:r><w:r><w:br/><w:t>换行</w:t></w:r></w:p>",
      `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> PAGEREF _Toc1 </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>域结果</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`,
      `<w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr><w:r><w:t>制表位定义不是制表</w:t></w:r></w:p>`,
      paragraph("第二章", "ChapterTitle"),
      paragraph("小节", undefined, '<w:outlineLvl w:val="1"/>'),
      paragraph("   "),
      paragraph("尾段", "Normal"),
    ].join("");
    const result = await extractDocumentText({
      bytes: buildDocx(body, styles),
      fileName: "a.docx",
    });

    expect(result.format).toBe("docx");
    expect(result.blocks).toEqual([
      { kind: "heading", level: 1, text: "第一章" },
      { kind: "paragraph", text: "保留新增\t制表\n换行" },
      { kind: "paragraph", text: "域结果" },
      { kind: "paragraph", text: "制表位定义不是制表" },
      { kind: "heading", level: 1, text: "第二章" },
      { kind: "heading", level: 2, text: "小节" },
      { kind: "paragraph", text: "尾段" },
    ]);
    // 章级是出现不少于 2 次的最小级别（1 级两次，2 级只一次）。
    expect(result.structure).toEqual([
      { title: "第一章", blockIndex: 0, source: "outline" },
      { title: "第二章", blockIndex: 4, source: "outline" },
    ]);
    expect(result.metadata).toEqual({ title: "Doc Title", author: "An Author" });
    expect(result.text).toBe(result.blocks.map((block) => block.text).join("\n\n"));
    expect(result.encoding).toBeNull();
  });

  it("gives no structure when no heading level repeats and warns when footnotes carry text", async () => {
    const body = [paragraph("唯一标题", "Heading1"), paragraph("正文")].join("");
    const footnotes = `<w:footnotes ${W}><w:footnote><w:p><w:r><w:t>脚注文字</w:t></w:r></w:p></w:footnote></w:footnotes>`;
    const result = await extractDocumentText({
      bytes: buildDocx(body, styles, [{ name: "word/footnotes.xml", data: footnotes }]),
      fileName: "a.docx",
    });
    expect(result.structure).toBeNull();
    expect(result.text).not.toContain("脚注文字");
    expect(result.warnings).toContainEqual({
      code: "footnotes_ignored",
      detail: { parts: ["word/footnotes.xml"] },
    });
  });

  it("maps zip errors to document archive codes", async () => {
    const corrupt = Buffer.from(buildDocx(paragraph("x")));
    corrupt.fill(0, corrupt.length - 10);
    expect(await codeOf(extractDocumentText({ bytes: corrupt, fileName: "a.docx" }))).toBe(
      "document_archive_invalid",
    );
    // 声明总和超过 DOCUMENT_ZIP_LIMITS 的归档按资源上限回 document_archive_limit。
    const bomb = buildZip([
      { name: "[Content_Types].xml", data: "<Types/>" },
      {
        name: "word/document.xml",
        data: "x",
        method: "deflate",
        declaredSize: DOCUMENT_ZIP_LIMITS.maxEntryUncompressedBytes + 1,
      },
    ]);
    expect(await codeOf(extractDocumentText({ bytes: bomb, fileName: "a.docx" }))).toBe(
      "document_archive_limit",
    );
  });
});

describe("EPUB", () => {
  it("extracts EPUB spine text in order, maps nav/NCX leaves to block indexes, and drops ruby annotations", async () => {
    for (const nav of [true, false]) {
      const result = await extractDocumentText({
        bytes: epubFixture({ nav }),
        fileName: "book.epub",
      });
      expect(result.format).toBe("epub");
      expect(result.blocks).toEqual([
        { kind: "heading", level: 1, text: "第一章" },
        { kind: "paragraph", text: "漢字です。 …" },
        { kind: "paragraph", text: "第二段\n换行" },
        { kind: "heading", level: 1, text: "第二章" },
        { kind: "paragraph", text: "正文二" },
        { kind: "paragraph", text: "子节开头" },
      ]);
      expect(result.text).not.toContain("かん");
      expect(result.text).not.toContain("不应出现");
      expect(result.metadata).toEqual({ title: "Book Title", author: "Book Author" });
      const expected = nav
        ? [
            { title: "第一章", blockIndex: 0, source: "toc" },
            { title: "二之一", blockIndex: 5, source: "toc" },
          ]
        : [
            { title: "第一章", blockIndex: 0, source: "toc" },
            { title: "第二章", blockIndex: 3, source: "toc" },
          ];
      expect(result.structure).toEqual(expected);
      if (nav) {
        // 目录里有一个指向 spine 之外文件的叶子，计入未定位警告。
        expect(result.warnings).toContainEqual({
          code: "toc_unmapped_entries",
          detail: { count: 1 },
        });
      }
    }
  });

  it("fails parsing an EPUB without a container descriptor without leaking internals", async () => {
    const broken = buildZip([
      { name: "mimetype", data: "application/epub+zip" },
      { name: "OEBPS/a.xhtml", data: "<p>x</p>" },
    ]);
    const error = await extractDocumentText({ bytes: broken, fileName: "b.epub" }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(DocumentTextError);
    expect((error as DocumentTextError).code).toBe("document_parse_failed");
    expect((error as DocumentTextError).message).toBe("document_parse_failed");
  });
});

describe("XML tokenizer", () => {
  it("never expands DOCTYPE or external entities", () => {
    const source =
      '<?xml version="1.0"?><!DOCTYPE doc [<!ENTITY xxe SYSTEM "file:///etc/passwd"><!ENTITY big "AAAA">]><doc a="&amp;&big;">x &xxe; &big; &#x4e2d; &lt;<![CDATA[<raw>]]><!-- skipped --></doc>';
    const collector = unknownEntityCollector();
    const tokens = [...xmlTokens(source, collector.onUnknown)];
    const text = tokens
      .filter((token) => token.type === "text" || token.type === "cdata")
      .map((token) => (token as { text: string }).text)
      .join("");
    expect(text).toBe("x &xxe; &big; 中 <<raw>");
    const start = tokens.find((token) => token.type === "start");
    expect(start).toMatchObject({ name: "doc", attrs: { a: "&&big;" } });
    expect(collector.warning()).toEqual({
      code: "unknown_entity",
      detail: { entities: ["big", "xxe"] },
    });
    expect(decodeXmlEntities("&nbsp;&ndash;&bogus;")).toBe(" –&bogus;");
  });

  it("continues past unterminated tags instead of throwing", () => {
    const tokens = [...xmlTokens("<a><b>text</b><c")];
    expect(tokens.at(-1)).toEqual({ type: "text", text: "<c" });
  });
});

describe("PDF", () => {
  it("extracts Latin text from generated PDFs and builds structure from bookmarks", async () => {
    const bytes = buildPdf({
      title: "Pdf Title",
      author: "Pdf Author",
      pages: [
        [
          { text: "Chapter One" },
          { text: "This is the first paragraph", gap: 30 },
          { text: "continued on a second line", gap: 14 },
          { text: "Second paragraph here", gap: 40 },
          { text: "7", gap: 30 },
        ],
        [{ text: "Chapter Two" }, { text: "Body of chapter two text", gap: 30 }],
      ],
      outline: [
        { title: "Chapter One", page: 1 },
        { title: "Chapter Two", page: 2 },
      ],
    });
    const result = await extractDocumentText({ bytes, fileName: "book.pdf" });
    expect(result.format).toBe("pdf");
    expect(result.blocks.map((block) => block.text)).toEqual([
      "Chapter One",
      "This is the first paragraph continued on a second line",
      "Second paragraph here",
      "Chapter Two",
      "Body of chapter two text",
    ]);
    expect(result.structure).toEqual([
      { title: "Chapter One", blockIndex: 0, source: "outline" },
      { title: "Chapter Two", blockIndex: 3, source: "outline" },
    ]);
    expect(result.metadata).toEqual({ title: "Pdf Title", author: "Pdf Author" });
  });

  it("extracts CJK text from composite-font PDFs via the embedded ToUnicode CMap", async () => {
    const bytes = buildCjkPdf({
      title: "小说样本",
      pages: [
        [{ text: "第一章幕启" }, { text: "雨夜的城市像一块浸透的墨。", gap: 30 }],
        [{ text: "第二章転機" }, { text: "手紙の差出人は誰だ。", gap: 30 }],
      ],
      outline: [
        { title: "第一章幕启", page: 1 },
        { title: "第二章転機", page: 2 },
      ],
    });
    const result = await extractDocumentText({ bytes, fileName: "novel.pdf" });
    expect(result.format).toBe("pdf");
    expect(result.blocks.map((block) => block.text)).toEqual([
      "第一章幕启",
      "雨夜的城市像一块浸透的墨。",
      "第二章転機",
      "手紙の差出人は誰だ。",
    ]);
    expect(result.structure).toEqual([
      { title: "第一章幕启", blockIndex: 0, source: "outline" },
      { title: "第二章転機", blockIndex: 2, source: "outline" },
    ]);
    expect(result.metadata).toEqual({ title: "小说样本" });
  });

  it("warns for pages without text but keeps the rest", async () => {
    const bytes = buildPdf({
      pages: [
        [{ text: "First page has enough text to count" }],
        [],
        [{ text: "Third page also has plenty of text" }],
      ],
    });
    const result = await extractDocumentText({ bytes, fileName: "book.pdf" });
    expect(result.blocks).toHaveLength(2);
    expect(result.warnings).toContainEqual({ code: "pages_without_text", detail: { pages: [2] } });
    expect(result.structure).toBeNull();
  });

  it("rejects an image-only PDF with document_no_text_layer and an encrypted PDF with document_encrypted", async () => {
    expect(
      await codeOf(
        extractDocumentText({ bytes: buildPdf({ pages: [[], []] }), fileName: "scan.pdf" }),
      ),
    ).toBe("document_no_text_layer");
    expect(
      await codeOf(
        extractDocumentText({
          bytes: buildPdf({ pages: [[{ text: "secret text content" }]], encrypted: true }),
          fileName: "locked.pdf",
        }),
      ),
    ).toBe("document_encrypted");
  });

  it("maps a garbage PDF to document_parse_failed", async () => {
    expect(
      await codeOf(
        extractDocumentText({
          bytes: encoder.encode("%PDF-1.4\nnot really a pdf"),
          fileName: "x.pdf",
        }),
      ),
    ).toBe("document_parse_failed");
  });
});

describe("limits", () => {
  it("enforces max chars, page limit and timeout", async () => {
    const huge = encoder.encode("a".repeat(DOCUMENT_MAX_CHARS + 1));
    const tooLarge = await extractDocumentText({ bytes: huge, fileName: "a.txt" }).catch(
      (error: unknown) => error,
    );
    expect(tooLarge).toMatchObject({
      code: "document_too_large",
      detail: { chars: DOCUMENT_MAX_CHARS + 1 },
    });

    const manyPages = buildPdf({ pages: Array.from({ length: 3001 }, () => []) });
    expect(await codeOf(extractDocumentText({ bytes: manyPages, fileName: "big.pdf" }))).toBe(
      "document_page_limit",
    );

    // 墙钟：第一次读时间建立期限，之后时间跳到远未来，下一页开始前超时。
    let reads = 0;
    vi.spyOn(Date, "now").mockImplementation(() => (reads++ === 0 ? 1_000 : 1e15));
    const slow = buildPdf({
      pages: [[{ text: "page one text here" }], [{ text: "page two text here" }]],
    });
    expect(await codeOf(extractDocumentText({ bytes: slow, fileName: "slow.pdf" }))).toBe(
      "document_parse_timeout",
    );
  });

  it("honors an aborted signal before doing any work", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      extractDocumentText({
        bytes: encoder.encode("hello"),
        fileName: "a.txt",
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});
