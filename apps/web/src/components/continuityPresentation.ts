/**
 * 连续性审计结果的展示层映射：分组与标签解析。纯函数，无请求、无 React 状态。
 *
 * 边界：审计的判定、排序与 remediation 文案都由服务端给出（见 ContinuityPanel 的数据通道）；
 * 这里只做「入参 → 视图」的整理，不改内容、不重排。
 */

import type { Dict } from "@/lib/i18n/dictionaries";

/** 展示所需的最小 finding 形状；`status` 放宽为 string，以便直接接收接口返回的枚举值。 */
export type Finding = {
  code: string;
  status: string;
  shotId?: string;
  trackId?: string;
  reason: string;
  remediation: string;
};

/**
 * 按 `code:status` 把发现合成组，组顺序是首次出现的顺序（Map 的插入序），组内保持原顺序。
 *
 * 不排序、也不去重：同一组里的每条发现都要在明细里逐条交代清楚。
 */
export function groupContinuityFindings<T extends Finding>(
  items: readonly T[],
): { key: string; item: T; items: T[] }[] {
  const groups = new Map<string, { key: string; item: T; items: T[] }>();
  for (const item of items) {
    const key = `${item.code}:${item.status}`;
    const group = groups.get(key);
    if (group) group.items.push(item);
    else groups.set(key, { key, item, items: [item] });
  }
  return [...groups.values()];
}

/**
 * 把 finding code 翻成界面文案：字典里有 `ui_<code>` 就用它，没有则回落到通用未知文案。
 *
 * 不做插值、不拼接原因；服务端新增 code 时界面不会空白。
 */
export function continuityFindingLabel(t: Dict, code: string): string {
  return (t as Record<string, string>)[`ui_${code}`] ?? t.uiContinuityUnknown;
}
