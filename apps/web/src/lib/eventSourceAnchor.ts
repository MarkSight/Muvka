/**
 * 章节事件「原文锚点」的校验：判断事件记录里的字符区间在章节正文改过之后是否还成立。
 *
 * 背景：事件行存的是提取当时的区间与引文，正文会被继续编辑，所以跳转前要先看锚点还在不在。
 * 数据通道：`chapter_events` 的 source 字段 → 本模块 → 事件列表的「跳到原文」按钮。
 * 边界：只判断与给建议，不改数据、不写库。用不用建议区间由调用方决定
 * （`app/p/[projectId]/novel/page.tsx` 只在唯一匹配时采纳）。
 * 不变量：区间一律按字符下标、左闭右开 `[start, end)`；判定为 valid 必须同时满足下标合法
 * 且切片与引文逐字相等。
 */

/** 事件里保存的原文锚点；下标是章节正文的字符下标，左闭右开。 */
export type SourceAnchor = {
  sourceStart: number;
  sourceEnd: number;
  sourceQuote: string;
};

/** 锚点判定结果；三态互斥。 */
export type SourceAnchorEvaluation =
  | { status: "missing" }
  | { status: "valid"; start: number; end: number }
  /** `matches` 是引文在正文里的出现次数；只有恰好一次时给 `suggestion`。 */
  | { status: "stale"; matches: number; suggestion?: { start: number; end: number } };

/**
 * 校验一个锚点相对当前正文的位置。
 *
 * 返回 `missing` 表示根本没有锚点（老事件没存），`valid` 表示原区间仍然逐字命中，
 * `stale` 表示正文已经改动——调用方可用 `suggestion`（唯一匹配时给出）重置跳转目标，
 * 多个匹配或零匹配时只能提示用户自己找。
 * 空引文不会去搜（搜了会匹配满篇），直接落到 `matches: 0`。
 */
export function evaluateSourceAnchor(
  chapterContent: string,
  anchor: SourceAnchor | null | undefined,
): SourceAnchorEvaluation {
  if (!anchor) return { status: "missing" };
  if (
    anchor.sourceStart >= 0 &&
    anchor.sourceEnd > anchor.sourceStart &&
    chapterContent.slice(anchor.sourceStart, anchor.sourceEnd) === anchor.sourceQuote
  ) {
    return { status: "valid", start: anchor.sourceStart, end: anchor.sourceEnd };
  }

  const matches: number[] = [];
  if (anchor.sourceQuote.length > 0) {
    let from = 0;
    // 逐字符推进（index + 1）而不是跳过整个引文，重叠出现也要各算一次。
    while (from <= chapterContent.length - anchor.sourceQuote.length) {
      const index = chapterContent.indexOf(anchor.sourceQuote, from);
      if (index < 0) break;
      matches.push(index);
      from = index + 1;
    }
  }
  const onlyMatch = matches.length === 1 ? matches[0] : undefined;
  return {
    status: "stale",
    matches: matches.length,
    ...(onlyMatch === undefined
      ? {}
      : { suggestion: { start: onlyMatch, end: onlyMatch + anchor.sourceQuote.length } }),
  };
}
