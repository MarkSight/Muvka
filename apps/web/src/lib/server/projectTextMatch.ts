/**
 * 术语替换的匹配语义：纯函数，不读库、不写库。搜索读模型与替换命令用同一份实现，
 * 预览看到的匹配和应用时重算的匹配因此一致。
 *
 * 字面量匹配（v1 不支持用户正则）；`@[asset|chapter|workspace:…]` 引用 token 整体受保护——
 * 引用按 id 跟随改名，不做文本替换；匹配从左到右、互不重叠；索引按原文 UTF-16 下标计。
 */

export interface TermMatchOptions {
  caseSensitive: boolean;
  wholeWord: boolean;
}

export interface TermMatch {
  /** 同一字段内按出现顺序从 0 起的序号，替换时用它选择子集。 */
  index: number;
  start: number;
  end: number;
  /** 匹配前后各 40 个字符（按码点计，不拆代理对）。 */
  before: string;
  after: string;
}

const CONTEXT_CHARS = 40;
const PROTECTED_TOKEN = /@\[(?:asset|chapter|workspace):[^\]]*\]/g;
const REGEX_META = /[.*+?^${}()|[\]\\]/g;
/** 整词开关只对首尾都是拉丁字母 / 数字 / 下划线的词生效；首尾含中日韩字符时忽略。 */
const LATIN_WORD_EDGE = /^[\p{Script=Latin}\p{N}_]$/u;

function protectedRanges(value: string): Array<[number, number]> {
  return [...value.matchAll(PROTECTED_TOKEN)].map((match) => [
    match.index ?? 0,
    (match.index ?? 0) + match[0].length,
  ]);
}

function contextBefore(value: string, start: number): string {
  // 多取一倍的 UTF-16 单元再按码点截，保证 40 个码点够用且不会把代理对切开
  const window = value.slice(Math.max(0, start - CONTEXT_CHARS * 2), start);
  return Array.from(window).slice(-CONTEXT_CHARS).join("");
}

function contextAfter(value: string, end: number): string {
  return Array.from(value.slice(end, end + CONTEXT_CHARS * 2))
    .slice(0, CONTEXT_CHARS)
    .join("");
}

function wholeWordApplies(term: string): boolean {
  const chars = Array.from(term);
  const first = chars[0];
  const last = chars[chars.length - 1];
  return (
    first !== undefined &&
    last !== undefined &&
    LATIN_WORD_EDGE.test(first) &&
    LATIN_WORD_EDGE.test(last)
  );
}

/** 在 `value` 中找 `term` 的全部匹配；空术语返回空数组。 */
export function findTermMatches(
  value: string,
  term: string,
  options: TermMatchOptions,
): TermMatch[] {
  if (term.length === 0 || value.length === 0) return [];
  const body = term.replace(REGEX_META, "\\$&");
  const pattern =
    options.wholeWord && wholeWordApplies(term)
      ? `(?<![\\p{L}\\p{N}_])${body}(?![\\p{L}\\p{N}_])`
      : body;
  const regex = new RegExp(pattern, options.caseSensitive ? "gu" : "giu");
  const guards = protectedRanges(value);
  const matches: TermMatch[] = [];
  for (const found of value.matchAll(regex)) {
    const start = found.index ?? 0;
    const end = start + found[0].length;
    if (guards.some(([from, to]) => start < to && end > from)) continue;
    matches.push({
      index: matches.length,
      start,
      end,
      before: contextBefore(value, start),
      after: contextAfter(value, end),
    });
  }
  return matches;
}

/** 按 `selected`（匹配序号集合或全部）把匹配替换为 `replacement`；替换文本按字面量插入，不解释 `$`。 */
export function applyTermReplacement(
  value: string,
  matches: readonly TermMatch[],
  selected: ReadonlySet<number> | "all",
  replacement: string,
): string {
  let out = "";
  let cursor = 0;
  for (const match of matches) {
    if (selected !== "all" && !selected.has(match.index)) continue;
    out += value.slice(cursor, match.start) + replacement;
    cursor = match.end;
  }
  return out + value.slice(cursor);
}

/**
 * 查找与替换文本完全相同才算空操作（`replace_noop`）。大小写不敏感时 `ai → AI` 仍会改写
 * 已有的 `Ai`，不能按忽略大小写判等。
 */
export function isNoopReplacement(find: string, replace: string): boolean {
  return find === replace;
}
