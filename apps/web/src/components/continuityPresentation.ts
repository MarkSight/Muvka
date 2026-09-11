import type { Dict } from "@/lib/i18n/dictionaries";

export type Finding = {
  code: string;
  status: string;
  shotId?: string;
  trackId?: string;
  reason: string;
  remediation: string;
};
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
export function continuityFindingLabel(t: Dict, code: string): string {
  return (t as Record<string, string>)[`ui_${code}`] ?? t.uiContinuityUnknown;
}
