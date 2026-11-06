import { normalizeDocumentText } from "../documentEncoding";
import type {
  DocumentBlock,
  DocumentStructureEntry,
  DocumentWarning,
  ExtractedDocument,
} from "../documentText";
/**
 * DOCX 抽取（D-603）：`w:p` → 段落；修订删除与域代码不计入、修订插入计入；
 * 结构来自大纲级别（段落自身，或经 `basedOn` 链解析的样式），取「出现不少于 2 次的最小级别」作章级。
 * 页眉、页脚、脚注、尾注不抽取，存在文字时记 `footnotes_ignored`。
 */
import type { ZipArchiveReader } from "../zipArchiveReader";
import { unknownEntityCollector, xmlTokens } from "./xmlTokens";

interface StyleInfo {
  basedOn?: string;
  outline?: number;
  name?: string;
}

interface ParagraphState {
  text: string;
  styleId?: string;
  outline?: number;
  inPPr: boolean;
}

async function readXml(reader: ZipArchiveReader, name: string): Promise<string | null> {
  const exists = reader.entries().some((entry) => entry.name === name && !entry.isDirectory);
  if (!exists) return null;
  return (await reader.readEntry(name)).toString("utf8");
}

function numberAttr(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseStyles(xml: string): Map<string, StyleInfo> {
  const styles = new Map<string, StyleInfo>();
  let current: StyleInfo | null = null;
  for (const token of xmlTokens(xml)) {
    if (token.type === "start") {
      if (token.name === "w:style") {
        current = {};
        const id = token.attrs["w:styleId"];
        if (id !== undefined) styles.set(id, current);
        if (token.selfClosing) current = null;
      } else if (current) {
        const value = token.attrs["w:val"];
        if (token.name === "w:basedOn" && value !== undefined) current.basedOn = value;
        else if (token.name === "w:outlineLvl") {
          const level = numberAttr(value);
          if (level !== undefined) current.outline = level;
        } else if (token.name === "w:name" && value !== undefined) current.name = value;
      }
    } else if (token.type === "end" && token.name === "w:style") {
      current = null;
    }
  }
  return styles;
}

/** 沿 `basedOn` 链找样式的大纲级别（带环保护）；显式级别缺失时，内置「标题 N」样式名兜底。 */
function styleOutline(styles: Map<string, StyleInfo>, styleId: string): number | undefined {
  const visited = new Set<string>();
  let id: string | undefined = styleId;
  while (id !== undefined && !visited.has(id)) {
    visited.add(id);
    const style = styles.get(id);
    if (!style) break;
    if (style.outline !== undefined) return style.outline;
    id = style.basedOn;
  }
  for (const candidate of visited) {
    const style = styles.get(candidate);
    const label = (style?.name ?? candidate).toLowerCase().replace(/\s+/g, "");
    const match = /^heading([1-9])$/.exec(label);
    if (match?.[1]) return Number.parseInt(match[1], 10) - 1;
  }
  return undefined;
}

async function metadataOf(reader: ZipArchiveReader): Promise<ExtractedDocument["metadata"]> {
  const xml = await readXml(reader, "docProps/core.xml");
  if (!xml) return {};
  const metadata: ExtractedDocument["metadata"] = {};
  let field: "title" | "author" | null = null;
  for (const token of xmlTokens(xml)) {
    if (token.type === "start") {
      field = token.name === "dc:title" ? "title" : token.name === "dc:creator" ? "author" : null;
    } else if (token.type === "text" && field) {
      const value = token.text.trim();
      if (value) metadata[field] = value;
    } else if (token.type === "end") {
      field = null;
    }
  }
  return metadata;
}

/** 页眉 / 页脚 / 脚注 / 尾注里是否有实际文字；有则列出这些部件名。 */
async function ignoredPartsWithText(reader: ZipArchiveReader): Promise<string[]> {
  const parts: string[] = [];
  for (const entry of reader.entries()) {
    if (
      entry.isDirectory ||
      !/^word\/(?:footnotes|endnotes|header\d*|footer\d*)\.xml$/.test(entry.name)
    ) {
      continue;
    }
    const xml = await readXml(reader, entry.name);
    if (!xml) continue;
    let inText = false;
    for (const token of xmlTokens(xml)) {
      if (token.type === "start") inText = token.name === "w:t";
      else if (token.type === "end") inText = false;
      else if (inText && token.text.trim()) {
        parts.push(entry.name);
        break;
      }
    }
  }
  return parts;
}

export async function extractDocx(
  reader: ZipArchiveReader,
): Promise<Pick<ExtractedDocument, "blocks" | "structure" | "metadata" | "warnings">> {
  const documentXml = await readXml(reader, "word/document.xml");
  if (documentXml === null) throw new Error("docx_missing_document");
  const stylesXml = await readXml(reader, "word/styles.xml");
  const styles = stylesXml ? parseStyles(stylesXml) : new Map<string, StyleInfo>();

  const entities = unknownEntityCollector();
  const blocks: DocumentBlock[] = [];
  const stack: ParagraphState[] = [];
  let deletedDepth = 0;
  let inText = false;

  const finishParagraph = (paragraph: ParagraphState) => {
    const text = normalizeDocumentText(paragraph.text).trim();
    if (!text) return;
    const outline =
      paragraph.outline ??
      (paragraph.styleId !== undefined ? styleOutline(styles, paragraph.styleId) : undefined);
    if (outline !== undefined && outline >= 0 && outline <= 8) {
      blocks.push({ kind: "heading", level: outline + 1, text });
    } else {
      blocks.push({ kind: "paragraph", text });
    }
  };

  for (const token of xmlTokens(documentXml, entities.onUnknown)) {
    const paragraph = stack[stack.length - 1];
    if (token.type === "start") {
      switch (token.name) {
        case "w:p":
          if (!token.selfClosing) stack.push({ text: "", inPPr: false });
          break;
        case "w:pPr":
          if (paragraph && !token.selfClosing) paragraph.inPPr = true;
          break;
        case "w:pStyle":
          if (paragraph?.inPPr) paragraph.styleId = token.attrs["w:val"];
          break;
        case "w:outlineLvl":
          if (paragraph?.inPPr) {
            const level = numberAttr(token.attrs["w:val"]);
            if (level !== undefined) paragraph.outline = level;
          }
          break;
        case "w:del":
        case "w:moveFrom":
          // 自闭合的 w:del 是段落标记的删除记号，不包裹内容。
          if (!token.selfClosing) deletedDepth += 1;
          break;
        case "w:t":
          inText = !token.selfClosing;
          break;
        case "w:tab":
          if (paragraph && !paragraph.inPPr && deletedDepth === 0) paragraph.text += "\t";
          break;
        case "w:br":
        case "w:cr":
          if (paragraph && !paragraph.inPPr && deletedDepth === 0) paragraph.text += "\n";
          break;
        default:
          break;
      }
    } else if (token.type === "end") {
      switch (token.name) {
        case "w:p": {
          const finished = stack.pop();
          if (finished) finishParagraph(finished);
          break;
        }
        case "w:pPr":
          if (paragraph) paragraph.inPPr = false;
          break;
        case "w:del":
        case "w:moveFrom":
          deletedDepth = Math.max(0, deletedDepth - 1);
          break;
        case "w:t":
          inText = false;
          break;
        default:
          break;
      }
    } else if (inText && paragraph && deletedDepth === 0) {
      paragraph.text += token.text;
    }
  }

  // 章级 = 出现不少于 2 次的最小标题级别；没有这样的级别就不给结构。
  const counts = new Map<number, number>();
  for (const block of blocks) {
    if (block.kind === "heading" && block.level !== undefined) {
      counts.set(block.level, (counts.get(block.level) ?? 0) + 1);
    }
  }
  const chapterLevel = [...counts.entries()]
    .filter(([, count]) => count >= 2)
    .map(([level]) => level)
    .sort((a, b) => a - b)[0];
  const structure: DocumentStructureEntry[] | null =
    chapterLevel === undefined
      ? null
      : blocks.flatMap((block, blockIndex) =>
          block.kind === "heading" && block.level === chapterLevel
            ? [{ title: block.text, blockIndex, source: "outline" as const }]
            : [],
        );

  const warnings: DocumentWarning[] = [];
  const entityWarning = entities.warning();
  if (entityWarning) warnings.push(entityWarning);
  const ignored = await ignoredPartsWithText(reader);
  if (ignored.length > 0) warnings.push({ code: "footnotes_ignored", detail: { parts: ignored } });

  return { blocks, structure, metadata: await metadataOf(reader), warnings };
}
