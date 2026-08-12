import { type MarkArtLandDb, chapterEvents, chapters } from "@markartland/db";
import { newId } from "@markartland/shared";
import { and, asc, eq, inArray } from "drizzle-orm";

type DbTransaction = Parameters<Parameters<MarkArtLandDb["transaction"]>[0]>[0];
type NovelDb = MarkArtLandDb | DbTransaction;

export type ChapterEventWriteInput = Partial<typeof chapterEvents.$inferInsert> & {
  coreEvent: string;
};

export type OrderedChapterEvent = typeof chapterEvents.$inferSelect & {
  chapterIndex: number;
  eventIndex: number;
};

export function selectChapterEventsInStoryOrder(
  db: MarkArtLandDb,
  projectId: string,
): OrderedChapterEvent[] {
  return db
    .select({
      id: chapterEvents.id,
      projectId: chapterEvents.projectId,
      chapterId: chapterEvents.chapterId,
      order: chapterEvents.order,
      chapterTitle: chapterEvents.chapterTitle,
      chapterContent: chapters.content,
      characters: chapterEvents.characters,
      coreEvent: chapterEvents.coreEvent,
      mainPlotRelevance: chapterEvents.mainPlotRelevance,
      informationDensity: chapterEvents.informationDensity,
      estimatedDurationSec: chapterEvents.estimatedDurationSec,
      emotionalIntensity: chapterEvents.emotionalIntensity,
      adaptationValue: chapterEvents.adaptationValue,
      notes: chapterEvents.notes,
      sourceStart: chapterEvents.sourceStart,
      sourceEnd: chapterEvents.sourceEnd,
      sourceQuote: chapterEvents.sourceQuote,
      confirmState: chapterEvents.confirmState,
      confirmedAt: chapterEvents.confirmedAt,
      chapterIndex: chapters.index,
      eventIndex: chapterEvents.order,
    })
    .from(chapterEvents)
    .innerJoin(chapters, eq(chapters.id, chapterEvents.chapterId))
    .where(eq(chapterEvents.projectId, projectId))
    .orderBy(asc(chapters.index), asc(chapterEvents.order), asc(chapterEvents.id))
    .all();
}

export function replaceChapterEventsForChapter(
  db: MarkArtLandDb,
  projectId: string,
  chapterId: string,
  events: ChapterEventWriteInput[],
): string[] {
  return db.transaction((tx) => {
    const chapter = requireProjectChapter(tx, projectId, chapterId);
    tx.delete(chapterEvents)
      .where(and(eq(chapterEvents.projectId, projectId), eq(chapterEvents.chapterId, chapterId)))
      .run();
    return events.map((event, order) => {
      const id = event.id ?? newId("evt");
      tx.insert(chapterEvents)
        .values(eventValues(projectId, chapter, event, id, order))
        .run();
      return id;
    });
  });
}

export function upsertChapterEventsInStoryOrder(
  db: MarkArtLandDb,
  projectId: string,
  events: ChapterEventWriteInput[],
): string[] {
  return db.transaction((tx) => events.map((event) => upsertOneChapterEvent(tx, projectId, event)));
}

export function replaceProjectChapterEvents(
  db: MarkArtLandDb,
  projectId: string,
  events: ChapterEventWriteInput[],
): string[] {
  return db.transaction((tx) => {
    tx.delete(chapterEvents).where(eq(chapterEvents.projectId, projectId)).run();
    return events.map((event) => upsertOneChapterEvent(tx, projectId, event));
  });
}

export function deleteChapterEventsAndResequence(
  db: MarkArtLandDb,
  projectId: string,
  target: { ids?: string[]; chapterId?: string },
): number {
  return db.transaction((tx) => {
    const ids = target.ids ?? [];
    const rows =
      ids.length > 0
        ? tx
            .select({ id: chapterEvents.id, chapterId: chapterEvents.chapterId })
            .from(chapterEvents)
            .where(and(eq(chapterEvents.projectId, projectId), inArray(chapterEvents.id, ids)))
            .all()
        : target.chapterId
          ? tx
              .select({ id: chapterEvents.id, chapterId: chapterEvents.chapterId })
              .from(chapterEvents)
              .where(
                and(
                  eq(chapterEvents.projectId, projectId),
                  eq(chapterEvents.chapterId, target.chapterId),
                ),
              )
              .all()
          : [];
    if (rows.length === 0) return 0;
    tx.delete(chapterEvents)
      .where(
        and(
          eq(chapterEvents.projectId, projectId),
          inArray(
            chapterEvents.id,
            rows.map((row) => row.id),
          ),
        ),
      )
      .run();
    for (const chapterId of new Set(rows.map((row) => row.chapterId))) {
      resequenceChapterEvents(tx, projectId, chapterId);
    }
    return rows.length;
  });
}

function upsertOneChapterEvent(
  db: NovelDb,
  projectId: string,
  event: ChapterEventWriteInput,
): string {
  const chapterId = event.chapterId?.trim();
  if (!chapterId) throw new Error("chapter_not_found");
  const chapter = requireProjectChapter(db, projectId, chapterId);
  const id = event.id ?? newId("evt");
  const found = db.select().from(chapterEvents).where(eq(chapterEvents.id, id)).get();
  if (found && found.projectId !== projectId) throw new Error("event_not_found");

  if (found) {
    db.delete(chapterEvents).where(eq(chapterEvents.id, id)).run();
    if (found.chapterId !== chapterId) {
      resequenceChapterEvents(db, projectId, found.chapterId);
    }
  }

  const siblings = db
    .select({ id: chapterEvents.id })
    .from(chapterEvents)
    .where(and(eq(chapterEvents.projectId, projectId), eq(chapterEvents.chapterId, chapterId)))
    .orderBy(asc(chapterEvents.order), asc(chapterEvents.id))
    .all();
  const requested = event.order;
  const position =
    typeof requested === "number" && Number.isInteger(requested)
      ? Math.max(0, Math.min(requested, siblings.length))
      : siblings.length;

  setTemporaryOrders(
    db,
    siblings.map((row) => row.id),
  );
  const merged = { ...found, ...event };
  db.insert(chapterEvents)
    .values(eventValues(projectId, chapter, merged, id, position))
    .run();
  const orderedIds = siblings.map((row) => row.id);
  orderedIds.splice(position, 0, id);
  setFinalOrders(db, orderedIds);
  return id;
}

function requireProjectChapter(db: NovelDb, projectId: string, chapterId: string) {
  const chapter = db
    .select({ id: chapters.id, title: chapters.title, index: chapters.index })
    .from(chapters)
    .where(and(eq(chapters.projectId, projectId), eq(chapters.id, chapterId)))
    .get();
  if (!chapter) throw new Error("chapter_not_found");
  return chapter;
}

function eventValues(
  projectId: string,
  chapter: { id: string; title: string },
  event: ChapterEventWriteInput,
  id: string,
  order: number,
): typeof chapterEvents.$inferInsert {
  return {
    id,
    projectId,
    chapterId: chapter.id,
    order,
    chapterTitle: chapter.title,
    characters: Array.isArray(event.characters) ? event.characters : [],
    coreEvent: String(event.coreEvent ?? ""),
    mainPlotRelevance: Number(event.mainPlotRelevance ?? 0),
    informationDensity: Number(event.informationDensity ?? 0),
    estimatedDurationSec: Math.max(0, Math.round(Number(event.estimatedDurationSec ?? 0))),
    emotionalIntensity: Number(event.emotionalIntensity ?? 0),
    adaptationValue: Number(event.adaptationValue ?? 0),
    notes: String(event.notes ?? ""),
    sourceStart: event.sourceStart ?? null,
    sourceEnd: event.sourceEnd ?? null,
    sourceQuote: String(event.sourceQuote ?? ""),
    confirmState: "pending",
    confirmedAt: null,
  };
}

function resequenceChapterEvents(db: NovelDb, projectId: string, chapterId: string): void {
  const rows = db
    .select({ id: chapterEvents.id })
    .from(chapterEvents)
    .where(and(eq(chapterEvents.projectId, projectId), eq(chapterEvents.chapterId, chapterId)))
    .orderBy(asc(chapterEvents.order), asc(chapterEvents.id))
    .all();
  setTemporaryOrders(
    db,
    rows.map((row) => row.id),
  );
  setFinalOrders(
    db,
    rows.map((row) => row.id),
  );
}

function setTemporaryOrders(db: NovelDb, ids: string[]): void {
  ids.forEach((id, index) => {
    db.update(chapterEvents)
      .set({ order: -(index + 1) })
      .where(eq(chapterEvents.id, id))
      .run();
  });
}

function setFinalOrders(db: NovelDb, ids: string[]): void {
  ids.forEach((id, order) => {
    db.update(chapterEvents).set({ order }).where(eq(chapterEvents.id, id)).run();
  });
}

/**
 * Chapters eligible for event extraction, in story order. Only chapters whose
 * writing has SUCCEEDED and whose content is non-empty qualify — extracting
 * from an unwritten/in-progress chapter yields "no extractable events" and
 * pollutes the timeline with spurious tasks. `skipped` carries the requested
 * chapters that are not ready so the caller can tell the user instead of
 * silently spinning a doomed task.
 */
export function selectChaptersForExtractionInStoryOrder(
  db: MarkArtLandDb,
  projectId: string,
  chapterIds: string[],
): {
  eligible: { id: string; title: string; index: number }[];
  skipped: { id: string; title: string; writeState: string }[];
} {
  if (chapterIds.length === 0) return { eligible: [], skipped: [] };
  const rows = db
    .select({
      id: chapters.id,
      title: chapters.title,
      index: chapters.index,
      writeState: chapters.writeState,
      content: chapters.content,
    })
    .from(chapters)
    .where(and(eq(chapters.projectId, projectId), inArray(chapters.id, chapterIds)))
    .orderBy(asc(chapters.index))
    .all();
  const eligible: { id: string; title: string; index: number }[] = [];
  const skipped: { id: string; title: string; writeState: string }[] = [];
  for (const row of rows) {
    if (row.writeState === "succeeded" && row.content.trim().length > 0) {
      eligible.push({ id: row.id, title: row.title, index: row.index });
    } else {
      skipped.push({ id: row.id, title: row.title, writeState: row.writeState });
    }
  }
  return { eligible, skipped };
}

export function selectProjectChaptersInStoryOrder(
  db: MarkArtLandDb,
  projectId: string,
): { id: string; index: number; title: string }[] {
  return db
    .select({ id: chapters.id, index: chapters.index, title: chapters.title })
    .from(chapters)
    .where(eq(chapters.projectId, projectId))
    .orderBy(asc(chapters.index), asc(chapters.id))
    .all();
}

export function assertChapterWritingAllowed(
  db: MarkArtLandDb,
  projectId: string,
  chapterIds: string[],
  instruction?: string,
): void {
  if (chapterIds.length === 0) throw new Error("invalid_input");
  const requested = db
    .select({
      id: chapters.id,
      index: chapters.index,
      writeState: chapters.writeState,
      content: chapters.content,
    })
    .from(chapters)
    .where(and(eq(chapters.projectId, projectId), inArray(chapters.id, chapterIds)))
    .orderBy(asc(chapters.index))
    .all();
  if (requested.length !== chapterIds.length) throw new Error("chapter_not_found");

  const isRework = !!instruction?.trim();
  if (isRework) {
    const invalid = requested.find((chapter) => chapter.writeState !== "succeeded");
    if (invalid) throw new Error("chapter_rework_requires_written_chapter");
    return;
  }

  const firstUnfinished = db
    .select({ id: chapters.id, index: chapters.index })
    .from(chapters)
    .where(and(eq(chapters.projectId, projectId), inArray(chapters.writeState, ["idle", "failed"])))
    .orderBy(asc(chapters.index))
    .get();
  if (!firstUnfinished) throw new Error("no_writable_chapter");
  if (requested.length !== 1 || requested[0]?.id !== firstUnfinished.id) {
    throw new Error("chapter_sequence_blocked");
  }
}
