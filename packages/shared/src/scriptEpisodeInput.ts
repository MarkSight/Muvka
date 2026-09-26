/**
 * 把工具调用和聊天捕获的分集输入归一为持久化所需的名称、集数与正文。
 * 标签内容优先拆出标题与正文，保留结构化对象供下游继续处理。
 */
import { parseEpisodeNumber, parseScriptItems } from "./tagged.js";

/** 已归一化的分集写入字段；无法可靠解析的集数保持为 `undefined`。 */
export interface NormalizedScriptEpisodeInput {
  /** 标题；三级回退后仍为空时是空串，不代表解析失败。 */
  name: string;
  /** 集数；`undefined` 表示输入里没有任何可信来源，由写入方决定新集编号。 */
  episode: number | undefined;
  /** 正文；没有标签正文时用原始 `content`。 */
  content: string;
  /** 结构化数据；`undefined` 表示输入没有可用的对象（不是空对象）。 */
  structured: Record<string, unknown> | undefined;
}

/**
 * 归一化工具调用与标签捕获的分集写入。显式字段优先，其次取标签属性或正文标题。
 *
 * 取值优先级：`name` 为显式 `name` → 标签属性 `name` → 正文第一条非空行；
 * `episode` 为显式 `episode` → 标签属性 `episode` → 名称里的 EP/第 N 集 → 正文里的编号。
 * 只做归一，不校验 schema：调用方拿到结果后仍需走写入 owner 的校验。
 */
export function normalizeScriptEpisodeInput(
  data: Record<string, unknown>,
): NormalizedScriptEpisodeInput {
  const rawName = data.name !== undefined ? String(data.name).trim() : "";
  const rawContent = data.content !== undefined ? String(data.content).trim() : "";
  const taggedItem = parseScriptItems(rawContent)[0];
  const content = taggedItem?.content.trim() ?? rawContent;
  const name = rawName || taggedItem?.name.trim() || firstHeading(content);
  const episode =
    positiveInteger(data.episode) ??
    taggedItem?.episode ??
    parseEpisodeNumber(name) ??
    parseEpisodeNumber(content) ??
    undefined;

  return {
    name,
    episode,
    content,
    structured:
      data.structured && typeof data.structured === "object"
        ? (data.structured as Record<string, unknown>)
        : undefined,
  };
}

/** 只接受正整数集数；空值、零、小数和非数字都视为未提供。 */
function positiveInteger(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : undefined;
}

/** 返回正文第一条非空行作为标题，去掉其开头的 Markdown 标题符号。 */
function firstHeading(content: string): string {
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    return trimmed.replace(/^#+\s*/, "");
  }
  return "";
}
