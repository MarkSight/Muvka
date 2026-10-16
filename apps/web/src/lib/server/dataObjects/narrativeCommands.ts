/**
 * 叙事数据的命令 owner：小说、章节、章节事件、设定集、小说记忆、角色/世界观/分集大纲与创作记忆。
 *
 * 数据通道：novel 相关路由与 agent 小说工具 → 本模块 → `novels`、`chapters`、`chapterEvents`、
 * `storyBible`、`novelMemory`、`characterBios`、`worldbuilding`、`episodeOutlines`、`creativeMemory`。
 * 章节事件的排序与重排规则在 `novelOrdering`，本模块只做归属校验与事务包装。
 * 边界：不做 HTTP 鉴权；每个入口先按 `context.projectId` 收窄，跨项目引用一律 `invalid_relation` 或 `not_found`。
 * 不变量：
 *   1. 所有删除都带 `projectId` 条件，即使调用方传来别人的 id 也删不到；
 *   2. 章节事件挂在章节上，删章节/小说前必须先清事件（见各删除函数的语句顺序）；
 *   3. `storyBible` 和 `novelMemory` 每项目/每小说一行，更新用 `version` compare-and-set 并 +1；
 *   4. 集合类表（角色/世界观/分集大纲）没有版本号：`replace*` 整体替换，`upsert*`/`delete*` 按 id 操作。
 * 同构：`decisionCommands` 复用本模块的 {@link createCreativeMemory} 写入决策记忆，同一张表、同一套审计口径。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：
 * 本文件是叙事聚合（小说/章节/章节事件/设定集/记忆）的命令 owner，注释里不得出现调用形态的表写入。
 */
import {
  type DbTransaction,
  type MarkArtLandDb,
  chapterEvents,
  chapters,
  characterBios,
  creativeMemory,
  episodeOutlines,
  novelMemory,
  novels,
  storyBible,
  worldbuilding,
} from "@markartland/db";
import {
  NOVEL_PROJECT_PREFILL_VERSION,
  type NovelSetup,
  newId,
  now,
  projectChange,
} from "@markartland/shared";
import { and, eq, inArray } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTableWithColumns } from "drizzle-orm/sqlite-core";
import {
  type ChapterEventWriteInput,
  deleteChapterEventsAndResequence,
  replaceChapterEventsForChapter,
  replaceProjectChapterEvents,
  upsertChapterEventsInStoryOrder,
} from "../novelOrdering";
import { skeletonSourceLockError } from "../skeletonSourceLock";
import {
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./contracts";

/** 新建小说的输入：`title` 必填，其余列可选，缺省由 `createNovel` 补。 */
type NovelInput = Partial<typeof novels.$inferInsert> & { title: string };
/** 写入章节的输入：必须指明所属小说、序号与标题，其余列可选。 */
type ChapterInput = Partial<typeof chapters.$inferInsert> & {
  novelId: string;
  index: number;
  title: string;
};

/** 章节事件的编辑动作与可改字段；编辑类字段（`edit`）缺省表示不改。 */
export type ChapterEventPatchInput = {
  /** `confirm`/`reject`/`unreject` 是固定状态迁移，`edit` 保留下面显式给出的字段。 */
  action: "confirm" | "reject" | "unreject" | "edit";
  characters?: string[];
  coreEvent?: string;
  /** 主线相关度评分；取值域由抽取提示词定义。 */
  mainPlotRelevance?: number;
  informationDensity?: number;
  /** 预计时长，单位秒。 */
  estimatedDurationSec?: number;
  emotionalIntensity?: number;
  adaptationValue?: number;
  notes?: string;
};

/**
 * 由动作与补丁算出章节事件的更新值（纯函数，不写库）。
 *
 * `confirm`/`reject`/`unreject` 是固定迁移；`edit` 只保留显式给出的字段并置 `edited`。
 * `confirmedAt` 沿用首次确认时间（`current.confirmedAt`），没有才用传入的时间戳。
 * `reject` 不清 `confirmedAt`，`unreject` 清空。
 */
export function applyEventPatch(
  current: Pick<typeof chapterEvents.$inferSelect, "confirmState" | "confirmedAt">,
  input: ChapterEventPatchInput,
  timestamp: number,
) {
  const { action, ...changes } = input;
  const confirmedAt = current.confirmedAt ?? timestamp;
  if (action === "confirm") return { confirmState: "confirmed", confirmedAt } as const;
  if (action === "reject") return { confirmState: "rejected" } as const;
  if (action === "unreject") return { confirmState: "pending", confirmedAt: null } as const;
  const editable = Object.fromEntries(
    Object.entries(changes).filter(([, value]) => value !== undefined),
  ) as Partial<typeof chapterEvents.$inferInsert>;
  return { ...editable, confirmState: "edited", confirmedAt };
}

/** 按项目 + 事件 id 更新一条章节事件，返回更新后的行；事件不存在或不属于本项目返回 null。 */
export function patchChapterEvent(
  db: MarkArtLandDb,
  projectId: string,
  eventId: string,
  input: ChapterEventPatchInput,
  timestamp: number,
) {
  const current = db
    .select()
    .from(chapterEvents)
    .where(and(eq(chapterEvents.id, eventId), eq(chapterEvents.projectId, projectId)))
    .get();
  if (!current) return null;

  db.update(chapterEvents)
    .set(applyEventPatch(current, input, timestamp))
    .where(and(eq(chapterEvents.id, eventId), eq(chapterEvents.projectId, projectId)))
    .run();
  return db.select().from(chapterEvents).where(eq(chapterEvents.id, eventId)).get();
}

/**
 * 按给定顺序重排同一小说的章节 `index`，返回新顺序。
 *
 * 必须传该小说的全部章节 id：数量不符抛 `count_mismatch`，含未知 id 或跨小说 id 抛 `unknown_chapter`
 * （调用方把它们翻成 400）。写入分两步：先把全部 `index` 置为负数腾位置、再写回非负值，
 * 因为 `chapters_novel_order_unique` 唯一索引约束了「小说 + 序号」。
 */
export function reorderNovelChapters(
  db: MarkArtLandDb,
  projectId: string,
  orderedChapterIds: string[],
): string[] {
  // 骨架生成期间章节顺序属于被锁来源；与路由的 throw 约定一致，直接抛错误码。
  if (skeletonSourceLockError(db, projectId)) throw new Error("skeleton_source_locked");
  return db.transaction((tx) => {
    const projectChapters = tx
      .select({ id: chapters.id, novelId: chapters.novelId })
      .from(chapters)
      .where(eq(chapters.projectId, projectId))
      .all();

    if (orderedChapterIds.length === 0) {
      if (projectChapters.length !== 0) throw new Error("count_mismatch");
      return [];
    }

    const byId = new Map(projectChapters.map((chapter) => [chapter.id, chapter]));
    if (orderedChapterIds.some((id) => !byId.has(id))) throw new Error("unknown_chapter");

    const firstChapterId = orderedChapterIds[0];
    if (!firstChapterId) throw new Error("count_mismatch");
    const novelId = byId.get(firstChapterId)?.novelId;
    if (!novelId || orderedChapterIds.some((id) => byId.get(id)?.novelId !== novelId)) {
      throw new Error("unknown_chapter");
    }

    const novelChapters = projectChapters.filter((chapter) => chapter.novelId === novelId);
    if (
      orderedChapterIds.length !== novelChapters.length ||
      new Set(orderedChapterIds).size !== novelChapters.length
    ) {
      throw new Error("count_mismatch");
    }

    novelChapters.forEach((chapter, position) => {
      tx.update(chapters)
        .set({ index: -(position + 1) })
        .where(and(eq(chapters.id, chapter.id), eq(chapters.novelId, novelId)))
        .run();
    });
    orderedChapterIds.forEach((id, position) => {
      tx.update(chapters)
        .set({ index: position })
        .where(and(eq(chapters.id, id), eq(chapters.novelId, novelId)))
        .run();
    });

    return orderedChapterIds;
  });
}

/** 取 `context.projectId`，空白视为未提供；返回 null 表示缺少项目范围。 */
function projectIdFrom(context: OperationContext): string | null {
  return context.projectId?.trim() || null;
}

/** 按项目 + id 读小说；查不到返回 `undefined`（不区分不存在与不属于本项目）。 */
function ownedNovel(db: MarkArtLandDb | DbTransaction, projectId: string, novelId: string) {
  return db
    .select()
    .from(novels)
    .where(and(eq(novels.projectId, projectId), eq(novels.id, novelId)))
    .get();
}

/** 新建小说；`input.id` 已存在时返回 `already_exists`，其余缺省字段按空值/`import` 模式补齐。 */
export function createNovel(
  db: MarkArtLandDb | DbTransaction,
  context: OperationContext,
  input: NovelInput,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const skeletonLock = skeletonSourceLockError(db, projectId);
  if (skeletonLock)
    return domainFailure(skeletonLock, "Skeleton generation is running; source is locked");
  const row = {
    id: input.id ?? newId("nov"),
    projectId,
    title: input.title,
    author: input.author ?? "",
    sourcePath: input.sourcePath ?? null,
    mode: input.mode ?? "import",
    idea: input.idea ?? "",
    styleId: input.styleId ?? "",
    setup: input.setup ?? {},
    status: input.status ?? "draft",
    createdAt: input.createdAt ?? now(),
  };
  if (
    db
      .select({ id: novels.id })
      .from(novels)
      .where(and(eq(novels.projectId, projectId), eq(novels.id, row.id)))
      .get()
  ) {
    return domainFailure("already_exists", "Novel already exists");
  }
  db.insert(novels).values(row).run();
  return domainSuccess(row, [projectChange("novels", { projectId, objectId: row.id })]);
}

/** 更新小说；只写 patch 里显式给出的字段，未给的保持原值；不属于本项目返回 `not_found`。 */
export function updateNovel(
  db: MarkArtLandDb | DbTransaction,
  context: OperationContext,
  novelId: string,
  patch: Partial<Omit<NovelInput, "id">>,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const skeletonLock = skeletonSourceLockError(db, projectId);
  if (skeletonLock)
    return domainFailure(skeletonLock, "Skeleton generation is running; source is locked");
  const current = ownedNovel(db, projectId, novelId);
  if (!current) return domainFailure("not_found", "Novel not found");
  const values = {
    ...(patch.title === undefined ? {} : { title: patch.title }),
    ...(patch.author === undefined ? {} : { author: patch.author }),
    ...(patch.sourcePath === undefined ? {} : { sourcePath: patch.sourcePath }),
    ...(patch.mode === undefined ? {} : { mode: patch.mode }),
    ...(patch.idea === undefined ? {} : { idea: patch.idea }),
    ...(patch.styleId === undefined ? {} : { styleId: patch.styleId }),
    ...(patch.setup === undefined ? {} : { setup: patch.setup }),
    ...(patch.status === undefined ? {} : { status: patch.status }),
  };
  db.update(novels)
    .set(values)
    .where(and(eq(novels.projectId, projectId), eq(novels.id, novelId)))
    .run();
  const value = ownedNovel(db, projectId, novelId);
  if (!value) return domainFailure("operation_failed", "Novel disappeared after update");
  return domainSuccess(value, [projectChange("novels", { projectId, objectId: novelId })]);
}

/**
 * 保存原创小说设定：同一事务内按项目更新现有原创小说或创建草稿，保证重复提交不会新增小说。
 * 保留调用方未提交的 setup 扩展字段，并写入项目 seed 版本，之后空值也按用户值处理。
 */
export function saveAuthoredNovelSetup(
  db: MarkArtLandDb,
  context: OperationContext,
  input: {
    title: string;
    idea: string;
    setup: Omit<NovelSetup, "projectPrefillVersion">;
  },
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const skeletonLock = skeletonSourceLockError(db, projectId);
  if (skeletonLock)
    return domainFailure(skeletonLock, "Skeleton generation is running; source is locked");

  return db.transaction((tx) => {
    const current = tx.select().from(novels).where(eq(novels.projectId, projectId)).get();
    if (current && current.mode !== "authored")
      return domainFailure("invalid_relation", "Project already has an imported novel");

    const setup = {
      ...(current?.setup ?? {}),
      ...input.setup,
      projectPrefillVersion: NOVEL_PROJECT_PREFILL_VERSION,
    };
    if (current) {
      if (
        current.title === input.title &&
        current.idea === input.idea &&
        JSON.stringify(current.setup) === JSON.stringify(setup)
      )
        return domainSuccess(current, [], { reused: true });
      return updateNovel(tx, context, current.id, { title: input.title, idea: input.idea, setup });
    }

    return createNovel(tx, context, {
      id: newId("nvl"),
      title: input.title,
      idea: input.idea,
      mode: "authored",
      setup,
      status: "draft",
    });
  });
}

/**
 * 删除一批小说及其章节事件、章节、设定集与小说记忆。
 *
 * 只删属于本项目且确实存在的 id，返回实际删除数；先查归属再在一个事务里按依赖顺序删。
 */
export function deleteNovels(db: MarkArtLandDb, context: OperationContext, ids: string[]) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const skeletonLock = skeletonSourceLockError(db, projectId);
  if (skeletonLock)
    return domainFailure(skeletonLock, "Skeleton generation is running; source is locked");
  const owned = db
    .select({ id: novels.id })
    .from(novels)
    .where(and(eq(novels.projectId, projectId), inArray(novels.id, [...new Set(ids)])))
    .all()
    .map((row) => row.id);
  if (owned.length === 0) return domainSuccess({ count: 0, deletedIds: [] });
  db.transaction((tx) => {
    const chapterIds = tx
      .select({ id: chapters.id })
      .from(chapters)
      .where(and(eq(chapters.projectId, projectId), inArray(chapters.novelId, owned)))
      .all()
      .map((row) => row.id);
    if (chapterIds.length > 0)
      tx.delete(chapterEvents)
        .where(
          and(eq(chapterEvents.projectId, projectId), inArray(chapterEvents.chapterId, chapterIds)),
        )
        .run();
    tx.delete(chapters)
      .where(and(eq(chapters.projectId, projectId), inArray(chapters.novelId, owned)))
      .run();
    tx.delete(storyBible)
      .where(and(eq(storyBible.projectId, projectId), inArray(storyBible.novelId, owned)))
      .run();
    tx.delete(novelMemory)
      .where(and(eq(novelMemory.projectId, projectId), inArray(novelMemory.novelId, owned)))
      .run();
    tx.delete(novels)
      .where(and(eq(novels.projectId, projectId), inArray(novels.id, owned)))
      .run();
  });
  return domainSuccess({ count: owned.length, deletedIds: owned }, [
    projectChange("novels", { projectId }),
  ]);
}

/**
 * 用给定章节整体替换某小说的全部章节（先删事件再删章节，然后插入新行）。
 *
 * 小说不属于本项目返回 `invalid_relation`；`inputs` 为空表示清空该小说的章节。
 * 返回值是写入的行（不是重读的库行）。
 */
export function replaceChapters(
  db: MarkArtLandDb | DbTransaction,
  context: OperationContext,
  novelId: string,
  inputs: ChapterInput[],
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const skeletonLock = skeletonSourceLockError(db, projectId);
  if (skeletonLock)
    return domainFailure(skeletonLock, "Skeleton generation is running; source is locked");
  if (!ownedNovel(db, projectId, novelId))
    return domainFailure("invalid_relation", "Novel does not belong to project");
  const values = inputs.map((input) => ({
    id: input.id ?? newId("ch"),
    novelId,
    projectId,
    index: input.index,
    title: input.title,
    content: input.content ?? "",
    wordCount: input.wordCount ?? 0,
    outline: input.outline ?? "",
    summary: input.summary ?? "",
    writeState: input.writeState ?? "idle",
    writeError: input.writeError ?? null,
    eventState: input.eventState ?? "idle",
    eventError: input.eventError ?? null,
  }));
  db.transaction((tx) => {
    const oldIds = tx
      .select({ id: chapters.id })
      .from(chapters)
      .where(and(eq(chapters.projectId, projectId), eq(chapters.novelId, novelId)))
      .all()
      .map((row) => row.id);
    if (oldIds.length > 0)
      tx.delete(chapterEvents)
        .where(
          and(eq(chapterEvents.projectId, projectId), inArray(chapterEvents.chapterId, oldIds)),
        )
        .run();
    tx.delete(chapters)
      .where(and(eq(chapters.projectId, projectId), eq(chapters.novelId, novelId)))
      .run();
    if (values.length > 0) tx.insert(chapters).values(values).run();
  });
  return domainSuccess(values, [projectChange("chapters", { projectId })]);
}

/** 往某小说追加章节，不动已有行；小说不属于本项目返回 `invalid_relation`。 */
export function appendChapters(
  db: MarkArtLandDb | DbTransaction,
  context: OperationContext,
  novelId: string,
  inputs: ChapterInput[],
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const skeletonLock = skeletonSourceLockError(db, projectId);
  if (skeletonLock)
    return domainFailure(skeletonLock, "Skeleton generation is running; source is locked");
  if (!ownedNovel(db, projectId, novelId))
    return domainFailure("invalid_relation", "Novel does not belong to project");
  const rows = inputs.map((input) => ({
    id: input.id ?? newId("ch"),
    novelId,
    projectId,
    index: input.index,
    title: input.title,
    content: input.content ?? "",
    wordCount: input.wordCount ?? 0,
    outline: input.outline ?? "",
    summary: input.summary ?? "",
    writeState: input.writeState ?? "idle",
    writeError: input.writeError ?? null,
    eventState: input.eventState ?? "idle",
    eventError: input.eventError ?? null,
  }));
  if (rows.length > 0) db.insert(chapters).values(rows).run();
  return domainSuccess(rows, [projectChange("chapters", { projectId })]);
}

/**
 * 删除可重新生成的章节：`writeState` 是 `idle`/`failed` 且内容为空的那些，返回删除数与 id。
 *
 * 只要正文有内容就不删；不是所有空章节都能删——正在写的（`running` 等）留着。
 */
export function deleteReplaceableChapters(
  db: MarkArtLandDb,
  context: OperationContext,
  novelId: string,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const skeletonLock = skeletonSourceLockError(db, projectId);
  if (skeletonLock)
    return domainFailure(skeletonLock, "Skeleton generation is running; source is locked");
  if (!ownedNovel(db, projectId, novelId))
    return domainFailure("invalid_relation", "Novel does not belong to project");
  const ids = db
    .select({ id: chapters.id })
    .from(chapters)
    .where(
      and(
        eq(chapters.projectId, projectId),
        eq(chapters.novelId, novelId),
        inArray(chapters.writeState, ["idle", "failed"]),
        eq(chapters.content, ""),
      ),
    )
    .all()
    .map((row) => row.id);
  if (ids.length > 0)
    db.delete(chapters)
      .where(and(eq(chapters.projectId, projectId), inArray(chapters.id, ids)))
      .run();
  return domainSuccess({ count: ids.length, deletedIds: ids }, [
    projectChange("chapters", { projectId }),
  ]);
}

/**
 * 更新章节；`patch.novelId` 给出时先校验目标小说归属，非法返回 `invalid_relation`。
 *
 * `id` 与 `projectId` 从 patch 里剔除，不允许通过这里改归属；章节不在本项目返回 `not_found`。
 */
export function updateChapter(
  db: MarkArtLandDb | DbTransaction,
  context: OperationContext,
  chapterId: string,
  patch: Partial<typeof chapters.$inferInsert>,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const skeletonLock = skeletonSourceLockError(db, projectId);
  // 来源锁保护正文和顺序；任务的状态/错误收口不改变骨架输入，必须仍能完成。
  const taskStatusOnly =
    context.source === "task" &&
    (context.actor === "worker" || context.actor === "system") &&
    Object.keys(patch).every((key) =>
      ["writeState", "writeError", "eventState", "eventError"].includes(key),
    );
  if (skeletonLock && !taskStatusOnly)
    return domainFailure(skeletonLock, "Skeleton generation is running; source is locked");
  const current = db
    .select()
    .from(chapters)
    .where(and(eq(chapters.projectId, projectId), eq(chapters.id, chapterId)))
    .get();
  if (!current) return domainFailure("not_found", "Chapter not found");
  if (patch.novelId && !ownedNovel(db, projectId, patch.novelId))
    return domainFailure("invalid_relation", "Novel does not belong to project");
  const { id: _id, projectId: _projectId, ...values } = patch;
  db.update(chapters)
    .set(values)
    .where(and(eq(chapters.projectId, projectId), eq(chapters.id, chapterId)))
    .run();
  const value = db
    .select()
    .from(chapters)
    .where(and(eq(chapters.projectId, projectId), eq(chapters.id, chapterId)))
    .get();
  if (!value) return domainFailure("operation_failed", "Chapter disappeared after update");
  return domainSuccess(value, [projectChange("chapters", { projectId, objectId: chapterId })]);
}

/** 删除一批章节（连同章节事件）；只删属于本项目且存在的 id，返回实际删除数与 id。 */
export function deleteChapters(db: MarkArtLandDb, context: OperationContext, ids: string[]) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const skeletonLock = skeletonSourceLockError(db, projectId);
  if (skeletonLock)
    return domainFailure(skeletonLock, "Skeleton generation is running; source is locked");
  const owned = db
    .select({ id: chapters.id })
    .from(chapters)
    .where(and(eq(chapters.projectId, projectId), inArray(chapters.id, [...new Set(ids)])))
    .all()
    .map((row) => row.id);
  if (owned.length === 0) return domainSuccess({ count: 0, deletedIds: [] });
  db.transaction((tx) => {
    tx.delete(chapterEvents)
      .where(and(eq(chapterEvents.projectId, projectId), inArray(chapterEvents.chapterId, owned)))
      .run();
    tx.delete(chapters)
      .where(and(eq(chapters.projectId, projectId), inArray(chapters.id, owned)))
      .run();
  });
  return domainSuccess({ count: owned.length, deletedIds: owned }, [
    projectChange("chapters", { projectId }),
  ]);
}

/** 清空本项目的设定集行，返回删除数（项目级整体删除，没有逐行归属校验）。 */
export function deleteStoryBible(db: MarkArtLandDb, context: OperationContext) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const result = db.delete(storyBible).where(eq(storyBible.projectId, projectId)).run();
  return domainSuccess({ count: result.changes }, [projectChange("story_bible", { projectId })]);
}

/** 清空本项目的小说记忆行，返回删除数。 */
export function deleteNovelMemory(db: MarkArtLandDb, context: OperationContext) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const result = db.delete(novelMemory).where(eq(novelMemory.projectId, projectId)).run();
  return domainSuccess({ count: result.changes }, [projectChange("novel_memory", { projectId })]);
}

/**
 * 整体替换章节事件：`scope.chapterId` 给出时只换该章，否则换项目内全部章节的事件。
 *
 * 关系非法（章节不属于本项目）由 `novelOrdering` 抛出，这里翻成 `invalid_relation` 并把原因透出。
 */
export function replaceChapterEvents(
  db: MarkArtLandDb,
  context: OperationContext,
  scope: { chapterId?: string },
  events: ChapterEventWriteInput[],
): DomainResult<string[]> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const skeletonLock = skeletonSourceLockError(db, projectId);
  if (skeletonLock)
    return domainFailure(skeletonLock, "Skeleton generation is running; source is locked");
  try {
    const ids = scope.chapterId
      ? replaceChapterEventsForChapter(db, projectId, scope.chapterId, events)
      : replaceProjectChapterEvents(db, projectId, events);
    return domainSuccess(ids, [projectChange("chapter_events", { projectId })]);
  } catch (error) {
    return domainFailure(
      "invalid_relation",
      error instanceof Error ? error.message : "Invalid chapter relation",
    );
  }
}

/**
 * 按故事顺序插入或更新章节事件（排序与重排规则在 `novelOrdering`）。
 *
 * 与 {@link replaceChapterEvents} 的区别是不清空既有事件；关系非法返回 `invalid_relation`。
 */
export function upsertChapterEvents(
  db: MarkArtLandDb,
  context: OperationContext,
  events: ChapterEventWriteInput[],
): DomainResult<string[]> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const skeletonLock = skeletonSourceLockError(db, projectId);
  if (skeletonLock)
    return domainFailure(skeletonLock, "Skeleton generation is running; source is locked");
  try {
    return domainSuccess(upsertChapterEventsInStoryOrder(db, projectId, events), [
      projectChange("chapter_events", { projectId }),
    ]);
  } catch (error) {
    return domainFailure(
      "invalid_relation",
      error instanceof Error ? error.message : "Invalid chapter relation",
    );
  }
}

/**
 * 删除章节事件并重排剩余事件序号，返回删除数；按 id 列表或按章节删除，实际删除在 `novelOrdering`。
 */
export function deleteChapterEvents(
  db: MarkArtLandDb,
  context: OperationContext,
  target: { ids?: string[]; chapterId?: string },
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const skeletonLock = skeletonSourceLockError(db, projectId);
  if (skeletonLock)
    return domainFailure(skeletonLock, "Skeleton generation is running; source is locked");
  return domainSuccess({ count: deleteChapterEventsAndResequence(db, projectId, target) }, [
    projectChange("chapter_events", { projectId }),
  ]);
}

/**
 * 写入项目设定集（每项目一行）：没有就插入，有就按 `version` compare-and-set 更新并把版本 +1。
 *
 * 传入字段优先，未传字段沿用当前行的值（`structured`/`content`/`state`/`errorReason`）。
 * 小说不属于本项目返回 `invalid_relation`。
 */
export function upsertStoryBible(
  db: MarkArtLandDb,
  context: OperationContext,
  input: Partial<typeof storyBible.$inferInsert> & { novelId: string },
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  if (!ownedNovel(db, projectId, input.novelId))
    return domainFailure("invalid_relation", "Novel does not belong to project");
  return db.transaction((tx) => {
    const current = tx.select().from(storyBible).where(eq(storyBible.projectId, projectId)).get();
    const row = {
      id: current?.id ?? input.id ?? newId("bib"),
      projectId,
      novelId: input.novelId,
      structured: input.structured ?? current?.structured ?? {},
      content: input.content ?? current?.content ?? "",
      state: input.state ?? current?.state ?? "idle",
      errorReason: input.errorReason ?? current?.errorReason ?? null,
      version: (current?.version ?? -1) + 1,
      updatedAt: input.updatedAt ?? now(),
    };
    if (current)
      tx.update(storyBible)
        .set(row)
        .where(
          and(
            eq(storyBible.projectId, projectId),
            eq(storyBible.id, current.id),
            eq(storyBible.version, current.version),
          ),
        )
        .run();
    else tx.insert(storyBible).values(row).run();
    return domainSuccess(row, [projectChange("story_bible", { projectId })]);
  });
}

/**
 * 写入小说记忆（每小说一行）：没有就插入，有就按 `version` compare-and-set 更新并 +1。
 *
 * 传入字段优先，未传字段沿用当前行；`lastChapterIndex` 缺省沿用当前值（新建时为 -1）。
 */
export function upsertNovelMemory(
  db: MarkArtLandDb,
  context: OperationContext,
  input: Partial<typeof novelMemory.$inferInsert> & { novelId: string },
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  if (!ownedNovel(db, projectId, input.novelId))
    return domainFailure("invalid_relation", "Novel does not belong to project");
  return db.transaction((tx) => {
    const current = tx
      .select()
      .from(novelMemory)
      .where(and(eq(novelMemory.projectId, projectId), eq(novelMemory.novelId, input.novelId)))
      .get();
    const row = {
      id: current?.id ?? input.id ?? newId("nmem"),
      projectId,
      novelId: input.novelId,
      rollingSynopsis: input.rollingSynopsis ?? current?.rollingSynopsis ?? "",
      keyFacts: input.keyFacts ?? current?.keyFacts ?? {},
      lastChapterIndex: input.lastChapterIndex ?? current?.lastChapterIndex ?? -1,
      tail: input.tail ?? current?.tail ?? "",
      version: (current?.version ?? -1) + 1,
      updatedAt: input.updatedAt ?? now(),
    };
    if (current)
      tx.update(novelMemory)
        .set(row)
        .where(and(eq(novelMemory.id, current.id), eq(novelMemory.version, current.version)))
        .run();
    else tx.insert(novelMemory).values(row).run();
    return domainSuccess(row, [projectChange("novel_memory", { projectId })]);
  });
}

/** 整体替换本项目的角色设定：先清空本项目行再写入；行 `projectId` 不符返回 `invalid_relation`。 */
export function replaceCharacterBios(
  db: MarkArtLandDb,
  context: OperationContext,
  rows: (typeof characterBios.$inferInsert)[],
) {
  return replaceCollection(db, context, characterBios, rows, "character_bios");
}
/** 整体替换本项目的世界观设定：先清空本项目行再写入。 */
export function replaceWorldbuilding(
  db: MarkArtLandDb,
  context: OperationContext,
  rows: (typeof worldbuilding.$inferInsert)[],
) {
  return replaceCollection(db, context, worldbuilding, rows, "worldbuilding");
}
/** 整体替换本项目的分集大纲：先清空本项目行再写入。 */
export function replaceEpisodeOutlines(
  db: MarkArtLandDb,
  context: OperationContext,
  rows: (typeof episodeOutlines.$inferInsert)[],
) {
  return replaceCollection(db, context, episodeOutlines, rows, "episode_outlines");
}

/** 按 id 写入一条角色设定；行不属于本项目返回 `invalid_relation`，id 属于别的项目按 `not_found` 拒绝。 */
export function upsertCharacterBio(
  db: MarkArtLandDb | DbTransaction,
  context: OperationContext,
  row: typeof characterBios.$inferInsert,
) {
  return upsertCollectionRow(db, context, characterBios, row, "character_bios");
}
/** 按 id 写入一条世界观设定；归属校验同 {@link upsertCharacterBio}。 */
export function upsertWorldbuilding(
  db: MarkArtLandDb | DbTransaction,
  context: OperationContext,
  row: typeof worldbuilding.$inferInsert,
) {
  return upsertCollectionRow(db, context, worldbuilding, row, "worldbuilding");
}
/** 按 id 写入一条分集大纲；归属校验同 {@link upsertCharacterBio}。 */
export function upsertEpisodeOutline(
  db: MarkArtLandDb | DbTransaction,
  context: OperationContext,
  row: typeof episodeOutlines.$inferInsert,
) {
  return upsertCollectionRow(db, context, episodeOutlines, row, "episode_outlines");
}
/** 按 id 删除角色设定；只删属于本项目的行，返回删除数。 */
export function deleteCharacterBios(db: MarkArtLandDb, context: OperationContext, ids: string[]) {
  return deleteCollectionRows(db, context, characterBios, ids, "character_bios");
}
/** 按 id 删除世界观设定；只删属于本项目的行。 */
export function deleteWorldbuilding(db: MarkArtLandDb, context: OperationContext, ids: string[]) {
  return deleteCollectionRows(db, context, worldbuilding, ids, "worldbuilding");
}
/** 按 id 删除分集大纲；只删属于本项目的行。 */
export function deleteEpisodeOutlines(db: MarkArtLandDb, context: OperationContext, ids: string[]) {
  return deleteCollectionRows(db, context, episodeOutlines, ids, "episode_outlines");
}

/**
 * 集合类表（角色/世界观/分集大纲/创作记忆）的公共形状：只约束共有列 `id` 与 `projectId`。
 * 用 drizzle 的表类型而不是裸 `any`，让这些列名与值进入编译期检查；列值保持 any 语义以免泛型列收窄误报。
 */
type CollectionTable = SQLiteTableWithColumns<{
  name: string;
  schema: string | undefined;
  columns: { id: SQLiteColumn<any>; projectId: SQLiteColumn<any> };
  dialect: "sqlite";
}>;

/**
 * 集合类表的通用 upsert：行必须带本项目 `projectId`，否则 `invalid_relation`。
 *
 * id 已被别的项目占用时按 `not_found` 拒绝（不是覆盖）——避免用 id 探测或改写他人数据。
 * `table` 由调用方传入具体表，字段形状是三者共有的 `id` + `projectId`。
 */
function upsertCollectionRow<T extends { id: string; projectId: string }>(
  db: MarkArtLandDb | DbTransaction,
  context: OperationContext,
  table: CollectionTable,
  row: T,
  domain: Parameters<typeof projectChange>[0],
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  if (row.projectId !== projectId)
    return domainFailure("invalid_relation", "Collection row belongs to another project");
  const current = db
    .select({ id: table.id, projectId: table.projectId })
    .from(table)
    .where(eq(table.id, row.id))
    .get();
  if (current && current.projectId !== projectId)
    return domainFailure("not_found", "Collection row not found");
  if (current) db.update(table).set(row).where(eq(table.id, row.id)).run();
  else db.insert(table).values(row).run();
  return domainSuccess(row, [projectChange(domain, { projectId, objectId: row.id })]);
}

/** 集合类表的通用按 id 删除：id 先去重，再按项目过滤，返回删除行数。 */
function deleteCollectionRows(
  db: MarkArtLandDb,
  context: OperationContext,
  table: CollectionTable,
  ids: string[],
  domain: Parameters<typeof projectChange>[0],
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const unique = [...new Set(ids)];
  if (unique.length === 0) return domainSuccess({ count: 0 });
  const result = db
    .delete(table)
    .where(and(eq(table.projectId, projectId), inArray(table.id, unique)))
    .run();
  return domainSuccess({ count: result.changes }, [projectChange(domain, { projectId })]);
}

/** 集合类表的整体替换：在事务里清空本项目行再写入；任一行 `projectId` 不符返回 `invalid_relation`。 */
function replaceCollection<T extends { id: string; projectId: string }>(
  db: MarkArtLandDb,
  context: OperationContext,
  table: CollectionTable,
  rows: T[],
  domain: Parameters<typeof projectChange>[0],
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  if (rows.some((row) => row.projectId !== projectId))
    return domainFailure("invalid_relation", "Collection row belongs to another project");
  db.transaction((tx) => {
    tx.delete(table).where(eq(table.projectId, projectId)).run();
    if (rows.length > 0) tx.insert(table).values(rows).run();
  });
  return domainSuccess(rows, [projectChange(domain, { projectId })]);
}

/**
 * 追加一条创作记忆（决策或记忆条目）。
 *
 * `id`、项目、创建/更新时间由这里生成，调用方只提供内容字段；写入后发 `creative_memory` 变更。
 */
export function createCreativeMemory(
  db: MarkArtLandDb | DbTransaction,
  context: OperationContext,
  input: Omit<typeof creativeMemory.$inferInsert, "id" | "projectId" | "createdAt" | "updatedAt">,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const timestamp = now();
  const row = { id: newId("mem"), projectId, ...input, createdAt: timestamp, updatedAt: timestamp };
  db.insert(creativeMemory).values(row).run();
  return domainSuccess(row, [projectChange("creative_memory", { projectId })]);
}

/** 按 id 删除创作记忆；只删属于本项目的行，返回删除数。 */
export function deleteCreativeMemory(db: MarkArtLandDb, context: OperationContext, ids: string[]) {
  return deleteCollectionRows(db, context, creativeMemory, ids, "creative_memory");
}
