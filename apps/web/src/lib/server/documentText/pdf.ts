/**
 * 页面描述格式（PDF）抽取（D-603 / D-608）：本仓唯一准入的第三方解析依赖 `pdfjs-dist`。
 *
 * 配置只许本地：禁用字体加载（v6 已无脚本求值选项）、不用系统字体；字符映射表、标准字体、色彩配置与 wasm
 * 都指向依赖包内的本地目录，不经任何网络 URL。只抽文本，不渲染，所以不需要可选的原生画布依赖。
 * 取消与墙钟在每页之间检查；单页解析内部是同步段，病态文件可能在一页内占住事件循环（设计 §5 R6）。
 */
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { DOCUMENT_MAX_PAGES, DOCUMENT_PARSE_TIMEOUT_MS } from "@muvka/shared";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { normalizeDocumentText } from "../documentEncoding";
import type {
  DocumentBlock,
  DocumentStructureEntry,
  DocumentWarning,
  ExtractedDocument,
} from "../documentText";
import { DocumentTextError } from "../documentText";

/** 全部页面非空白字符数 / 页数低于它判为扫描版（没有文本层）。 */
const MIN_CHARS_PER_PAGE = 10;
/** 纵向间距超过它（倍行高）即另起一段。 */
const PARAGRAPH_GAP = 2;
/** 同一行的基线容差（倍行高）。 */
const SAME_LINE_TOLERANCE = 0.5;
/** 仅由页码形态构成的行：纯数字、`- 12 -`、`第 12 页`、`12 / 300`。 */
const PAGE_NUMBER_LINE = /^(?:\d+|[-–—]\s*\d+\s*[-–—]|第\s*\d+\s*页|\d+\s*\/\s*\d+)$/;
const CJK = /[぀-ヿ㐀-鿿＀-￯]/;

interface TextItem {
  str: string;
  transform: number[];
  height?: number;
  hasEOL?: boolean;
}

function packageDirectory(): string {
  return dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
}

function throwIfStopped(signal: AbortSignal | undefined, deadline: number): void {
  if (signal?.aborted) throw new DOMException("aborted", "AbortError");
  if (Date.now() > deadline) throw new DocumentTextError("document_parse_timeout");
}

function joinLines(lines: string[]): string {
  let result = "";
  for (const line of lines) {
    if (!result) result = line;
    else if (CJK.test(result.slice(-1)) || CJK.test(line.slice(0, 1))) result += line;
    else result += ` ${line}`;
  }
  return result;
}

/** 一页的文本项 → 段落文本：按基线间距断行 / 断段，丢弃页码行。 */
function pageParagraphs(items: TextItem[]): string[] {
  const paragraphs: string[][] = [];
  let lines: string[] = [];
  let line = "";
  let previousY: number | null = null;
  const endLine = () => {
    const text = line.replace(/\s+/g, " ").trim();
    line = "";
    if (text && !PAGE_NUMBER_LINE.test(text)) lines.push(text);
  };
  const endParagraph = () => {
    endLine();
    if (lines.length > 0) paragraphs.push(lines);
    lines = [];
  };
  for (const item of items) {
    const y = item.transform[5] ?? 0;
    const height = Math.max(item.height || Math.abs(item.transform[3] ?? 0), 1);
    if (previousY !== null && item.str !== "") {
      const gap = Math.abs(previousY - y);
      if (gap > PARAGRAPH_GAP * height) endParagraph();
      else if (gap > SAME_LINE_TOLERANCE * height) endLine();
    }
    if (item.str !== "") previousY = y;
    line += item.str;
    if (item.hasEOL) endLine();
  }
  endParagraph();
  return paragraphs.map(joinLines);
}

interface OutlineNode {
  title: string;
  dest: unknown;
  items?: OutlineNode[];
}

function outlineLeaves(nodes: OutlineNode[]): OutlineNode[] {
  return nodes.flatMap((node) =>
    node.items && node.items.length > 0 ? outlineLeaves(node.items) : [node],
  );
}

export async function extractPdf(
  bytes: Uint8Array,
  options: { signal?: AbortSignal } = {},
): Promise<Pick<ExtractedDocument, "blocks" | "structure" | "metadata" | "warnings">> {
  const deadline = Date.now() + DOCUMENT_PARSE_TIMEOUT_MS;
  const root = packageDirectory();
  const task = pdfjs.getDocument({
    // pdf.js 可能转移底层缓冲，给它一份拷贝，调用方的字节保持可用。
    data: new Uint8Array(bytes),
    disableFontFace: true,
    useSystemFonts: false,
    useWorkerFetch: false,
    verbosity: 0,
    cMapUrl: `${join(root, "cmaps")}/`,
    cMapPacked: true,
    standardFontDataUrl: `${join(root, "standard_fonts")}/`,
    iccUrl: `${join(root, "iccs")}/`,
    wasmUrl: `${join(root, "wasm")}/`,
  });
  try {
    let pdf: Awaited<typeof task.promise>;
    try {
      pdf = await task.promise;
    } catch (error) {
      if (error instanceof Error && error.name === "PasswordException") {
        throw new DocumentTextError("document_encrypted");
      }
      throw error;
    }
    if (pdf.numPages > DOCUMENT_MAX_PAGES) {
      throw new DocumentTextError("document_page_limit", { pages: pdf.numPages });
    }

    const blocks: DocumentBlock[] = [];
    /** 每页在 blocks 中的 `[起, 止)`。 */
    const pageRanges: Array<[number, number]> = [];
    const emptyPages: number[] = [];
    let visibleChars = 0;
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
      throwIfStopped(options.signal, deadline);
      const page = await pdf.getPage(pageNumber);
      const content = await page.getTextContent();
      const items = (content.items as Array<TextItem | { type: string }>).filter(
        (item): item is TextItem => "str" in item,
      );
      const start = blocks.length;
      for (const paragraph of pageParagraphs(items)) {
        const text = normalizeDocumentText(paragraph).trim();
        if (!text) continue;
        visibleChars += text.replace(/\s/g, "").length;
        blocks.push({ kind: "paragraph", text });
      }
      if (blocks.length === start) emptyPages.push(pageNumber);
      pageRanges.push([start, blocks.length]);
      page.cleanup();
    }

    if (visibleChars / Math.max(pdf.numPages, 1) < MIN_CHARS_PER_PAGE) {
      throw new DocumentTextError("document_no_text_layer");
    }

    const warnings: DocumentWarning[] = [];
    if (emptyPages.length > 0)
      warnings.push({ code: "pages_without_text", detail: { pages: emptyPages } });

    throwIfStopped(options.signal, deadline);
    const structure = await outlineStructure(pdf, blocks, pageRanges);
    const metadata: ExtractedDocument["metadata"] = {};
    try {
      const info = (await pdf.getMetadata()).info as { Title?: unknown; Author?: unknown };
      if (typeof info.Title === "string" && info.Title.trim()) metadata.title = info.Title.trim();
      if (typeof info.Author === "string" && info.Author.trim())
        metadata.author = info.Author.trim();
    } catch {
      // 元数据缺失或损坏不影响正文。
    }
    return { blocks, structure, metadata, warnings };
  } finally {
    await task.destroy();
  }
}

type PdfDocument = Awaited<ReturnType<typeof pdfjs.getDocument>["promise"]>;

/** 书签叶子不少于 2 个时，按目标页生成结构；起点取该页首个与书签标题前缀匹配的段落，匹配不到取该页第一段。 */
async function outlineStructure(
  pdf: PdfDocument,
  blocks: DocumentBlock[],
  pageRanges: Array<[number, number]>,
): Promise<DocumentStructureEntry[] | null> {
  const outline = (await pdf.getOutline()) as OutlineNode[] | null;
  if (!outline) return null;
  const entries: DocumentStructureEntry[] = [];
  const squash = (text: string) => text.replace(/\s+/g, "");
  for (const leaf of outlineLeaves(outline)) {
    const title = leaf.title.trim();
    if (!title) continue;
    try {
      const dest = typeof leaf.dest === "string" ? await pdf.getDestination(leaf.dest) : leaf.dest;
      const target = Array.isArray(dest) ? dest[0] : null;
      if (target === null || target === undefined) continue;
      const pageIndex =
        typeof target === "number"
          ? target
          : await pdf.getPageIndex(target as { num: number; gen: number });
      const range = pageRanges[pageIndex];
      if (!range || range[0] >= range[1]) continue;
      const prefix = squash(title);
      let blockIndex = range[0];
      for (let i = range[0]; i < range[1]; i += 1) {
        if (squash(blocks[i]?.text ?? "").startsWith(prefix)) {
          blockIndex = i;
          break;
        }
      }
      entries.push({ title, blockIndex, source: "outline" });
    } catch {
      // 单个书签目标无法解析就跳过，不拖垮整份文档。
    }
  }
  return entries.length >= 2 ? entries : null;
}
