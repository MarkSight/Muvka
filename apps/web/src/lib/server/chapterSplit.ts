/**
 * Heuristic chapter splitter for imported novels. Recognizes common Chinese
 * ("第十二章 标题"), Japanese ("第12話"), and English ("Chapter 12: Title")
 * headings; falls back to one chapter per ~3000 words when none are found.
 */

export interface SplitChapter {
  title: string;
  content: string;
}

const HEADING =
  /^\s*(第\s*[0-9一二三四五六七八九十百千万零〇两]+\s*[章回话話节節卷]\s*[^\n]{0,40}|chapter\s+\d+[^\n]{0,60}|prologue[^\n]{0,40}|epilogue[^\n]{0,40})\s*$/gim;

export function splitChapters(text: string): SplitChapter[] {
  const normalized = text.replace(/\r\n?/g, "\n");
  const matches = [...normalized.matchAll(HEADING)];

  if (matches.length >= 2) {
    const chapters: SplitChapter[] = [];
    for (let i = 0; i < matches.length; i++) {
      const match = matches[i];
      if (!match || match.index === undefined) continue;
      const start = match.index + match[0].length;
      const end =
        i + 1 < matches.length ? (matches[i + 1]?.index ?? normalized.length) : normalized.length;
      const content = normalized.slice(start, end).trim();
      if (content.length === 0) continue;
      chapters.push({ title: match[0].trim(), content });
    }
    if (chapters.length > 0) return chapters;
  }

  // Fallback: fixed-size chunks on paragraph boundaries.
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
    if (size >= 3000) flush();
  }
  flush();
  return chapters;
}
