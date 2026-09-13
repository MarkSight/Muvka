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
import { newId, now, projectChange } from "@markartland/shared";
import { and, eq, inArray } from "drizzle-orm";
import {
  type ChapterEventWriteInput,
  deleteChapterEventsAndResequence,
  replaceChapterEventsForChapter,
  replaceProjectChapterEvents,
  upsertChapterEventsInStoryOrder,
} from "../novelOrdering";
import {
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./contracts";

type NovelInput = Partial<typeof novels.$inferInsert> & { title: string };
type ChapterInput = Partial<typeof chapters.$inferInsert> & {
  novelId: string;
  index: number;
  title: string;
};

export type ChapterEventPatchInput = {
  action: "confirm" | "reject" | "unreject" | "edit";
  characters?: string[];
  coreEvent?: string;
  mainPlotRelevance?: number;
  informationDensity?: number;
  estimatedDurationSec?: number;
  emotionalIntensity?: number;
  adaptationValue?: number;
  notes?: string;
};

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

export function reorderNovelChapters(
  db: MarkArtLandDb,
  projectId: string,
  orderedChapterIds: string[],
): string[] {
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

function projectIdFrom(context: OperationContext): string | null {
  return context.projectId?.trim() || null;
}

function ownedNovel(db: MarkArtLandDb | DbTransaction, projectId: string, novelId: string) {
  return db
    .select()
    .from(novels)
    .where(and(eq(novels.projectId, projectId), eq(novels.id, novelId)))
    .get();
}

export function createNovel(
  db: MarkArtLandDb | DbTransaction,
  context: OperationContext,
  input: NovelInput,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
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

export function updateNovel(
  db: MarkArtLandDb | DbTransaction,
  context: OperationContext,
  novelId: string,
  patch: Partial<Omit<NovelInput, "id">>,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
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

export function deleteNovels(db: MarkArtLandDb, context: OperationContext, ids: string[]) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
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

export function replaceChapters(
  db: MarkArtLandDb,
  context: OperationContext,
  novelId: string,
  inputs: ChapterInput[],
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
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

export function appendChapters(
  db: MarkArtLandDb | DbTransaction,
  context: OperationContext,
  novelId: string,
  inputs: ChapterInput[],
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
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

export function deleteReplaceableChapters(
  db: MarkArtLandDb,
  context: OperationContext,
  novelId: string,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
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

export function updateChapter(
  db: MarkArtLandDb | DbTransaction,
  context: OperationContext,
  chapterId: string,
  patch: Partial<typeof chapters.$inferInsert>,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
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

export function deleteChapters(db: MarkArtLandDb, context: OperationContext, ids: string[]) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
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

export function deleteStoryBible(db: MarkArtLandDb, context: OperationContext) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const result = db.delete(storyBible).where(eq(storyBible.projectId, projectId)).run();
  return domainSuccess({ count: result.changes }, [projectChange("story_bible", { projectId })]);
}

export function deleteNovelMemory(db: MarkArtLandDb, context: OperationContext) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const result = db.delete(novelMemory).where(eq(novelMemory.projectId, projectId)).run();
  return domainSuccess({ count: result.changes }, [projectChange("novel_memory", { projectId })]);
}

export function replaceChapterEvents(
  db: MarkArtLandDb,
  context: OperationContext,
  scope: { chapterId?: string },
  events: ChapterEventWriteInput[],
): DomainResult<string[]> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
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

export function upsertChapterEvents(
  db: MarkArtLandDb,
  context: OperationContext,
  events: ChapterEventWriteInput[],
): DomainResult<string[]> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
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

export function deleteChapterEvents(
  db: MarkArtLandDb,
  context: OperationContext,
  target: { ids?: string[]; chapterId?: string },
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  return domainSuccess({ count: deleteChapterEventsAndResequence(db, projectId, target) }, [
    projectChange("chapter_events", { projectId }),
  ]);
}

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
        .where(
          and(
            eq(novelMemory.id, current.id),
            eq(novelMemory.version, current.version),
          ),
        )
        .run();
    else tx.insert(novelMemory).values(row).run();
    return domainSuccess(row, [projectChange("novel_memory", { projectId })]);
  });
}

export function replaceCharacterBios(
  db: MarkArtLandDb,
  context: OperationContext,
  rows: (typeof characterBios.$inferInsert)[],
) {
  return replaceCollection(db, context, characterBios, rows, "character_bios");
}
export function replaceWorldbuilding(
  db: MarkArtLandDb,
  context: OperationContext,
  rows: (typeof worldbuilding.$inferInsert)[],
) {
  return replaceCollection(db, context, worldbuilding, rows, "worldbuilding");
}
export function replaceEpisodeOutlines(
  db: MarkArtLandDb,
  context: OperationContext,
  rows: (typeof episodeOutlines.$inferInsert)[],
) {
  return replaceCollection(db, context, episodeOutlines, rows, "episode_outlines");
}

export function upsertCharacterBio(
  db: MarkArtLandDb | DbTransaction,
  context: OperationContext,
  row: typeof characterBios.$inferInsert,
) {
  return upsertCollectionRow(db, context, characterBios, row, "character_bios");
}
export function upsertWorldbuilding(
  db: MarkArtLandDb | DbTransaction,
  context: OperationContext,
  row: typeof worldbuilding.$inferInsert,
) {
  return upsertCollectionRow(db, context, worldbuilding, row, "worldbuilding");
}
export function upsertEpisodeOutline(
  db: MarkArtLandDb | DbTransaction,
  context: OperationContext,
  row: typeof episodeOutlines.$inferInsert,
) {
  return upsertCollectionRow(db, context, episodeOutlines, row, "episode_outlines");
}
export function deleteCharacterBios(db: MarkArtLandDb, context: OperationContext, ids: string[]) {
  return deleteCollectionRows(db, context, characterBios, ids, "character_bios");
}
export function deleteWorldbuilding(db: MarkArtLandDb, context: OperationContext, ids: string[]) {
  return deleteCollectionRows(db, context, worldbuilding, ids, "worldbuilding");
}
export function deleteEpisodeOutlines(db: MarkArtLandDb, context: OperationContext, ids: string[]) {
  return deleteCollectionRows(db, context, episodeOutlines, ids, "episode_outlines");
}

function upsertCollectionRow<T extends { id: string; projectId: string }>(
  db: MarkArtLandDb | DbTransaction,
  context: OperationContext,
  table: any,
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

function deleteCollectionRows(
  db: MarkArtLandDb,
  context: OperationContext,
  table: any,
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

function replaceCollection<T extends { projectId: string }>(
  db: MarkArtLandDb,
  context: OperationContext,
  table: any,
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

export function createCreativeMemory(
  db: MarkArtLandDb,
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

export function deleteCreativeMemory(db: MarkArtLandDb, context: OperationContext, ids: string[]) {
  return deleteCollectionRows(db, context, creativeMemory, ids, "creative_memory");
}
