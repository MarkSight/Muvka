import type { ManuscriptSegment } from "@muvka/shared";

type SegmentOrigin = ManuscriptSegment["origin"];
/**
 * 书稿分章 owner（书稿导入设计 D-604）：把抽取出的文档切成有序章节，供导入预览与确认导入使用。
 *
 * 数据通道：`extractDocumentText` 的结果 → 本模块 → 预览分章（`ManuscriptSegment`）。纯函数，
 * 不写库、不查库；同输入恒产同输出。
 * 策略优先级（确定性，首个产出至少两个非空章节的策略胜出）：
 *   结构（电子书目录 / 文档大纲）→ Markdown 标题（出现不少于两次的最小级别）→ 章标题正则 → 长度兜底。
 * 前置内容：第一个章节边界之前的非空内容不丢弃，产出 `front_matter` 段（默认不导入，预览可勾选）。
 * 字数口径：`charCount` 是 `content` 的字符数（CJK 一字一字符），与 `chapters.word_count` 一致。
 */
import {
  type DocumentBlock,
  DocumentTextError,
  type DocumentWarning,
  type ExtractedDocument,
} from "./documentText";

/** 章标题最长字符数；超出截断，避免把整段正文当标题。 */
const TITLE_MAX_CHARS = 200;
/** 长度兜底每章的字符数阈值：段落整体入章，凑满即切。 */
const FALLBACK_CHAPTER_CHARS = 3000;
/** 没有元数据标题时前置段的标题。 */
const FRONT_MATTER_TITLE = "Front matter";

/**
 * 章标题行正则。整行匹配（`^…$` + `m`）是刻意的：正文里提到「第X章」不能当标题；
 * 标题行之后最多再吃 40／60 个字符，避免把正文首句并进标题。
 */
const HEADING =
  /^\s*(第\s*[0-9一二三四五六七八九十百千万零〇两]+\s*[章回话話节節卷]\s*[^\n]{0,40}|chapter\s+\d+[^\n]{0,60}|prologue[^\n]{0,40}|epilogue[^\n]{0,40})\s*$/gim;

interface Cut {
  /** 展示标题，已 trim。 */
  title: string;
  /** 本章正文，已 trim，不含标题行。 */
  content: string;
}

/** 一个策略的产出：前置内容、各章与被丢弃的空章节数。 */
interface Attempt {
  origin: SegmentOrigin;
  front: string;
  chapters: Cut[];
  dropped: number;
}

function clampTitle(title: string): string {
  return title.trim().slice(0, TITLE_MAX_CHARS);
}

function joinBlocks(blocks: readonly DocumentBlock[]): string {
  return blocks
    .map((block) => block.text)
    .join("\n\n")
    .trim();
}

/** 按块下标边界切章：边界处若是标题块，它是标题行而不是正文。 */
function cutByBlockBoundaries(
  blocks: readonly DocumentBlock[],
  boundaries: readonly { title: string; blockIndex: number }[],
): { front: string; chapters: Cut[]; dropped: number } {
  const sorted = [...boundaries]
    .filter((entry) => entry.blockIndex >= 0 && entry.blockIndex < blocks.length)
    .sort((a, b) => a.blockIndex - b.blockIndex)
    .filter((entry, i, all) => i === 0 || entry.blockIndex !== all[i - 1]?.blockIndex);
  const first = sorted[0];
  if (!first) return { front: joinBlocks(blocks), chapters: [], dropped: 0 };
  const chapters: Cut[] = [];
  let dropped = 0;
  sorted.forEach((entry, i) => {
    const end = sorted[i + 1]?.blockIndex ?? blocks.length;
    const startBlock = blocks[entry.blockIndex];
    const from = startBlock?.kind === "heading" ? entry.blockIndex + 1 : entry.blockIndex;
    const content = joinBlocks(blocks.slice(from, end));
    if (!content) {
      dropped += 1;
      return;
    }
    chapters.push({ title: clampTitle(entry.title), content });
  });
  return { front: joinBlocks(blocks.slice(0, first.blockIndex)), chapters, dropped };
}

function byStructure(doc: ExtractedDocument): Attempt | null {
  const structure = doc.structure;
  if (!structure || structure.length === 0) return null;
  const cut = cutByBlockBoundaries(doc.blocks, structure);
  return { origin: structure[0]?.source ?? "outline", ...cut };
}

function byMarkdown(doc: ExtractedDocument): Attempt | null {
  const counts = new Map<number, number>();
  for (const block of doc.blocks) {
    if (block.kind === "heading" && block.level !== undefined) {
      counts.set(block.level, (counts.get(block.level) ?? 0) + 1);
    }
  }
  const level = [...counts.entries()]
    .filter(([, count]) => count >= 2)
    .map(([value]) => value)
    .sort((a, b) => a - b)[0];
  if (level === undefined) return null;
  const boundaries = doc.blocks.flatMap((block, blockIndex) =>
    block.kind === "heading" && block.level === level ? [{ title: block.text, blockIndex }] : [],
  );
  return { origin: "markdown", ...cutByBlockBoundaries(doc.blocks, boundaries) };
}

function byHeadingRegex(doc: ExtractedDocument): Attempt | null {
  const text = doc.text.replace(/\r\n?/g, "\n");
  const matches = [...text.matchAll(HEADING)];
  if (matches.length < 2) return null;
  const chapters: Cut[] = [];
  let dropped = 0;
  matches.forEach((match, i) => {
    const start = (match.index ?? 0) + match[0].length;
    const end = matches[i + 1]?.index ?? text.length;
    const content = text.slice(start, end).trim();
    if (!content) {
      dropped += 1;
      return;
    }
    chapters.push({ title: clampTitle(match[0]), content });
  });
  const front = text.slice(0, matches[0]?.index ?? 0).trim();
  return { origin: "heading", front, chapters, dropped };
}

/** 兜底：按段落凑满阈值切章，段落不跨章，标题由程序生成。 */
function byLength(doc: ExtractedDocument): Attempt {
  const paragraphs = doc.blocks.map((block) => block.text).filter((text) => text.trim() !== "");
  const chapters: Cut[] = [];
  let buffer: string[] = [];
  let size = 0;
  const flush = () => {
    if (buffer.length === 0) return;
    chapters.push({ title: `Chapter ${chapters.length + 1}`, content: buffer.join("\n\n").trim() });
    buffer = [];
    size = 0;
  };
  for (const paragraph of paragraphs) {
    buffer.push(paragraph);
    size += paragraph.length;
    if (size >= FALLBACK_CHAPTER_CHARS) flush();
  }
  flush();
  return { origin: "fallback", front: "", chapters, dropped: 0 };
}

/**
 * 把抽取出的文档切成有序章节。
 *
 * 返回的 `segments` 按文档顺序排列，`key` 为 `s<序号>`（含前置段）。被丢弃的空章节在 `warnings`
 * 里以 `empty_sections_dropped` 记数，抽取阶段的警告原样放在前面。没有任何非空内容时抛
 * `DocumentTextError("document_empty")`。
 */
export function segmentManuscript(doc: ExtractedDocument): {
  segments: ManuscriptSegment[];
  warnings: DocumentWarning[];
} {
  const attempts = [byStructure, byMarkdown, byHeadingRegex];
  let chosen: Attempt | null = null;
  let onlyEmptyBoundaries = false;
  for (const attempt of attempts) {
    const result = attempt(doc);
    if (result && result.chapters.length >= 2) {
      chosen = result;
      break;
    }
    // 识别出多个边界却一章正文都没有、边界前也没有内容：整篇只有标题，不退到长度兜底把标题当正文。
    if (result && result.chapters.length === 0 && result.dropped >= 2 && result.front === "") {
      onlyEmptyBoundaries = true;
    }
  }
  if (!chosen && onlyEmptyBoundaries) throw new DocumentTextError("document_empty");
  chosen ??= byLength(doc);
  if (chosen.chapters.length === 0) throw new DocumentTextError("document_empty");

  const segments: ManuscriptSegment[] = [];
  const push = (role: ManuscriptSegment["role"], title: string, content: string) => {
    segments.push({
      key: `s${segments.length}`,
      role,
      title,
      content,
      charCount: content.length,
      origin: chosen.origin,
    });
  };
  if (chosen.front) {
    push("front_matter", clampTitle(doc.metadata.title ?? "") || FRONT_MATTER_TITLE, chosen.front);
  }
  for (const chapter of chosen.chapters) push("chapter", chapter.title, chapter.content);

  const warnings: DocumentWarning[] = [...doc.warnings];
  if (chosen.dropped > 0) {
    warnings.push({ code: "empty_sections_dropped", detail: { count: chosen.dropped } });
  }
  return { segments, warnings };
}
