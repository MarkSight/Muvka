/**
 * 测试用 PDF 构造器：`buildPdf` 用标准 Helvetica 字体写纯 ASCII 文本页，可带书签；`encrypted` 写一份
 * 空口令校验不通过的标准加密字典，抽取应回 `document_encrypted`（不需要提交二进制夹具）。
 * `buildCjkPdf` 用 Type0 复合字体 + Identity-H + 内嵌 ToUnicode CMap 写中日文文本页（见其注释）。
 *
 * 只在测试里使用，不得被产品代码引用。
 */

export interface PdfLine {
  text: string;
  /** 与上一行基线的纵向距离，单位 pt；默认 14（12 pt 字号的单倍行距）。 */
  gap?: number;
}

export interface BuildCjkPdfOptions {
  pages: PdfLine[][];
  outline?: Array<{ title: string; page: number }>;
  title?: string;
}

/** BMP 内字符 → 4 位十六进制 UTF-16 编码单元（CID 直接取码位）。 */
function hexUnits(text: string): string {
  return [...text]
    .map((char) => {
      const code = char.codePointAt(0);
      if (code === undefined || code > 0xffff) {
        throw new Error(`buildCjkPdf only supports BMP characters: ${JSON.stringify(char)}`);
      }
      return code.toString(16).padStart(4, "0");
    })
    .join("");
}

/** PDF 十六进制字符串：UTF-16BE + BOM（书签 / 信息字典里的中日文标题）。 */
function hexPdfString(text: string): string {
  return `<feff${hexUnits(text)}>`;
}

/** ToUnicode CMap 正文：CID=码位 的恒等 bfchar 映射，每块最多 100 条（规范上限）。 */
function toUnicodeCmap(text: string): string {
  const codes = [
    ...new Set([...text].map((char) => char.codePointAt(0)?.toString(16).padStart(4, "0"))),
  ];
  const chunks: string[] = [];
  for (let index = 0; index < codes.length; index += 100) {
    const entries = codes
      .slice(index, index + 100)
      .map((code) => `<${code}> <${code}>`)
      .join("\n");
    chunks.push(`${Math.min(codes.length - index, 100)} beginbfchar\n${entries}\nendbfchar`);
  }
  return [
    "/CIDInit /ProcSet findresource begin",
    "12 dict begin",
    "begincmap",
    "/CMapName /Uni-Identity def",
    "/CMapType 2 def",
    "1 begincodespacerange",
    "<0000> <ffff>",
    "endcodespacerange",
    ...chunks,
    "endcmap",
    "CMapName currentdict /CMap defineresource pop",
    "end",
    "end",
  ].join("\n");
}

/**
 * 构造中日文 PDF：Type0 复合字体按 Identity-H 写两字节 CID（CID=UTF-16 码位），字符语义全部由
 * 内嵌 ToUnicode CMap 承载——pdfjs 的文本抽取走 ToUnicode，不依赖嵌入字体程序，也不需要外部
 * cmaps 文件；用例因此能在不新增依赖、不提交二进制夹具的前提下覆盖 CJK 抽取路径。
 */
export function buildCjkPdf(options: BuildCjkPdfOptions): Buffer {
  const pageCount = options.pages.length;
  // 对象编号：1 目录、2 页树、3 Type0 字体、4 CID 字体、5 字体描述、6 ToUnicode、7 信息、其后每页 2 个、最后是书签。
  const objects = new Map<number, string>();
  const type0Id = 3;
  const cidFontId = 4;
  const descriptorId = 5;
  const toUnicodeId = 6;
  const infoId = 7;
  const firstPageId = 8;
  const pageId = (index: number) => firstPageId + index * 2;
  const contentId = (index: number) => pageId(index) + 1;
  const outlineRootId = firstPageId + pageCount * 2;
  const outline = options.outline ?? [];

  objects.set(
    1,
    `<< /Type /Catalog /Pages 2 0 R${outline.length > 0 ? ` /Outlines ${outlineRootId} 0 R` : ""} >>`,
  );
  const kids = options.pages.map((_, index) => `${pageId(index)} 0 R`).join(" ");
  objects.set(2, `<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>`);
  objects.set(
    type0Id,
    `<< /Type /Font /Subtype /Type0 /BaseFont /Uni-Identity /Encoding /Identity-H /DescendantFonts [${cidFontId} 0 R] /ToUnicode ${toUnicodeId} 0 R >>`,
  );
  objects.set(
    cidFontId,
    `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Uni-Identity /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${descriptorId} 0 R /DW 1000 >>`,
  );
  objects.set(
    descriptorId,
    "<< /Type /FontDescriptor /FontName /Uni-Identity /Flags 4 /FontBBox [0 0 1000 1000] /ItalicAngle 0 /Ascent 1000 /Descent -200 /CapHeight 1000 /StemV 80 >>",
  );
  const allText = options.pages
    .flat()
    .map((line) => line.text)
    .join("");
  const cmap = toUnicodeCmap(allText);
  objects.set(toUnicodeId, `<< /Length ${cmap.length} >>\nstream\n${cmap}\nendstream`);
  objects.set(infoId, `<< /Title ${hexPdfString(options.title ?? "")} >>`);
  options.pages.forEach((lines, index) => {
    const operators = lines.map((line, lineIndex) => {
      const move = lineIndex === 0 ? "72 720 Td" : `0 -${line.gap ?? 14} Td`;
      return `${move} <${hexUnits(line.text)}> Tj`;
    });
    const stream = `BT /F1 12 Tf ${operators.join(" ")} ET`;
    objects.set(
      pageId(index),
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${type0Id} 0 R >> >> /Contents ${contentId(index)} 0 R >>`,
    );
    objects.set(contentId(index), `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });
  if (outline.length > 0) {
    const firstItem = outlineRootId + 1;
    const lastItem = outlineRootId + outline.length;
    objects.set(
      outlineRootId,
      `<< /Type /Outlines /First ${firstItem} 0 R /Last ${lastItem} 0 R /Count ${outline.length} >>`,
    );
    outline.forEach((item, index) => {
      const id = firstItem + index;
      const prev = index > 0 ? ` /Prev ${id - 1} 0 R` : "";
      const next = index < outline.length - 1 ? ` /Next ${id + 1} 0 R` : "";
      objects.set(
        id,
        `<< /Title ${hexPdfString(item.title)} /Parent ${outlineRootId} 0 R /Dest [${pageId(item.page - 1)} 0 R /Fit]${prev}${next} >>`,
      );
    });
  }

  const maxId = Math.max(...objects.keys());
  let body = "%PDF-1.4\n";
  const offsets = new Map<number, number>();
  for (let id = 1; id <= maxId; id += 1) {
    const content = objects.get(id);
    if (content === undefined) continue;
    offsets.set(id, body.length);
    body += `${id} 0 obj\n${content}\nendobj\n`;
  }
  const xrefOffset = body.length;
  let xref = `xref\n0 ${maxId + 1}\n0000000000 65535 f \n`;
  for (let id = 1; id <= maxId; id += 1) {
    const offset = offsets.get(id);
    xref +=
      offset === undefined
        ? "0000000000 65535 f \n"
        : `${String(offset).padStart(10, "0")} 00000 n \n`;
  }
  const idEntry = `/ID [<${hex(0x11, 16)}> <${hex(0x11, 16)}>]`;
  const trailer = `trailer\n<< /Size ${maxId + 1} /Root 1 0 R /Info ${infoId} 0 R ${idEntry} >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(body + xref + trailer, "latin1");
}

export interface BuildPdfOptions {
  /** 每页的行；空数组是一页空白页（模拟无文本层的页）。 */
  pages: PdfLine[][];
  /** 书签：页码从 1 起，全部作为叶子。 */
  outline?: Array<{ title: string; page: number }>;
  title?: string;
  author?: string;
  encrypted?: boolean;
}

function escapeText(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

function hex(byte: number, length: number): string {
  return byte.toString(16).padStart(2, "0").repeat(length);
}

export function buildPdf(options: BuildPdfOptions): Buffer {
  const pageCount = options.pages.length;
  // 对象编号：1 目录、2 页树、3 字体、4 信息、5 加密（可选）、其后每页 2 个、最后是书签。
  const objects = new Map<number, string>();
  const fontId = 3;
  const infoId = 4;
  const encryptId = options.encrypted ? 5 : 0;
  const firstPageId = options.encrypted ? 6 : 5;
  const pageId = (index: number) => firstPageId + index * 2;
  const contentId = (index: number) => pageId(index) + 1;
  const outlineRootId = firstPageId + pageCount * 2;
  const outline = options.outline ?? [];

  objects.set(
    1,
    `<< /Type /Catalog /Pages 2 0 R${outline.length > 0 ? ` /Outlines ${outlineRootId} 0 R` : ""} >>`,
  );
  const kids = options.pages.map((_, index) => `${pageId(index)} 0 R`).join(" ");
  objects.set(2, `<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>`);
  objects.set(fontId, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  objects.set(
    infoId,
    `<< /Title (${escapeText(options.title ?? "")}) /Author (${escapeText(options.author ?? "")}) >>`,
  );
  if (options.encrypted) {
    objects.set(
      encryptId,
      `<< /Filter /Standard /V 1 /R 2 /O <${hex(0xa1, 32)}> /U <${hex(0xb2, 32)}> /P -4 >>`,
    );
  }
  options.pages.forEach((lines, index) => {
    const operators = lines.map((line, lineIndex) => {
      const move = lineIndex === 0 ? "72 720 Td" : `0 -${line.gap ?? 14} Td`;
      return `${move} (${escapeText(line.text)}) Tj`;
    });
    const stream = `BT /F1 12 Tf ${operators.join(" ")} ET`;
    objects.set(
      pageId(index),
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId(index)} 0 R >>`,
    );
    objects.set(contentId(index), `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });
  if (outline.length > 0) {
    const firstItem = outlineRootId + 1;
    const lastItem = outlineRootId + outline.length;
    objects.set(
      outlineRootId,
      `<< /Type /Outlines /First ${firstItem} 0 R /Last ${lastItem} 0 R /Count ${outline.length} >>`,
    );
    outline.forEach((item, index) => {
      const id = firstItem + index;
      const prev = index > 0 ? ` /Prev ${id - 1} 0 R` : "";
      const next = index < outline.length - 1 ? ` /Next ${id + 1} 0 R` : "";
      objects.set(
        id,
        `<< /Title (${escapeText(item.title)}) /Parent ${outlineRootId} 0 R /Dest [${pageId(item.page - 1)} 0 R /Fit]${prev}${next} >>`,
      );
    });
  }

  const maxId = Math.max(...objects.keys());
  let body = "%PDF-1.4\n";
  const offsets = new Map<number, number>();
  for (let id = 1; id <= maxId; id += 1) {
    const content = objects.get(id);
    if (content === undefined) continue;
    offsets.set(id, body.length);
    body += `${id} 0 obj\n${content}\nendobj\n`;
  }
  const xrefOffset = body.length;
  let xref = `xref\n0 ${maxId + 1}\n0000000000 65535 f \n`;
  for (let id = 1; id <= maxId; id += 1) {
    const offset = offsets.get(id);
    xref +=
      offset === undefined
        ? "0000000000 65535 f \n"
        : `${String(offset).padStart(10, "0")} 00000 n \n`;
  }
  const idEntry = `/ID [<${hex(0x11, 16)}> <${hex(0x11, 16)}>]`;
  const trailer = `trailer\n<< /Size ${maxId + 1} /Root 1 0 R /Info ${infoId} 0 R${
    options.encrypted ? ` /Encrypt ${encryptId} 0 R` : ""
  } ${idEntry} >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(body + xref + trailer, "latin1");
}
