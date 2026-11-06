/**
 * 项目内术语替换的客户端选择状态（D-618）：分组全选、对象全选、逐处勾选、计数，以及提交体的生成。
 *
 * 纯函数、无副作用：状态是 `字段键 → 已选匹配下标` 的普通对象，每次更新返回新对象，组件直接放进 `useState`。
 * 边界：只管「选了哪些」；匹配本身、`sourceHash` 与阻塞判定都来自服务端搜索结果，这里不重算也不放宽——
 * 被阻塞（`blocked`）的对象不可选，不会出现在选择、计数与提交体里。
 */

import type { TextGroup, TextSearchItem } from "@/lib/server/projectTextSearch";

type Item = TextSearchItem;
type Field = Item["fields"][number];

/** 已选状态：字段键 → 升序的匹配下标；没有选中的字段不出现。 */
export type TermSelection = Readonly<Record<string, readonly number[]>>;

/** 结果分组的固定展示顺序，与设计 D-618 的列表一致。 */
export const GROUP_ORDER: readonly TextGroup[] = [
  "novel",
  "chapters",
  "chapter_events",
  "story_bible",
  "characters",
  "worldbuilding",
  "episode_outlines",
  "scripts",
  "production_docs",
  "assets",
  "storyboards",
  "video_tracks",
];

/** 选择与提交体里的一个字段：定位 + 要替换的匹配（`all` = 字段内全部）。 */
export interface TermReplaceFieldSelection {
  ref: Field["ref"];
  matchIndexes: number[] | "all";
}

/** `POST /text-replacements` 体里的 `selections` 元素。 */
export interface TermReplaceObjectSelection {
  objectKind: string;
  objectId: string;
  sourceHash: string;
  fields: TermReplaceFieldSelection[];
}

/** 字段键：对象 + 字段标识 + 行内路径，在一次搜索结果里唯一。 */
export function fieldKey(item: Item, field: Field): string {
  return `${item.objectKind}:${item.objectId}|${field.ref.fieldId}|${JSON.stringify(field.ref.path ?? [])}`;
}

/** 可勾选：没有阻塞标记。 */
function selectable(item: Item): boolean {
  return !item.blocked;
}

/** 一个对象下有匹配的字段。 */
function matchedFields(item: Item): Field[] {
  return item.fields.filter((field) => field.matches.length > 0);
}

function allIndexes(field: Field): number[] {
  return field.matches.map((match) => match.index).sort((left, right) => left - right);
}

function without(
  selection: TermSelection,
  keys: Iterable<string>,
): Record<string, readonly number[]> {
  const next = { ...selection };
  for (const key of keys) delete next[key];
  return next;
}

/** 全选所有可替换对象的全部匹配。 */
export function selectAll(items: readonly Item[]): TermSelection {
  const next: Record<string, readonly number[]> = {};
  for (const item of items) {
    if (!selectable(item)) continue;
    for (const field of matchedFields(item)) next[fieldKey(item, field)] = allIndexes(field);
  }
  return next;
}

/** 勾选 / 取消一处匹配；被阻塞的对象忽略。 */
export function toggleMatch(
  selection: TermSelection,
  item: Item,
  field: Field,
  index: number,
): TermSelection {
  if (!selectable(item)) return selection;
  const key = fieldKey(item, field);
  const current = new Set(selection[key] ?? []);
  if (current.has(index)) current.delete(index);
  else current.add(index);
  if (current.size === 0) return without(selection, [key]);
  return { ...selection, [key]: [...current].sort((left, right) => left - right) };
}

/** 对象内的选中程度。 */
export function objectSelectionState(
  selection: TermSelection,
  item: Item,
): "none" | "some" | "all" {
  const fields = matchedFields(item);
  const total = fields.reduce((sum, field) => sum + field.matches.length, 0);
  const picked = fields.reduce(
    (sum, field) => sum + (selection[fieldKey(item, field)]?.length ?? 0),
    0,
  );
  if (picked === 0 || total === 0) return "none";
  return picked >= total ? "all" : "some";
}

/** 对象全选：已全选则清空该对象，否则补齐全部匹配。 */
export function toggleObject(selection: TermSelection, item: Item): TermSelection {
  if (!selectable(item)) return selection;
  const fields = matchedFields(item);
  if (objectSelectionState(selection, item) === "all") {
    return without(
      selection,
      fields.map((field) => fieldKey(item, field)),
    );
  }
  const next = { ...selection };
  for (const field of fields) next[fieldKey(item, field)] = allIndexes(field);
  return next;
}

/** 分组内（或任意一组对象）的选中程度：只看可替换对象；没有可替换对象为 none。 */
export function groupSelectionState(
  selection: TermSelection,
  items: readonly Item[],
): "none" | "some" | "all" {
  const states = items.filter(selectable).map((item) => objectSelectionState(selection, item));
  if (states.length === 0 || states.every((state) => state === "none")) return "none";
  return states.every((state) => state === "all") ? "all" : "some";
}

/** 分组全选：全部可选对象都已选中则清空，否则补齐。 */
export function toggleGroup(selection: TermSelection, items: readonly Item[]): TermSelection {
  const targets = items.filter(selectable);
  if (groupSelectionState(selection, targets) === "all") {
    return without(
      selection,
      targets.flatMap((item) => matchedFields(item).map((field) => fieldKey(item, field))),
    );
  }
  const next = { ...selection };
  for (const item of targets) {
    for (const field of matchedFields(item)) next[fieldKey(item, field)] = allIndexes(field);
  }
  return next;
}

/** 已选的匹配数与涉及的对象数（只数当前搜索结果里的可替换对象）。 */
export function countSelection(
  selection: TermSelection,
  items: readonly Item[],
): { matches: number; objects: number } {
  let matches = 0;
  let objects = 0;
  for (const item of items) {
    if (!selectable(item)) continue;
    const picked = matchedFields(item).reduce(
      (sum, field) => sum + (selection[fieldKey(item, field)]?.length ?? 0),
      0,
    );
    if (picked > 0) {
      matches += picked;
      objects += 1;
    }
  }
  return { matches, objects };
}

/** 按固定分组顺序归组；分组内保持搜索结果顺序，没有结果的分组不出现。 */
export function groupItems(items: readonly Item[]): Array<{ group: TextGroup; items: Item[] }> {
  const byGroup = new Map<TextGroup, Item[]>();
  for (const item of items) {
    const list = byGroup.get(item.group) ?? [];
    list.push(item);
    byGroup.set(item.group, list);
  }
  const known = GROUP_ORDER.filter((group) => byGroup.has(group));
  const extra = [...byGroup.keys()].filter((group) => !GROUP_ORDER.includes(group));
  return [...known, ...extra].map((group) => ({ group, items: byGroup.get(group) ?? [] }));
}

/** 生成提交体的 `selections`：字段内全部匹配选中用 `all`，否则给升序下标；没选中的字段与对象省略。 */
export function buildSelections(
  selection: TermSelection,
  items: readonly Item[],
): TermReplaceObjectSelection[] {
  const result: TermReplaceObjectSelection[] = [];
  for (const item of items) {
    if (!selectable(item)) continue;
    const fields: TermReplaceFieldSelection[] = [];
    for (const field of matchedFields(item)) {
      const picked = selection[fieldKey(item, field)];
      if (!picked || picked.length === 0) continue;
      fields.push({
        ref: field.ref,
        matchIndexes: picked.length === field.matches.length ? "all" : [...picked],
      });
    }
    if (fields.length > 0) {
      result.push({
        objectKind: item.objectKind,
        objectId: item.objectId,
        sourceHash: item.sourceHash,
        fields,
      });
    }
  }
  return result;
}

/** 中日韩文字（含假名与韩文）：这类文字没有词边界，全词匹配无意义。 */
const CJK = /[぀-ヿ㐀-䶿一-鿿豈-﫿가-힯]/;

/** 查找词是否允许开启「全词匹配」；含 CJK 时界面禁用该选项并提示。 */
export function wholeWordAllowed(find: string): boolean {
  return !CJK.test(find);
}

const NOVEL_KINDS = new Set([
  "novel",
  "chapter",
  "chapter_event",
  "story_bible",
  "novel_memory",
  "character_bio",
  "worldbuilding",
]);
const PRODUCTION_KINDS = new Set(["episode_workspace", "storyboard", "video_track"]);
const ASSET_KINDS = new Set(["asset", "derived_asset"]);

/** 对象所在页面的路径段（`/p/<项目>/<段>`）：搜索结果里的跳转链接用。 */
export function objectPagePath(objectKind: string): "novel" | "script" | "production" | "assets" {
  if (NOVEL_KINDS.has(objectKind)) return "novel";
  if (PRODUCTION_KINDS.has(objectKind)) return "production";
  if (ASSET_KINDS.has(objectKind)) return "assets";
  return "script";
}

/** 下游影响状态对应的页面路径段（D-616 的链接目标表）。 */
export function downstreamPagePath(status: string): "novel" | "production" | "assets" {
  if (status === "chapter_events_outdated") return "novel";
  if (status === "asset_image_outdated") return "assets";
  return "production";
}
