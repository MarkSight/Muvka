/**
 * 负向提示词的文本分段协议，不扩展现有数据结构。
 *
 * 正向正文与负向提示词共用一个自由文本字段，固定尾部标记供 worker 和界面拆分，避免新增数据库列。
 * 标记出现在正文时会转义，避免把用户文本误判为分界符；做法与 `assetMentions.ts` 一致。
 */

const SEPARATOR = "\n---negative---\n";
const SEPARATOR_MARKER = "---negative---";
const ESCAPED_MARKER = "---neg\\ative---";

/** 转义用户正文中的分隔标记，避免拆分时把正文误认为负向段起点。 */
function escapeNegative(text: string): string {
  if (!text.includes(SEPARATOR_MARKER)) return text;
  return text.split(SEPARATOR_MARKER).join(ESCAPED_MARKER);
}

/** 只还原负向段中的转义标记，保留正向正文的字面内容。 */
function unescapeNegative(text: string): string {
  if (!text.includes(ESCAPED_MARKER)) return text;
  return text.split(ESCAPED_MARKER).join(SEPARATOR_MARKER);
}

/** 拆出尾部负向提示词；没有分隔符时将全部内容视为正向正文。 */
export function splitNegativeSegment(text: string): { main: string; negative: string } {
  if (!text) return { main: "", negative: "" };
  const idx = text.indexOf(SEPARATOR);
  if (idx < 0) return { main: text, negative: "" };
  const main = text.slice(0, idx);
  const negative = text.slice(idx + SEPARATOR.length);
  return { main, negative: unescapeNegative(negative) };
}

/** 按持久化协议合并两段文本；空白负向内容不写入分隔块。 */
export function joinNegativeSegment(main: string, negative: string): string {
  const trimmedMain = main ?? "";
  const trimmedNegative = (negative ?? "").trim();
  if (!trimmedNegative) return trimmedMain;
  return `${trimmedMain}${SEPARATOR}${escapeNegative(trimmedNegative)}`;
}
