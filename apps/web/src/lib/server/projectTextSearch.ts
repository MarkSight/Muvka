/**
 * 项目内术语搜索读模型：按 `projectTextFields.ts` 的登记表扫描全项目文本字段，返回每个对象的命中、
 * 上下文、`sourceHash` 与阻塞 / 警告标记，供替换预览与替换命令共用同一口径。
 *
 * 数据通道：路由 / Agent → `searchProjectText` → 各对象表（只读）与 `tasks`（只读，用于忙碌判定）。
 * 隔离：全部查询带 `projectId`，文档类只取当前行；不读别的项目，不写任何表。
 * 不变量：
 *   1. 登记表之外的字段不被当作可替换字段；v1 不替换的字段（投影型工作区、`structured`、站位等）只读扫描，
 *      命中给 `term_in_unreplaceable_field` 警告；文档类对象的 `structured` 命中直接标
 *      `blocked: structured_contains_term`（只改正文会让正文与结构化数据分叉，fail-closed）。
 *   2. 生成状态活动，或任务中心里有以该对象为关联对象的待办 / 运行中任务 → `blocked: target_busy` 并附任务 id。
 *   3. 命中超过上限时抛 `TextReplaceError("replace_too_many_matches")`，绝不返回截断结果。
 *   4. `sourceHash` 是该对象全部可替换字段当前值（文档另含 version）的规范 JSON 摘要，替换时据此判定预览后是否变化。
 * 未覆盖（登记为 v1 不纳入且未做只读扫描）：`creative_memory`、`review_annotation`、`promo_batch`、
 * `image_flow`、旧版 `production_workspace`——它们没有可替换命令，命中不会出现警告。
 */
import { createHash } from "node:crypto";
import {
  type DbTransaction,
  type MuvkaDb,
  and,
  assets,
  chapterEvents,
  chapters,
  characterBios,
  derivedAssets,
  episodeOutlines,
  episodeProductionWorkspaces,
  eq,
  inArray,
  novelMemory,
  novels,
  scriptEpisodes,
  scriptWorkspaces,
  storyBible,
  storyboards,
  tasks,
  videoTracks,
  worldbuilding,
} from "@muvka/db";
import { isActiveGenerationState } from "@muvka/shared";
import {
  READ_ONLY_TEXT_FIELDS,
  REPLACEABLE_TEXT_FIELDS,
  type TextFieldGroup,
  type TextFieldSpec,
} from "./projectTextFields";
import { type TermMatch, type TermMatchOptions, findTermMatches } from "./projectTextMatch";

/** 可替换对象的种类，取自字段登记表。 */
export type TextObjectKind = string;
/** 界面分组，取自字段登记表。 */
export type TextGroup = TextFieldGroup;

/** 单次搜索 / 替换允许的匹配总数上限。 */
export const TEXT_SEARCH_MAX_MATCHES = 5000;
/** 单次搜索 / 替换允许的命中对象上限。 */
export const TEXT_SEARCH_MAX_OBJECTS = 2000;

/** 术语搜索与替换共用的失败码；路由层映射成 HTTP 状态。 */
export type TextReplaceErrorCode =
  | "replace_too_many_matches"
  | "replace_no_selection"
  | "replace_noop"
  | "replace_source_changed"
  | "replace_targets_busy"
  | "replace_target_blocked"
  | "replace_target_rejected"
  | "replace_batch_too_large"
  | "replace_undo_conflict"
  | "replace_already_undone";

/** 术语搜索与替换的领域错误；`message` 只有码。 */
export class TextReplaceError extends Error {
  constructor(
    readonly code: TextReplaceErrorCode,
    /** 结构化补充（受影响对象、冲突清单等），随路由的错误体返回。 */
    readonly details?: unknown,
  ) {
    super(code);
    this.name = "TextReplaceError";
  }
}

/** 一个具体字符串叶子的定位：对象 + 登记表字段标识 + 行内的完整路径（数组下标用数字）。 */
export interface TextTargetRef {
  objectKind: TextObjectKind;
  objectId: string;
  fieldId: string;
  path?: (string | number)[];
}

export interface TextSearchItem {
  objectKind: TextObjectKind;
  objectId: string;
  /** 给人看的对象名，如 `Chapter 12 · 雪夜`、`EP03 / #4`。 */
  objectLabel: string;
  group: TextGroup;
  /** 该对象全部可替换字段当前值（文档另含 version）的规范 JSON sha256。 */
  sourceHash: string;
  fields: Array<{ ref: TextTargetRef; fieldLabelKey: string; matches: TermMatch[] }>;
  blocked?: "structured_contains_term" | "target_busy";
  warnings: Array<"term_in_unreplaceable_field">;
  busyTaskIds?: string[];
}

export interface TextSearchResult {
  items: TextSearchItem[];
  totals: { objects: number; matches: number };
  truncated: false;
}

type Row = Record<string, unknown>;
type PathSegment = string | number;
export type Leaf = { fieldId: string; path: PathSegment[]; value: string };

/** 每种对象的读取方式：查哪张表、怎么命名、哪些状态算忙碌、哪些关联任务算忙碌。 */
interface ObjectSource {
  objectKind: TextObjectKind;
  load: (db: MuvkaDb | DbTransaction, projectId: string) => Row[];
  label: (row: Row) => string;
  /** 生成状态字段；任一为活动态即忙碌。 */
  busyStates?: readonly string[];
  /** 该对象在任务中心里的关联对象 `{ kind, id }`。 */
  taskRef?: (row: Row) => { kind: string; id: string } | null;
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** 对象来源表：键是登记表里的 `objectKind`。 */
const SOURCES: readonly ObjectSource[] = [
  {
    objectKind: "novel",
    load: (db, projectId) => db.select().from(novels).where(eq(novels.projectId, projectId)).all(),
    label: (row) => text(row.title) || "Novel",
    taskRef: (row) => ({ kind: "novel", id: text(row.id) }),
  },
  {
    objectKind: "chapter",
    load: (db, projectId) =>
      db.select().from(chapters).where(eq(chapters.projectId, projectId)).all(),
    label: (row) => `Chapter ${Number(row.index) + 1} · ${text(row.title)}`,
    busyStates: ["writeState", "eventState"],
    taskRef: (row) => ({ kind: "chapter", id: text(row.id) }),
  },
  {
    objectKind: "chapter_event",
    load: (db, projectId) =>
      db.select().from(chapterEvents).where(eq(chapterEvents.projectId, projectId)).all(),
    label: (row) => `${text(row.chapterTitle)} · #${Number(row.order) + 1}`,
    taskRef: (row) => (row.chapterId ? { kind: "chapter", id: text(row.chapterId) } : null),
  },
  {
    objectKind: "story_bible",
    load: (db, projectId) =>
      db.select().from(storyBible).where(eq(storyBible.projectId, projectId)).all(),
    label: () => "Story bible",
    busyStates: ["state"],
  },
  {
    objectKind: "novel_memory",
    load: (db, projectId) =>
      db.select().from(novelMemory).where(eq(novelMemory.projectId, projectId)).all(),
    label: () => "Novel memory",
  },
  {
    objectKind: "character_bio",
    load: (db, projectId) =>
      db.select().from(characterBios).where(eq(characterBios.projectId, projectId)).all(),
    label: (row) => text(row.name),
  },
  {
    objectKind: "worldbuilding",
    load: (db, projectId) =>
      db.select().from(worldbuilding).where(eq(worldbuilding.projectId, projectId)).all(),
    label: (row) => text(row.title),
  },
  {
    objectKind: "episode_outline",
    load: (db, projectId) =>
      db.select().from(episodeOutlines).where(eq(episodeOutlines.projectId, projectId)).all(),
    label: (row) => `EP${String(row.episode).padStart(2, "0")} outline`,
  },
  {
    objectKind: "script_workspace",
    load: (db, projectId) =>
      db.select().from(scriptWorkspaces).where(eq(scriptWorkspaces.projectId, projectId)).all(),
    label: (row) => `Script workspace · ${text(row.kind)}`,
    taskRef: (row) => ({ kind: "script_workspace", id: text(row.id) }),
  },
  {
    objectKind: "script_episode",
    load: (db, projectId) =>
      db.select().from(scriptEpisodes).where(eq(scriptEpisodes.projectId, projectId)).all(),
    label: (row) => `EP${String(row.episode).padStart(2, "0")} ${text(row.name)}`.trim(),
    busyStates: ["extractState"],
    taskRef: (row) => ({ kind: "script_episode", id: text(row.id) }),
  },
  {
    objectKind: "episode_workspace",
    load: (db, projectId) =>
      db
        .select()
        .from(episodeProductionWorkspaces)
        .where(eq(episodeProductionWorkspaces.projectId, projectId))
        .all(),
    label: (row) => `Episode workspace · ${text(row.kind)}`,
    taskRef: (row) => ({ kind: "episode_workspace", id: text(row.id) }),
  },
  {
    objectKind: "asset",
    load: (db, projectId) => db.select().from(assets).where(eq(assets.projectId, projectId)).all(),
    label: (row) => text(row.name),
    busyStates: ["generationState"],
    taskRef: (row) => ({ kind: "asset", id: text(row.id) }),
  },
  {
    objectKind: "derived_asset",
    load: (db, projectId) =>
      db.select().from(derivedAssets).where(eq(derivedAssets.projectId, projectId)).all(),
    label: (row) => text(row.name),
    busyStates: ["generationState"],
    taskRef: (row) => ({ kind: "derived_asset", id: text(row.id) }),
  },
  {
    objectKind: "storyboard",
    load: (db, projectId) =>
      db.select().from(storyboards).where(eq(storyboards.projectId, projectId)).all(),
    label: (row) => `EP${String(row.episode).padStart(2, "0")} / #${Number(row.order) + 1}`,
    busyStates: ["generationState", "audioState"],
    taskRef: (row) => ({ kind: "storyboard", id: text(row.id) }),
  },
  {
    objectKind: "video_track",
    load: (db, projectId) =>
      db.select().from(videoTracks).where(eq(videoTracks.projectId, projectId)).all(),
    label: (row) => `Track #${Number(row.order) + 1}`,
    busyStates: ["state"],
    taskRef: (row) => ({ kind: "video_track", id: text(row.id) }),
  },
];

// ── 字段表达式解析 ───────────────────────────────────────────────────────────

/** 一个登记字段表达式的片段：`videoDesc.dialogue[i].line` → `videoDesc`、`dialogue[i]`、`line`。 */
export function segmentsOf(expression: string): string[] {
  return expression.split(".");
}

/** 收集值里的全部字符串叶子（对象键不算）；数组元素路径用数字下标。 */
function collectStringLeaves(
  value: unknown,
  path: PathSegment[],
  fieldId: string,
  out: Leaf[],
): void {
  if (typeof value === "string") {
    out.push({ fieldId, path, value });
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => collectStringLeaves(item, [...path, index], fieldId, out));
  } else if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      collectStringLeaves(child, [...path, key], fieldId, out);
    }
  }
}

/** 按登记表字段表达式从行里取出字符串叶子。 */
export function resolveField(
  value: unknown,
  segments: readonly string[],
  path: PathSegment[],
  fieldId: string,
  out: Leaf[],
): void {
  const [segment, ...rest] = segments;
  if (segment === undefined) {
    if (typeof value === "string") out.push({ fieldId, path, value });
    return;
  }
  if (segment === "*") {
    collectStringLeaves(value, path, fieldId, out);
    return;
  }
  if (!value || typeof value !== "object") return;
  const isList = segment.endsWith("[i]");
  const key = isList ? segment.slice(0, -3) : segment;
  const child = (value as Record<string, unknown>)[key];
  if (isList) {
    if (Array.isArray(child)) {
      child.forEach((item, index) => resolveField(item, rest, [...path, key, index], fieldId, out));
    }
  } else {
    resolveField(child, rest, [...path, key], fieldId, out);
  }
}

/** 取行里指定顶层列下的全部字符串叶子，用于只读扫描。 */
function leavesOfColumns(row: Row, columns: readonly string[]): string[] {
  const out: Leaf[] = [];
  for (const column of columns) collectStringLeaves(row[column], [column], column, out);
  return out.map((leaf) => leaf.value);
}

/** 只读扫描的字符串：命中给警告但不替换。 */
function readOnlyStrings(objectKind: string, row: Row, replaceable: boolean): string[] {
  switch (objectKind) {
    case "script_workspace":
    case "episode_workspace":
      return replaceable ? [] : [text(row.content), ...leavesOfColumns(row, ["structured"])];
    case "storyboard": {
      const desc = (row.videoDesc ?? {}) as Record<string, unknown>;
      return [
        ...leavesOfColumns(row, ["blocking"]),
        text(desc.lighting),
        text(desc.cameraPosition),
        text(desc.axisNote),
      ];
    }
    case "chapter_event":
      return [text(row.chapterTitle)];
    default:
      return [];
  }
}

/** 文档类对象的 `structured` 字符串叶子；story_bible 的 `structured` 已登记为可替换，不在此列。 */
function structuredStrings(objectKind: string, row: Row): string[] {
  if (!["script_workspace", "script_episode", "episode_workspace"].includes(objectKind)) return [];
  return leavesOfColumns(row, ["structured"]);
}

// ── 忙碌判定 ─────────────────────────────────────────────────────────────────

/** 项目内待办 / 运行中任务按关联对象建索引：键 `kind:id` → 任务 id 列表。 */
function activeTaskIndex(db: MuvkaDb | DbTransaction, projectId: string): Map<string, string[]> {
  const rows = db
    .select({ id: tasks.id, relatedObject: tasks.relatedObject })
    .from(tasks)
    .where(and(eq(tasks.projectId, projectId), inArray(tasks.state, ["pending", "running"])))
    .all();
  const index = new Map<string, string[]>();
  for (const row of rows) {
    if (!row.relatedObject) continue;
    const key = `${row.relatedObject.kind}:${row.relatedObject.id}`;
    index.set(key, [...(index.get(key) ?? []), row.id]);
  }
  return index;
}

// ── 摘要 ─────────────────────────────────────────────────────────────────────

/** 对象的 `sourceHash`：全部可替换叶子（按路径排序）加文档版本的规范 JSON 摘要。 */
export function hashLeaves(leaves: readonly Leaf[], version: unknown): string {
  const canonical = [...leaves]
    .sort((a, b) => JSON.stringify(a.path).localeCompare(JSON.stringify(b.path)))
    .map((leaf) => [leaf.fieldId, leaf.path, leaf.value]);
  return createHash("sha256")
    .update(
      JSON.stringify({ fields: canonical, version: typeof version === "number" ? version : null }),
    )
    .digest("hex");
}

/** 行对应的登记表规格；文档类按 `kind` 区分，kind 不在登记范围内（如 clip_plan）返回 undefined。 */
function specOfRow(objectKind: string, row: Row): TextFieldSpec | undefined {
  return REPLACEABLE_TEXT_FIELDS.filter((spec) => spec.objectKind === objectKind).find(
    (candidate) => !candidate.kinds || candidate.kinds.includes(text(row.kind)),
  );
}

/** 按规格取出行内全部可替换字符串叶子。 */
function leavesOfRow(spec: TextFieldSpec | undefined, row: Row): Leaf[] {
  const leaves: Leaf[] = [];
  for (const expression of spec?.fields ?? []) {
    resolveField(row, segmentsOf(expression), [], expression, leaves);
  }
  return leaves;
}

/** 对象忙碌判定：生成状态活动或有关联的待办 / 运行中任务。 */
function busyOf(
  source: ObjectSource,
  row: Row,
  busyTasks: Map<string, string[]>,
): { busy: boolean; busyTaskIds: string[] } {
  const ref = source.taskRef?.(row) ?? null;
  const busyTaskIds = ref ? (busyTasks.get(`${ref.kind}:${ref.id}`) ?? []) : [];
  const busyByState = (source.busyStates ?? []).some((key) => isActiveGenerationState(row[key]));
  return { busy: busyByState || busyTaskIds.length > 0, busyTaskIds };
}

/** 替换 / 撤销命令重读对象得到的当前状态；与搜索读模型同一口径。 */
export interface TextObjectState {
  objectKind: TextObjectKind;
  objectId: string;
  objectLabel: string;
  row: Row;
  /** 不在登记范围内的行（如 clip_plan 工作区）为 undefined，不可替换。 */
  spec: TextFieldSpec | undefined;
  leaves: Leaf[];
  sourceHash: string;
  busy: boolean;
  busyTaskIds: string[];
}

/** 按 `objectKind:objectId` 批量重读对象当前状态（只读、带项目隔离）；不存在的对象不在结果里。 */
export function loadTextObjects(
  db: MuvkaDb | DbTransaction,
  projectId: string,
  refs: ReadonlyArray<{ objectKind: TextObjectKind; objectId: string }>,
): Map<string, TextObjectState> {
  const wanted = new Map<string, Set<string>>();
  for (const ref of refs) {
    wanted.set(ref.objectKind, (wanted.get(ref.objectKind) ?? new Set()).add(ref.objectId));
  }
  const busyTasks = activeTaskIndex(db, projectId);
  const out = new Map<string, TextObjectState>();
  for (const source of SOURCES) {
    const ids = wanted.get(source.objectKind);
    if (!ids) continue;
    for (const row of source.load(db, projectId)) {
      const objectId = text(row.id);
      if (!ids.has(objectId)) continue;
      const spec = specOfRow(source.objectKind, row);
      const leaves = leavesOfRow(spec, row);
      out.set(`${source.objectKind}:${objectId}`, {
        objectKind: source.objectKind,
        objectId,
        objectLabel: source.label(row),
        row,
        spec,
        leaves,
        sourceHash: hashLeaves(leaves, row.version),
        ...busyOf(source, row, busyTasks),
      });
    }
  }
  return out;
}

/** 文档类对象的 `structured` 里是否含查找词（替换时重新判定，与搜索同一函数）。 */
export function structuredContainsTerm(
  objectKind: string,
  row: Row,
  find: string,
  options: TermMatchOptions,
): boolean {
  return structuredStrings(objectKind, row).some(
    (value) => findTermMatches(value, find, options).length > 0,
  );
}

/** 字段标签的 i18n 键：对象种类 + 字段标识（去掉下标与点号）。 */
function fieldLabelKey(objectKind: string, fieldId: string): string {
  return `textField_${objectKind}_${fieldId.replace(/\[i\]/g, "").replace(/[^A-Za-z0-9]+/g, "_")}`;
}

/**
 * 搜索项目文本。
 *
 * `groups` 缺省 = 全部分组。命中匹配总数 > 5000 或对象 > 2000 抛 `TextReplaceError("replace_too_many_matches")`。
 */
export function searchProjectText(
  db: MuvkaDb,
  projectId: string,
  input: { find: string; options: TermMatchOptions; groups?: TextGroup[] },
): TextSearchResult {
  const groupFilter = input.groups ? new Set(input.groups) : null;
  const busyTasks = activeTaskIndex(db, projectId);
  const items: TextSearchItem[] = [];
  let totalMatches = 0;

  for (const source of SOURCES) {
    const specs = REPLACEABLE_TEXT_FIELDS.filter((spec) => spec.objectKind === source.objectKind);
    const group = specs[0]?.group;
    if (!group || (groupFilter && !groupFilter.has(group))) continue;
    const readOnlyKinds = READ_ONLY_TEXT_FIELDS.some(
      (entry) => entry.objectKind === source.objectKind,
    );

    for (const row of source.load(db, projectId)) {
      const spec = specOfRow(source.objectKind, row);
      const leaves = leavesOfRow(spec, row);

      const fields: TextSearchItem["fields"] = [];
      let matchCount = 0;
      for (const leaf of leaves) {
        const matches = findTermMatches(leaf.value, input.find, input.options);
        if (matches.length === 0) continue;
        matchCount += matches.length;
        fields.push({
          ref: {
            objectKind: source.objectKind,
            objectId: text(row.id),
            fieldId: leaf.fieldId,
            path: leaf.path,
          },
          fieldLabelKey: fieldLabelKey(source.objectKind, leaf.fieldId),
          matches,
        });
      }

      const structuredHit =
        spec !== undefined &&
        structuredStrings(source.objectKind, row).some(
          (value) => findTermMatches(value, input.find, input.options).length > 0,
        );
      const warned =
        readOnlyKinds &&
        readOnlyStrings(source.objectKind, row, spec !== undefined).some(
          (value) => findTermMatches(value, input.find, input.options).length > 0,
        );
      if (fields.length === 0 && !structuredHit && !warned) continue;

      const { busy, busyTaskIds } = busyOf(source, row, busyTasks);

      const item: TextSearchItem = {
        objectKind: source.objectKind,
        objectId: text(row.id),
        objectLabel: source.label(row),
        group,
        sourceHash: hashLeaves(leaves, row.version),
        fields,
        warnings: warned ? ["term_in_unreplaceable_field"] : [],
      };
      if (structuredHit) item.blocked = "structured_contains_term";
      else if (busy) item.blocked = "target_busy";
      if (busyTaskIds.length > 0) item.busyTaskIds = busyTaskIds;
      items.push(item);
      totalMatches += matchCount;
      if (totalMatches > TEXT_SEARCH_MAX_MATCHES || items.length > TEXT_SEARCH_MAX_OBJECTS) {
        throw new TextReplaceError("replace_too_many_matches");
      }
    }
  }
  return { items, totals: { objects: items.length, matches: totalMatches }, truncated: false };
}
