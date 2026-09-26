/**
 * 小说长文本生成的可单测片段：提示词里的长度指令、重写指令、风格包选择，以及从模型回复里
 * 取 JSON 的解析函数。真正的模型调用在 `workers.ts`。
 *
 * 边界：不发请求、不读库、不认 provider；输出上限恒为 `undefined`，见
 * {@link novelLongTextOutputTokenBudget} 的历史说明。
 * 单位：所有 `targetWords`/`maxChars` 都是字符数（`content.length` 口径，CJK 一字一字符）。
 */
import type { z } from "zod";

/** 去掉 markdown 代码围栏；模型常把 JSON 裹在围栏里返回。 */
const JSON_FENCE_RE = /```(?:json)?/g;

/**
 * 从模型回复里取 JSON 数组并按 schema 校验；`label` 只用于错误信息（如 `chapter outline`）。
 * 取第一个 `[` 到最后一个 `]`，前后允许有解释性文字或代码围栏。
 *
 * @throws {Error} 取不到 JSON、语法错误或 schema 不匹配时；schema 不匹配的消息会列出 zod 字段路径。
 */
export function parseJsonArrayWithSchema<T>(text: string, schema: z.ZodType<T>, label: string): T {
  const parsed = parseJsonSlice(text, "[", "]", label);
  return parseWithSchema(parsed, schema, label);
}

/**
 * 从模型回复里取 JSON 对象并按 schema 校验；取第一个 `{` 到最后一个 `}`。
 *
 * @throws {Error} 取不到 JSON、语法错误或 schema 不匹配时。
 */
export function parseJsonObjectWithSchema<T>(text: string, schema: z.ZodType<T>, label: string): T {
  const parsed = parseJsonSlice(text, "{", "}", label);
  return parseWithSchema(parsed, schema, label);
}

/**
 * 拼「本章写多长」的指令：目标字数由调用方按大纲给出，允许范围是目标的 ±12%
 * （见 {@link targetWordRange}），并要求写完本章立即停笔，不要续写下一章或输出自检说明。
 */
export function buildChapterLengthInstruction(targetWords: number): string {
  const { min, max } = targetWordRange(targetWords);
  return [
    `请写出本章正文，目标 ${targetWords} 字，允许范围 ${min}-${max} 字；不要明显超出或短于该范围。`,
    "只写这一章，完成本章最后一段后立即停止；不要继续写下一章、不要复述大纲、不要输出思考过程或自检说明。",
  ].join("\n");
}

/** 按同一 ±12% 口径判断正文是否落在允许范围外；空正文算过短。 */
export function isChapterLengthOutsideTarget(content: string, targetWords: number): boolean {
  const { min, max } = targetWordRange(targetWords);
  return content.length < min || content.length > max;
}

/**
 * 拼重写指令：告诉模型上一版的实际字数与目标区间，要求在保持情节、连续性、设定不变的前提下
 * 重写，并且只输出正文。`content.length` 进提示词是为了让模型知道差多少。
 */
export function buildChapterRewriteInstruction(content: string, targetWords: number): string {
  const { min, max } = targetWordRange(targetWords);
  return [
    `上一版正文长度为 ${content.length} 字，不符合目标 ${targetWords} 字（允许范围 ${min}-${max} 字）。`,
    "请在不改变本章关键情节、连续性和设定的前提下重写本章正文，使长度落入允许范围。",
    "只输出重写后的本章正文；不要解释、不要继续写下一章、不要输出思考过程。",
  ].join("\n");
}

/**
 * 章节正文的单次输出 token 上限。恒为 `undefined`：2026-07-02 起不再给小说长文本任务设局部
 * 上限，由文本生成的整包策略决定；函数保留是为了调用点与回归测试的签名稳定。
 *
 * 参数刻意不用（`void targetWords`）；见 docs/fixlog/20260702-故事圣经生成局部上限与视觉包膨胀.md。
 */
export function chapterOutputTokenBudget(targetWords: number): number | undefined {
  void targetWords;
  return undefined;
}

/**
 * 重写时塞回提示词的上一版正文节选：太长就保留头 65%、尾 35%，中间用一行说明替代，
 * 让模型看到开头的设定与结尾的状态，而不是让一段跑偏的稿子占满上下文。
 *
 * 上限 `maxChars` 取目标字数的 1.8 倍并夹在 2400-8000 字符之间；`targetWords` 非有限数或
 * 非正数时按 2000 字算。省略提示明确写「重写而不是续写」，防止模型顺着节选往下写。
 */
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

/**
 * 小说长文本任务的输出 token 上限。恒为 `undefined`，与 {@link chapterOutputTokenBudget} 同一
 * 历史决策：长文本任务不设局部上限。保留函数供三个预算入口复用。
 */
export function novelLongTextOutputTokenBudget(sizeHint: number): number | undefined {
  void sizeHint;
  return undefined;
}

/**
 * 叙事类生成任务注入的风格 id：`genre-<题材>`（下划线转连字符）+ 遗留的小说风格 id。
 *
 * 只注入叙事题材包，不注入 `style-*` 视觉风格包——视觉包会把长文本生成推向画面描述。
 * `genre` 为空时只留遗留项。见 docs/fixlog/20260702-故事圣经生成局部上限与视觉包膨胀.md。
 */
export function novelNarrativePromptStyleIds(
  genre: string | undefined | null,
  legacyNovelStyleId = "",
): string[] {
  return [genre ? `genre-${genre.replaceAll("_", "-")}` : "", legacyNovelStyleId].filter(Boolean);
}

/** 故事圣经的输出上限；转调 {@link novelLongTextOutputTokenBudget}，当前恒为 `undefined`。 */
export function storyBibleOutputTokenBudget(targetChapters: number): number | undefined {
  return novelLongTextOutputTokenBudget(targetChapters);
}

/** 分章大纲的输出上限；`chapterCount` 只是尺寸提示，当前恒为 `undefined`。 */
export function chapterOutlineOutputTokenBudget(chapterCount: number): number | undefined {
  return novelLongTextOutputTokenBudget(chapterCount);
}

/** 章节记忆增量的输出上限；当前恒为 `undefined`。 */
export function memoryDeltaOutputTokenBudget(): number | undefined {
  return novelLongTextOutputTokenBudget(1);
}

/**
 * 目标字数的允许区间：±12%（四舍五入）。目标非有限数或非正数时按 2000 字算，
 * 避免出现 0-0 这种无法执行的区间。
 */
function targetWordRange(targetWords: number): { min: number; max: number } {
  const target = Number.isFinite(targetWords) && targetWords > 0 ? Math.round(targetWords) : 2000;
  return { min: Math.round(target * 0.88), max: Math.round(target * 1.12) };
}

/**
 * 去围栏、取首尾括号之间的子串并 `JSON.parse`。
 *
 * @throws {Error} 找不到括号时提示回复里没有 JSON 数组/对象；语法错误时附 JSON.parse 的消息。
 */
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

/** 按 schema 校验；失败抛错并列出全部 zod 问题的字段路径，供日志定位。 */
function parseWithSchema<T>(value: unknown, schema: z.ZodType<T>, label: string): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues
    .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
    .join("; ");
  throw new Error(`${label} schema mismatch: ${issues}`);
}
