/**
 * 项目内术语批量替换、撤销与下游影响报告（D-614 / D-615 / D-616）。
 *
 * 数据通道：路由 / Agent → `applyProjectTextReplacement` → 字段登记表指定的既有写入命令（逐对象）→
 * `appendVersionRecord`（批次记录，`objectKind = "text_replacement"`）。本文件不直接写任何表：
 * 字段写入全部委托领域命令（版本、快照、状态重置等语义由命令负责），批次记录经版本记录 owner 追加。
 * 不变量：
 *   1. 整批在一个外层事务里：校验、重读、匹配、写入、批次记录任一环节抛错都整体回滚，没有半完成状态。
 *   2. 预览之后内容变了（`sourceHash` 不符、对象被删）整体拒绝，不做部分应用。
 *   3. 撤销全有或全无：任一字段在替换后又被改过或对象已删除，整批拒绝。
 *   4. 下游影响只读计算：不改状态列、不排任务、不删候选；由用户按报告决定是否重生成。
 * 失败一律抛 `TextReplaceError`（带 `details`），由路由映射 HTTP 状态；成功返回 `DomainResult`。
 */
import { createHash } from "node:crypto";
import {
  type DbTransaction,
  type MuvkaDb,
  and,
  assets,
  chapterEvents,
  type characterBios,
  type episodeOutlines,
  eq,
  versionSnapshots,
  videoTrackStoryboards,
  videoTracks,
  type worldbuilding,
} from "@muvka/db";
import { type ProjectChange, newId, now, projectChange } from "@muvka/shared";
import { asc, desc } from "drizzle-orm";
import {
  type TermMatchOptions,
  applyTermReplacement,
  findTermMatches,
  isNoopReplacement,
} from "../projectTextMatch";
import {
  type TextObjectState,
  TextReplaceError,
  type TextTargetRef,
  loadTextObjects,
  structuredContainsTerm,
} from "../projectTextSearch";
import { updateAsset, updateDerivedAsset } from "./assetCommands";
import {
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./contracts";
import {
  appendVersionRecord,
  saveEpisodeWorkspace,
  saveScriptEpisode,
  saveScriptWorkspace,
} from "./documentCommands";
import {
  type ChapterEventPatchInput,
  patchChapterEvent,
  updateChapter,
  updateNovel,
  upsertCharacterBio,
  upsertEpisodeOutline,
  upsertNovelMemory,
  upsertStoryBible,
  upsertWorldbuilding,
} from "./narrativeCommands";
import { editStoryboard } from "./storyboardCommands";
import { updateTrack } from "./trackCommands";

/** 批次记录的 `objectKind`；v1 = 应用，v2 = 撤销。 */
export const TEXT_REPLACEMENT_OBJECT_KIND = "text_replacement";
/** 批次记录 JSON 的容量上限。 */
export const TEXT_REPLACEMENT_MAX_BATCH_BYTES = 64 * 1024 * 1024;

type Db = MuvkaDb | DbTransaction;

export interface TextReplaceSelection {
  objectKind: string;
  objectId: string;
  sourceHash: string;
  fields: Array<{ ref: TextTargetRef; matchIndexes: number[] | "all" }>;
}

/** 下游影响的五类状态（D-616）。 */
export type DownstreamStatus =
  | "dialogue_audio_outdated"
  | "storyboard_image_outdated"
  | "video_outdated"
  | "asset_image_outdated"
  | "chapter_events_outdated";

export interface DownstreamImpact {
  status: DownstreamStatus;
  objectKind: string;
  objectId: string;
  objectLabel: string;
}

/** 批次记录里的一个被替换字段。`before` 存完整原值，撤销据此逐字节恢复。 */
export interface TextReplacementEntry {
  ref: TextTargetRef;
  objectLabel: string;
  before: string;
  beforeHash: string;
  afterHash: string;
  matchCount: number;
}

interface BatchSnapshot {
  schemaVersion: 1;
  find: string;
  replace: string;
  options: TermMatchOptions;
  actor: string;
  source: string;
  appliedAt: number;
  entries: TextReplacementEntry[];
  downstream: DownstreamImpact[];
}

export interface TextReplacementSummary {
  batchId: string;
  find: string;
  replace: string;
  objects: number;
  matches: number;
  appliedAt: number;
  status: "applied" | "undone";
  undoneAt?: number;
}

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");
const pathKey = (path: readonly (string | number)[] | undefined): string =>
  JSON.stringify(path ?? []);
const objectKey = (objectKind: string, objectId: string): string => `${objectKind}:${objectId}`;

// ── 写回：把叶子编辑翻译成登记表指定命令的参数 ────────────────────────────────

type WriteFailure = { ok: false; code: string };

/** 把叶子新值写进行里对应顶层列的深拷贝；`path[0]` 是列名。 */
function editedColumns(
  row: Record<string, unknown>,
  edits: ReadonlyMap<string, { path: (string | number)[]; value: string }>,
): Record<string, unknown> {
  const columns: Record<string, unknown> = {};
  for (const { path, value } of edits.values()) {
    const [column, ...rest] = path;
    if (typeof column !== "string") continue;
    if (!(column in columns)) columns[column] = structuredClone(row[column]);
    if (rest.length === 0) {
      columns[column] = value;
      continue;
    }
    let cursor = columns[column] as Record<string | number, unknown>;
    for (const segment of rest.slice(0, -1)) cursor = cursor[segment] as typeof cursor;
    cursor[rest[rest.length - 1] as string | number] = value;
  }
  return columns;
}

/**
 * 故事 bible 三域（character_bio / worldbuilding / episode_outline）的行重建：替换只改登记过的文本
 * 叶子，其余字段必须从原行原样透传。`row` / `columns` 在类型上是宽松记录（`Row`），这里按各表
 * `$inferInsert` 的字段类型做运行时校验收窄，任一字段类型不符返回 `undefined`，由 case 臂回
 * `invalid_input`——不做类型断言混过编译。列值只会来自原行或替换文本，校验是防御不是常规路径。
 */
function textColumn(
  row: Record<string, unknown>,
  columns: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = columns[key] ?? row[key];
  return typeof value === "string" ? value : undefined;
}

function numberColumn(
  row: Record<string, unknown>,
  columns: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = columns[key] ?? row[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanColumn(
  row: Record<string, unknown>,
  columns: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const value = columns[key] ?? row[key];
  return typeof value === "boolean" ? value : undefined;
}

function stringArrayColumn(
  row: Record<string, unknown>,
  columns: Record<string, unknown>,
  key: string,
): string[] | undefined {
  const value = columns[key] ?? row[key];
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) return undefined;
  return value;
}

function rebuildCharacterBioInsert(
  row: Record<string, unknown>,
  columns: Record<string, unknown>,
): typeof characterBios.$inferInsert | undefined {
  const id = textColumn(row, columns, "id");
  const projectId = textColumn(row, columns, "projectId");
  const name = textColumn(row, columns, "name");
  const gender = textColumn(row, columns, "gender");
  const age = textColumn(row, columns, "age");
  const identity = textColumn(row, columns, "identity");
  const personality = textColumn(row, columns, "personality");
  const appearance = textColumn(row, columns, "appearance");
  const arc = textColumn(row, columns, "arc");
  const speechStyle = textColumn(row, columns, "speechStyle");
  const bio = textColumn(row, columns, "bio");
  if (
    id === undefined ||
    projectId === undefined ||
    name === undefined ||
    gender === undefined ||
    age === undefined ||
    identity === undefined ||
    personality === undefined ||
    appearance === undefined ||
    arc === undefined ||
    speechStyle === undefined ||
    bio === undefined
  ) {
    return undefined;
  }
  return {
    id,
    projectId,
    name,
    gender,
    age,
    identity,
    personality,
    appearance,
    arc,
    speechStyle,
    bio,
  };
}

function rebuildWorldbuildingInsert(
  row: Record<string, unknown>,
  columns: Record<string, unknown>,
): typeof worldbuilding.$inferInsert | undefined {
  const id = textColumn(row, columns, "id");
  const projectId = textColumn(row, columns, "projectId");
  const title = textColumn(row, columns, "title");
  const category = textColumn(row, columns, "category");
  const content = textColumn(row, columns, "content");
  const updatedAt = numberColumn(row, columns, "updatedAt");
  if (
    id === undefined ||
    projectId === undefined ||
    title === undefined ||
    category === undefined ||
    content === undefined ||
    updatedAt === undefined
  ) {
    return undefined;
  }
  return { id, projectId, title, category, content, updatedAt };
}

function rebuildEpisodeOutlineInsert(
  row: Record<string, unknown>,
  columns: Record<string, unknown>,
): typeof episodeOutlines.$inferInsert | undefined {
  const id = textColumn(row, columns, "id");
  const projectId = textColumn(row, columns, "projectId");
  const episode = numberColumn(row, columns, "episode");
  const title = textColumn(row, columns, "title");
  const summary = textColumn(row, columns, "summary");
  const hook = textColumn(row, columns, "hook");
  const paywallPoint = booleanColumn(row, columns, "paywallPoint");
  const coveredEventIds = stringArrayColumn(row, columns, "coveredEventIds");
  const durationSec = numberColumn(row, columns, "durationSec");
  if (
    id === undefined ||
    projectId === undefined ||
    episode === undefined ||
    title === undefined ||
    summary === undefined ||
    hook === undefined ||
    paywallPoint === undefined ||
    coveredEventIds === undefined ||
    durationSec === undefined
  ) {
    return undefined;
  }
  return {
    id,
    projectId,
    episode,
    title,
    summary,
    hook,
    paywallPoint,
    coveredEventIds,
    durationSec,
  };
}

/** 名称 / 标题类字段不允许被替换成空：命令层没有统一的空名校验，边界在这里兜住。 */
function emptiesRequiredField(
  state: TextObjectState,
  edits: ReadonlyMap<string, { path: (string | number)[]; value: string }>,
): boolean {
  return [...edits.values()].some(({ path, value }) => {
    const [column] = path;
    return path.length === 1 && (column === "name" || column === "title") && !value.trim();
  });
}

function failed(result: { ok: boolean; code?: string }): WriteFailure | null {
  return result.ok ? null : { ok: false, code: result.code ?? "operation_failed" };
}

/**
 * 按登记表的命令把一个对象的叶子编辑写回。成功返回命令上报的项目变更；失败返回命令的稳定错误码。
 * 15 个命令签名各异，这里逐个适配；新增登记字段必须同步在此补分支（`never` 兜底会在类型检查时报错）。
 */
function writeObject(
  tx: Db,
  context: OperationContext,
  state: TextObjectState,
  edits: ReadonlyMap<string, { path: (string | number)[]; value: string }>,
): { ok: true; changes: ProjectChange[] } | WriteFailure {
  const command = state.spec?.command;
  const projectId = context.projectId ?? "";
  const row = state.row;
  const id = state.objectId;
  if (!command) return { ok: false, code: "invalid_input" };
  if (emptiesRequiredField(state, edits)) return { ok: false, code: "invalid_input" };
  const columns = editedColumns(row, edits);
  const plain: OperationContext = { ...context, expectedVersion: undefined };
  const versioned: OperationContext = { ...context, expectedVersion: Number(row.version) };

  let result: { ok: boolean; code?: string; changes?: ProjectChange[] };
  switch (command) {
    case "updateNovel":
      result = updateNovel(tx, plain, id, columns);
      break;
    case "updateChapter":
      result = updateChapter(tx, plain, id, {
        ...columns,
        // 改正文同时重算字数，口径与章节写作 worker 一致（字符数）
        ...(typeof columns.content === "string" ? { wordCount: columns.content.length } : {}),
      });
      break;
    case "patchChapterEvent": {
      const patch = {
        action: "edit",
        ...columns,
        preserveConfirmation: true,
      } as ChapterEventPatchInput;
      const updated = patchChapterEvent(tx, projectId, id, patch, now());
      result = updated
        ? { ok: true, changes: [projectChange("chapter_events", { projectId, objectId: id })] }
        : { ok: false, code: "not_found" };
      break;
    }
    case "upsertStoryBible":
      result = upsertStoryBible(tx, plain, { novelId: String(row.novelId), ...columns });
      break;
    case "upsertNovelMemory":
      result = upsertNovelMemory(tx, plain, { novelId: String(row.novelId), ...columns });
      break;
    case "upsertCharacterBio": {
      const insert = rebuildCharacterBioInsert(row, columns);
      result = insert
        ? upsertCharacterBio(tx, plain, insert)
        : { ok: false, code: "invalid_input" };
      break;
    }
    case "upsertWorldbuilding": {
      const insert = rebuildWorldbuildingInsert(row, columns);
      result = insert
        ? upsertWorldbuilding(tx, plain, insert)
        : { ok: false, code: "invalid_input" };
      break;
    }
    case "upsertEpisodeOutline": {
      const insert = rebuildEpisodeOutlineInsert(row, columns);
      result = insert
        ? upsertEpisodeOutline(tx, plain, insert)
        : { ok: false, code: "invalid_input" };
      break;
    }
    case "saveScriptWorkspace":
      result = saveScriptWorkspace(tx, versioned, {
        kind: String(row.kind),
        content: String(columns.content ?? row.content),
        note: "text replacement",
      });
      break;
    case "saveScriptEpisode":
      result = saveScriptEpisode(tx, versioned, {
        id,
        episode: Number(row.episode),
        name: String(columns.name ?? row.name),
        content: String(columns.content ?? row.content),
        note: "text replacement",
      });
      break;
    case "saveEpisodeWorkspace":
      result = saveEpisodeWorkspace(tx, versioned, {
        scriptEpisodeId: String(row.scriptEpisodeId),
        kind: String(row.kind),
        content: String(columns.content ?? row.content),
        note: "text replacement",
      });
      break;
    case "updateAsset":
      result = updateAsset(tx, plain, id, columns);
      break;
    case "updateDerivedAsset":
      result = updateDerivedAsset(tx, plain, id, columns);
      break;
    case "editStoryboard": {
      const desc = (columns.videoDesc ?? {}) as Record<string, unknown>;
      result = editStoryboard(tx, plain, id, {
        ...(typeof columns.visualPrompt === "string" ? { visualPrompt: columns.visualPrompt } : {}),
        ...(typeof columns.subtitle === "string" ? { subtitle: columns.subtitle } : {}),
        ...(columns.videoDesc === undefined
          ? {}
          : {
              ...(typeof desc.visual === "string" ? { videoDescription: desc.visual } : {}),
              ...(typeof desc.scene === "string" ? { scene: desc.scene } : {}),
              ...(typeof desc.characterAction === "string"
                ? { characterAction: desc.characterAction }
                : {}),
              ...(typeof desc.emotion === "string" ? { emotion: desc.emotion } : {}),
              // 补丁不支持改数组里的单个元素，台词整组提交
              ...(Array.isArray(desc.dialogue) ? { dialogue: desc.dialogue } : {}),
            }),
      });
      break;
    }
    case "updateTrack":
      result = updateTrack(tx, plain, id, columns);
      break;
    default: {
      const unreachable: never = command;
      return { ok: false, code: String(unreachable) };
    }
  }
  const failure = failed(result);
  return failure ?? { ok: true, changes: result.changes ?? [] };
}

// ── 下游影响（只读） ──────────────────────────────────────────────────────────

const isDialogueField = (fieldId: string): boolean =>
  fieldId === "subtitle" || fieldId.startsWith("videoDesc.dialogue");
const isStoryboardImageField = (fieldId: string): boolean =>
  fieldId === "visualPrompt" ||
  (fieldId.startsWith("videoDesc.") && !fieldId.startsWith("videoDesc.dialogue"));

/**
 * 根据已被替换的字段计算下游影响。只读：不改任何状态列，不排任务，不删候选。
 * 在写入完成后的事务里调用，读到的是替换后的产物列（配音 / 图 / 视频是否已存在）。
 */
export function computeDownstreamImpact(
  tx: Db,
  projectId: string,
  changed: ReadonlyArray<{ objectKind: string; objectId: string; fieldId: string }>,
): DownstreamImpact[] {
  const audio = new Set<string>();
  const image = new Set<string>();
  const trackIds = new Set<string>();
  const assetIds = new Set<string>();
  const derivedIds = new Set<string>();
  const chapterIds = new Set<string>();
  const storyboardIds = new Set<string>();

  for (const { objectKind, objectId, fieldId } of changed) {
    if (objectKind === "storyboard") {
      storyboardIds.add(objectId);
      if (isDialogueField(fieldId)) audio.add(objectId);
      if (isStoryboardImageField(fieldId)) image.add(objectId);
    } else if (objectKind === "video_track" && fieldId === "prompt") trackIds.add(objectId);
    else if (objectKind === "asset" && ["prompt", "description"].includes(fieldId))
      assetIds.add(objectId);
    else if (objectKind === "derived_asset" && fieldId === "prompt") derivedIds.add(objectId);
    else if (objectKind === "chapter" && fieldId === "content") chapterIds.add(objectId);
  }

  // 关联分镜被改 → 其所在视频轨也过期
  if (storyboardIds.size > 0) {
    const members = tx
      .select({
        trackId: videoTrackStoryboards.videoTrackId,
        storyboardId: videoTrackStoryboards.storyboardId,
      })
      .from(videoTrackStoryboards)
      .where(eq(videoTrackStoryboards.projectId, projectId))
      .all();
    for (const member of members) {
      if (storyboardIds.has(member.storyboardId)) trackIds.add(member.trackId);
    }
  }

  const impacts: DownstreamImpact[] = [];
  const push = (status: DownstreamStatus, objectKind: string, objectId: string, label: string) =>
    impacts.push({ status, objectKind, objectId, objectLabel: label });
  const refsOf = (kind: string, ids: Iterable<string>) =>
    [...ids].map((objectId) => ({ objectKind: kind, objectId }));
  const states = loadTextObjects(tx, projectId, [
    ...refsOf("storyboard", new Set([...audio, ...image])),
    ...refsOf("video_track", trackIds),
    ...refsOf("asset", assetIds),
    ...refsOf("derived_asset", derivedIds),
    ...refsOf("chapter", chapterIds),
  ]);
  const stateOf = (kind: string, id: string) => states.get(objectKey(kind, id));

  for (const id of audio) {
    const state = stateOf("storyboard", id);
    if (state?.row.audioPath) push("dialogue_audio_outdated", "storyboard", id, state.objectLabel);
  }
  for (const id of image) {
    const state = stateOf("storyboard", id);
    if (state?.row.imagePath)
      push("storyboard_image_outdated", "storyboard", id, state.objectLabel);
  }
  for (const id of trackIds) {
    const state = stateOf("video_track", id);
    if (state?.row.selectedCandidateId)
      push("video_outdated", "video_track", id, state.objectLabel);
  }
  for (const [kind, ids] of [
    ["asset", assetIds],
    ["derived_asset", derivedIds],
  ] as const) {
    for (const id of ids) {
      const state = stateOf(kind, id);
      if (state?.row.generatedImagePath) push("asset_image_outdated", kind, id, state.objectLabel);
    }
  }
  if (chapterIds.size > 0) {
    const withEvents = new Set(
      tx
        .select({ chapterId: chapterEvents.chapterId })
        .from(chapterEvents)
        .where(eq(chapterEvents.projectId, projectId))
        .all()
        .map((event) => event.chapterId),
    );
    for (const id of chapterIds) {
      const state = stateOf("chapter", id);
      if (state && withEvents.has(id)) {
        push("chapter_events_outdated", "chapter", id, state.objectLabel);
      }
    }
  }
  return impacts;
}

// ── 应用 ──────────────────────────────────────────────────────────────────────

/** 一次替换的最终报告。 */
export interface TextReplaceApplied {
  batchId: string;
  objects: number;
  matches: number;
  downstream: DownstreamImpact[];
}

function requireProjectId(context: OperationContext) {
  const projectId = context.projectId?.trim();
  return projectId || null;
}

/**
 * 应用一次批量替换（单外层事务，全有或全无）。
 *
 * 失败抛 `TextReplaceError`：`replace_no_selection` / `replace_noop` / `replace_source_changed` /
 * `replace_targets_busy` / `replace_target_blocked` / `replace_target_rejected` / `replace_batch_too_large`。
 */
export function applyProjectTextReplacement(
  db: MuvkaDb,
  context: OperationContext,
  input: {
    find: string;
    replace: string;
    options: TermMatchOptions;
    selections: TextReplaceSelection[];
  },
): DomainResult<TextReplaceApplied> {
  const projectId = requireProjectId(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  if (input.selections.length === 0) throw new TextReplaceError("replace_no_selection");
  if (isNoopReplacement(input.find, input.replace)) throw new TextReplaceError("replace_noop");
  const ctx: OperationContext = { ...context, projectId };

  return db.transaction((tx) => {
    // 第 2 步：重读当前值，任何一个与预览不符整体失败，不写一行。
    const states = loadTextObjects(tx, projectId, input.selections);
    const changedTargets = input.selections
      .filter((selection) => {
        const state = states.get(objectKey(selection.objectKind, selection.objectId));
        return !state || state.sourceHash !== selection.sourceHash;
      })
      .map(({ objectKind, objectId }) => ({ objectKind, objectId }));
    if (changedTargets.length > 0) {
      throw new TextReplaceError("replace_source_changed", { targets: changedTargets });
    }

    // 第 3 步：重新判定忙碌与 structured 命中。
    const stateOf = (selection: TextReplaceSelection) =>
      states.get(objectKey(selection.objectKind, selection.objectId)) as TextObjectState;
    const busy = input.selections.filter((selection) => stateOf(selection).busy);
    if (busy.length > 0) {
      throw new TextReplaceError("replace_targets_busy", {
        targets: busy.map((selection) => ({
          objectKind: selection.objectKind,
          objectId: selection.objectId,
          busyTaskIds: stateOf(selection).busyTaskIds,
        })),
      });
    }
    const blocked = input.selections.filter((selection) =>
      structuredBlocked(stateOf(selection), input),
    );
    if (blocked.length > 0) {
      throw new TextReplaceError("replace_target_blocked", {
        targets: blocked.map(({ objectKind, objectId }) => ({ objectKind, objectId })),
      });
    }

    // 第 4 步：在当前值上重算匹配（与预览同一函数、同一输入），生成新值与批次条目。
    const plans = input.selections.map((selection) => {
      const state = stateOf(selection);
      const edits = new Map<string, { path: (string | number)[]; value: string }>();
      const entries: TextReplacementEntry[] = [];
      for (const field of selection.fields) {
        const key = pathKey(field.ref.path);
        const leaf = state.leaves.find((candidate) => pathKey(candidate.path) === key);
        if (!leaf || leaf.fieldId !== field.ref.fieldId) {
          throw new TextReplaceError("replace_target_rejected", {
            target: { objectKind: selection.objectKind, objectId: selection.objectId },
            code: "invalid_input",
          });
        }
        const matches = findTermMatches(leaf.value, input.find, input.options);
        const selected =
          field.matchIndexes === "all" ? ("all" as const) : new Set(field.matchIndexes);
        const matchCount =
          selected === "all"
            ? matches.length
            : matches.filter((match) => selected.has(match.index)).length;
        if (matchCount === 0) continue;
        const value = applyTermReplacement(leaf.value, matches, selected, input.replace);
        edits.set(key, { path: leaf.path, value });
        entries.push({
          ref: { ...field.ref, path: leaf.path },
          objectLabel: state.objectLabel,
          before: leaf.value,
          beforeHash: sha256(leaf.value),
          afterHash: sha256(value),
          matchCount,
        });
      }
      return { state, edits, entries };
    });
    const planned = plans.filter((plan) => plan.edits.size > 0);
    if (planned.length === 0) throw new TextReplaceError("replace_no_selection");

    const batchBytes = planned.reduce(
      (sum, plan) => sum + plan.entries.reduce((acc, entry) => acc + entry.before.length * 2, 0),
      0,
    );
    if (batchBytes > TEXT_REPLACEMENT_MAX_BATCH_BYTES) {
      throw new TextReplaceError("replace_batch_too_large");
    }

    // 第 5 步：逐对象写入；任一命令失败抛错，外层事务整体回滚。
    const changes: ProjectChange[] = [];
    for (const plan of planned) {
      const result = writeObject(tx, ctx, plan.state, plan.edits);
      if (!result.ok) {
        throw new TextReplaceError("replace_target_rejected", {
          target: { objectKind: plan.state.objectKind, objectId: plan.state.objectId },
          code: result.code,
        });
      }
      changes.push(...result.changes);
    }

    // 以命令实际写入的值为准重算 afterHash（写入边界可能把 @[asset:名称] 规范为 id）。
    const after = loadTextObjects(
      tx,
      projectId,
      planned.map((plan) => plan.state),
    );
    for (const plan of planned) {
      const state = after.get(objectKey(plan.state.objectKind, plan.state.objectId));
      for (const entry of plan.entries) {
        const leaf = state?.leaves.find((c) => pathKey(c.path) === pathKey(entry.ref.path));
        if (leaf) entry.afterHash = sha256(leaf.value);
      }
    }
    const entries = planned.flatMap((plan) => plan.entries);

    // 第 6 步：下游影响（只读）。第 7 步：追加批次记录。
    const downstream = computeDownstreamImpact(
      tx,
      projectId,
      entries.map((entry) => entry.ref),
    );
    const batchId = newId("trb");
    const snapshot: BatchSnapshot = {
      schemaVersion: 1,
      find: input.find,
      replace: input.replace,
      options: input.options,
      actor: ctx.actor,
      source: ctx.source,
      appliedAt: now(),
      entries,
      downstream,
    };
    if (JSON.stringify(snapshot).length > TEXT_REPLACEMENT_MAX_BATCH_BYTES) {
      throw new TextReplaceError("replace_batch_too_large");
    }
    appendVersionRecord(tx, projectId, {
      objectKind: TEXT_REPLACEMENT_OBJECT_KIND,
      objectId: batchId,
      version: 1,
      snapshot,
      note: "apply",
    });

    return domainSuccess(
      {
        batchId,
        objects: planned.length,
        matches: entries.reduce((sum, entry) => sum + entry.matchCount, 0),
        downstream,
      },
      changes,
    );
  });
}

/** 文档类对象 `structured` 里含查找词：只改正文会让正文与结构化数据分叉，整批拒绝。 */
function structuredBlocked(
  state: TextObjectState,
  input: { find: string; options: TermMatchOptions },
): boolean {
  return structuredContainsTerm(state.objectKind, state.row, input.find, input.options);
}

// ── 撤销与列表 ────────────────────────────────────────────────────────────────

function readBatchRecords(db: Db, projectId: string, batchId: string) {
  return db
    .select()
    .from(versionSnapshots)
    .where(
      and(
        eq(versionSnapshots.projectId, projectId),
        eq(versionSnapshots.objectKind, TEXT_REPLACEMENT_OBJECT_KIND),
        eq(versionSnapshots.objectId, batchId),
      ),
    )
    .orderBy(asc(versionSnapshots.version))
    .all();
}

/**
 * 撤销一次批量替换：全有或全无。
 * 任一字段在替换后又被改过（`target_modified`）或对象已删除（`target_missing`）→ `replace_undo_conflict`，一行不写。
 */
export function undoProjectTextReplacement(
  db: MuvkaDb,
  context: OperationContext,
  batchId: string,
): DomainResult<{ batchId: string; objects: number; matches: number }> {
  const projectId = requireProjectId(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const ctx: OperationContext = { ...context, projectId };

  return db.transaction((tx) => {
    const records = readBatchRecords(tx, projectId, batchId);
    const applied = records.find((record) => record.version === 1);
    if (!applied) return domainFailure("not_found", "Text replacement batch not found");
    if (records.some((record) => record.version === 2)) {
      throw new TextReplaceError("replace_already_undone");
    }
    const batch = JSON.parse(applied.snapshot) as BatchSnapshot;
    const byObject = new Map<string, TextReplacementEntry[]>();
    for (const entry of batch.entries) {
      const key = objectKey(entry.ref.objectKind, entry.ref.objectId);
      byObject.set(key, [...(byObject.get(key) ?? []), entry]);
    }

    const states = loadTextObjects(
      tx,
      projectId,
      batch.entries.map((entry) => entry.ref),
    );
    const conflicts: Array<{
      objectKind: string;
      objectId: string;
      objectLabel: string;
      reason: "target_missing" | "target_modified";
    }> = [];
    for (const [key, entries] of byObject) {
      const state = states.get(key);
      const first = entries[0] as TextReplacementEntry;
      const label = {
        objectKind: first.ref.objectKind,
        objectId: first.ref.objectId,
        objectLabel: first.objectLabel,
      };
      if (!state) {
        conflicts.push({ ...label, reason: "target_missing" });
        continue;
      }
      const modified = entries.some((entry) => {
        const leaf = state.leaves.find((c) => pathKey(c.path) === pathKey(entry.ref.path));
        return !leaf || sha256(leaf.value) !== entry.afterHash;
      });
      if (modified) conflicts.push({ ...label, reason: "target_modified" });
    }
    if (conflicts.length > 0) throw new TextReplaceError("replace_undo_conflict", { conflicts });

    const busy = [...byObject.keys()].filter((key) => states.get(key)?.busy);
    if (busy.length > 0) {
      throw new TextReplaceError("replace_targets_busy", {
        targets: busy.map((key) => {
          const state = states.get(key) as TextObjectState;
          return {
            objectKind: state.objectKind,
            objectId: state.objectId,
            busyTaskIds: state.busyTaskIds,
          };
        }),
      });
    }

    const changes: ProjectChange[] = [];
    for (const [key, entries] of byObject) {
      const state = states.get(key) as TextObjectState;
      const edits = new Map(
        entries.map((entry) => [
          pathKey(entry.ref.path),
          { path: entry.ref.path ?? [], value: entry.before },
        ]),
      );
      const result = writeObject(tx, ctx, state, edits);
      if (!result.ok) {
        throw new TextReplaceError("replace_target_rejected", {
          target: { objectKind: state.objectKind, objectId: state.objectId },
          code: result.code,
        });
      }
      changes.push(...result.changes);
    }

    appendVersionRecord(tx, projectId, {
      objectKind: TEXT_REPLACEMENT_OBJECT_KIND,
      objectId: batchId,
      version: 2,
      snapshot: { schemaVersion: 1, undoneAt: now(), actor: ctx.actor, source: ctx.source },
      note: "undo",
    });
    return domainSuccess(
      {
        batchId,
        objects: byObject.size,
        matches: batch.entries.reduce((sum, entry) => sum + entry.matchCount, 0),
      },
      changes,
    );
  });
}

/** 列出项目的替换批次（新的在前）；不返回 `before` 全文。 */
export function listProjectTextReplacements(
  db: Db,
  projectId: string,
  options: { limit?: number } = {},
): TextReplacementSummary[] {
  const applied = db
    .select()
    .from(versionSnapshots)
    .where(
      and(
        eq(versionSnapshots.projectId, projectId),
        eq(versionSnapshots.objectKind, TEXT_REPLACEMENT_OBJECT_KIND),
        eq(versionSnapshots.version, 1),
      ),
    )
    .orderBy(desc(versionSnapshots.createdAt), desc(versionSnapshots.id))
    .limit(options.limit ?? 20)
    .all();
  const undone = new Map(
    db
      .select()
      .from(versionSnapshots)
      .where(
        and(
          eq(versionSnapshots.projectId, projectId),
          eq(versionSnapshots.objectKind, TEXT_REPLACEMENT_OBJECT_KIND),
          eq(versionSnapshots.version, 2),
        ),
      )
      .all()
      .map((record) => [record.objectId, record] as const),
  );
  return applied.map((record) => {
    const batch = JSON.parse(record.snapshot) as BatchSnapshot;
    const undoRecord = undone.get(record.objectId);
    const undoneAt = undoRecord
      ? (JSON.parse(undoRecord.snapshot) as { undoneAt?: number }).undoneAt
      : undefined;
    return {
      batchId: record.objectId,
      find: batch.find,
      replace: batch.replace,
      objects: new Set(
        batch.entries.map((entry) => objectKey(entry.ref.objectKind, entry.ref.objectId)),
      ).size,
      matches: batch.entries.reduce((sum, entry) => sum + entry.matchCount, 0),
      appliedAt: batch.appliedAt,
      status: undoRecord ? "undone" : "applied",
      ...(undoneAt === undefined ? {} : { undoneAt }),
    };
  });
}
