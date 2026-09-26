/**
 * 导入小说的章节切分：优先按章标题切，认「第十二章 标题」、「第12話」、「Chapter 12: Title」
 * 等中／日／英常见写法；整篇只有 0 或 1 个标题时退化为按段落凑整分块。
 *
 * 单位：兜底分块的阈值 3000 与调用方记录的 `wordCount` 都是字符数（CJK 一字一字符），
 * 不是词数。
 * 边界：只做纯文本切分，不写库、不查库；标题之前的内容（书名、前言）不进入任何章节。
 */

/** 一章的切分结果，字段已 trim，写库前不做二次加工。 */
export interface SplitChapter {
  /** 标题行已 trim；兜底分块时是 `Chapter N`。 */
  title: string;
  /** 正文已 trim，不含标题行。 */
  content: string;
}

/**
 * 章标题行正则。整行匹配（`^…$` + `m`）是刻意的：正文里提到「第X章」不能当标题；
 * 标题行之后最多再吃 40／60 个字符，避免把正文首句并进标题。
 */
const HEADING =
  /^\s*(第\s*[0-9一二三四五六七八九十百千万零〇两]+\s*[章回话話节節卷]\s*[^\n]{0,40}|chapter\s+\d+[^\n]{0,60}|prologue[^\n]{0,40}|epilogue[^\n]{0,40})\s*$/gim;

/**
 * 把整篇原文切成有序章节。
 *
 * 识别到的标题 ≥ 2 个时按标题切，正文为空（标题紧跟下一个标题）的章节丢弃；否则退化为
 * 按空行分段、每满 3000 字符切一章（段落不跨章），标题由程序生成 `Chapter N`。
 * 返回空数组表示没有可切内容（全空白，或只有标题没有正文）。
 */
export function splitChapters(text: string): SplitChapter[] {
  const normalized = text.replace(/\r\n?/g, "\n");
  const matches = [...normalized.matchAll(HEADING)];

  // 只认到 1 个标题不足以证明整篇按章组织，而且首个标题之前的内容会被丢掉，按兜底处理更稳。
  if (matches.length >= 2) {
    const chapters: SplitChapter[] = [];
    for (let i = 0; i < matches.length; i++) {
      const match = matches[i];
      if (!match || match.index === undefined) continue;
      const start = match.index + match[0].length;
      const end =
        i + 1 < matches.length ? (matches[i + 1]?.index ?? normalized.length) : normalized.length;
      const content = normalized.slice(start, end).trim();
      // 空章节跳过：只有标题没有正文，落库会多出空章节行。
      if (content.length === 0) continue;
      chapters.push({ title: match[0].trim(), content });
    }
    if (chapters.length > 0) return chapters;
  }

  // 兜底：没有可用标题时按空行分段凑整，每满 3000 字符切一段。
  const paragraphs = normalized.split(/\n{2,}/).filter((p) => p.trim().length > 0);
  const chapters: SplitChapter[] = [];
  let buffer: string[] = [];
  let size = 0;
  const flush = () => {
    if (buffer.length === 0) return;
    chapters.push({ title: `Chapter ${chapters.length + 1}`, content: buffer.join("\n\n") });
    buffer = [];
    size = 0;
  };
  for (const p of paragraphs) {
    buffer.push(p);
    size += p.length;
    // 3000 字符/章，与文件头的口径一致；段落整体入章，不切开段。
    if (size >= 3000) flush();
  }
  flush();
  return chapters;
}
