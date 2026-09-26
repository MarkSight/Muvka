/**
 * 流式生成的目标区间解析与合并：算清缓冲区文本该贴到草稿的哪一段，以及会不会盖掉用户编辑。
 *
 * 消费方语义（D-023）：这里只处理「已到达的缓冲区文本怎么落到草稿上」；事件顺序、断线重连与服务端
 * 重放由 `lib/client/generationStream.tsx` 负责，生成结果落库后数据库才是事实来源，本模块的合并结果
 * 只是实时预览。`overwritten` 是提示信号，不阻断合并（调用方决定是否提示用户）。
 * 纯函数模块：无 React、无副作用，用例见 `markdownEditorStreamingRegion.test.ts`。
 */

/** 目标区间，单位是字符下标，左闭右开（与 `String.prototype.slice` 一致），基准是流开始时的文档。 */
export type StreamingTargetRange = { start: number; end: number };
/** `whole` = 整篇被生成结果替换（此时编辑器只读）；对象形式 = 只替换这一段。 */
export type StreamingRegion = "whole" | StreamingTargetRange;

/**
 * 把请求的目标区间解析成实际要写入的区间。
 *
 * 没有目标、或目标已覆盖整篇（如 `[-10, 120]` 对长度 100 的文档）时返回 `whole`——
 * 与旧的全篇流式行为一致。其余情况把端点夹进 `[0, documentLength]`，并保证 `end >= start`。
 */
export function resolveStreamingRegion(
  documentLength: number,
  targetRange?: StreamingTargetRange,
): StreamingRegion {
  if (!targetRange) return "whole";
  if (targetRange.start <= 0 && targetRange.end >= documentLength) return "whole";

  return {
    start: Math.max(0, Math.min(documentLength, targetRange.start)),
    end: Math.max(0, Math.min(documentLength, Math.max(targetRange.start, targetRange.end))),
  };
}

/**
 * 把流式文本合并进目标区间，区间之外的用户编辑保留。
 *
 * 做法是区间级比对，不是通用的三方文本合并：先在用户草稿里按原文区间内容定位（`indexOf`），
 * 定位不到（区间内容被改过、或原文区间为空）就退回原始下标。随后比较区间本身与左右各一个字符，
 * 任一处与基准不同即视为流式写入会盖掉用户编辑，返回 `overwritten: true`。
 * 比较相邻字符是因为用户可能刚好在区间边界上插入内容，这同样会被覆盖。
 */
export function mergeStreamedRegion(
  baseDraft: string,
  region: StreamingRegion,
  streamedText: string,
  userEditedDraft: string,
): { merged: string; overwritten: boolean } {
  if (region === "whole") return { merged: streamedText, overwritten: false };

  const baseStart = Math.max(0, Math.min(baseDraft.length, region.start));
  const baseEnd = Math.max(baseStart, Math.min(baseDraft.length, region.end));

  const baseRegion = baseDraft.slice(baseStart, baseEnd);
  // 原文区间为空时无法定位，`indexOf("")` 也会返回 0，所以显式跳过、直接用原始下标。
  const regionCandidate = baseRegion ? userEditedDraft.indexOf(baseRegion) : -1;
  const start =
    regionCandidate >= 0
      ? regionCandidate
      : Math.max(0, Math.min(userEditedDraft.length, region.start));
  const end =
    regionCandidate >= 0
      ? start + baseRegion.length
      : Math.max(start, Math.min(userEditedDraft.length, region.end));
  const editedRegion = userEditedDraft.slice(start, end);
  const adjacentStart = Math.max(0, baseStart - 1);
  const adjacentEnd = Math.min(baseDraft.length, baseEnd + 1);
  const editedAdjacent = userEditedDraft.slice(
    Math.max(0, start - 1),
    Math.min(userEditedDraft.length, end + 1),
  );
  const baseAdjacent = baseDraft.slice(adjacentStart, adjacentEnd);
  const overwritten = editedRegion !== baseRegion || editedAdjacent !== baseAdjacent;

  return {
    merged: `${userEditedDraft.slice(0, start)}${streamedText}${userEditedDraft.slice(end)}`,
    overwritten,
  };
}
