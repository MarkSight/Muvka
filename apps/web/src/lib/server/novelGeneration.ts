import type { z } from "zod";

const JSON_FENCE_RE = /```(?:json)?/g;

export function parseJsonArrayWithSchema<T>(text: string, schema: z.ZodType<T>, label: string): T {
  const parsed = parseJsonSlice(text, "[", "]", label);
  return parseWithSchema(parsed, schema, label);
}

export function parseJsonObjectWithSchema<T>(text: string, schema: z.ZodType<T>, label: string): T {
  const parsed = parseJsonSlice(text, "{", "}", label);
  return parseWithSchema(parsed, schema, label);
}

export function buildChapterLengthInstruction(targetWords: number): string {
  const { min, max } = targetWordRange(targetWords);
  return [
    `请写出本章正文，目标 ${targetWords} 字，允许范围 ${min}-${max} 字；不要明显超出或短于该范围。`,
    "只写这一章，完成本章最后一段后立即停止；不要继续写下一章、不要复述大纲、不要输出思考过程或自检说明。",
  ].join("\n");
}

export function isChapterLengthOutsideTarget(content: string, targetWords: number): boolean {
  const { min, max } = targetWordRange(targetWords);
  return content.length < min || content.length > max;
}

export function buildChapterRewriteInstruction(content: string, targetWords: number): string {
  const { min, max } = targetWordRange(targetWords);
  return [
    `上一版正文长度为 ${content.length} 字，不符合目标 ${targetWords} 字（允许范围 ${min}-${max} 字）。`,
    "请在不改变本章关键情节、连续性和设定的前提下重写本章正文，使长度落入允许范围。",
    "只输出重写后的本章正文；不要解释、不要继续写下一章、不要输出思考过程。",
  ].join("\n");
}

export function chapterOutputTokenBudget(targetWords: number): number | undefined {
  void targetWords;
  return undefined;
}

export function chapterRewriteSourceExcerpt(content: string, targetWords: number): string {
  const target = Number.isFinite(targetWords) && targetWords > 0 ? Math.round(targetWords) : 2000;
  const maxChars = Math.max(2400, Math.min(8000, Math.ceil(target * 1.8)));
  if (content.length <= maxChars) return content;
  const headChars = Math.floor(maxChars * 0.65);
  const tailChars = maxChars - headChars;
  return [
    content.slice(0, headChars),
    `[...上一版正文过长，中间 ${content.length - maxChars} 字已省略，请依据本章任务重写而不是续写...]`,
    content.slice(-tailChars),
  ].join("\n\n");
}

export function novelLongTextOutputTokenBudget(sizeHint: number): number | undefined {
  void sizeHint;
  return undefined;
}

export function novelNarrativePromptStyleIds(
  genre: string | undefined | null,
  legacyNovelStyleId = "",
): string[] {
  return [genre ? `genre-${genre.replaceAll("_", "-")}` : "", legacyNovelStyleId].filter(Boolean);
}

export function storyBibleOutputTokenBudget(targetChapters: number): number | undefined {
  return novelLongTextOutputTokenBudget(targetChapters);
}

export function chapterOutlineOutputTokenBudget(chapterCount: number): number | undefined {
  return novelLongTextOutputTokenBudget(chapterCount);
}

export function memoryDeltaOutputTokenBudget(): number | undefined {
  return novelLongTextOutputTokenBudget(1);
}

function targetWordRange(targetWords: number): { min: number; max: number } {
  const target = Number.isFinite(targetWords) && targetWords > 0 ? Math.round(targetWords) : 2000;
  return { min: Math.round(target * 0.88), max: Math.round(target * 1.12) };
}

function parseJsonSlice(text: string, open: string, close: string, label: string): unknown {
  const cleaned = text.replace(JSON_FENCE_RE, "").trim();
  const start = cleaned.indexOf(open);
  const end = cleaned.lastIndexOf(close);
  if (start === -1 || end <= start) {
    throw new Error(`${label} response contained no JSON ${open === "[" ? "array" : "object"}`);
  }
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch (err) {
    throw new Error(
      `${label} JSON parse failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function parseWithSchema<T>(value: unknown, schema: z.ZodType<T>, label: string): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues
    .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
    .join("; ");
  throw new Error(`${label} schema mismatch: ${issues}`);
}
