import { type MarkArtLandDb, chapterEvents, chapters } from "@markartland/db";
import { and, asc, eq, inArray } from "drizzle-orm";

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
      characters: chapterEvents.characters,
      coreEvent: chapterEvents.coreEvent,
      mainPlotRelevance: chapterEvents.mainPlotRelevance,
      informationDensity: chapterEvents.informationDensity,
      estimatedDurationSec: chapterEvents.estimatedDurationSec,
      emotionalIntensity: chapterEvents.emotionalIntensity,
      adaptationValue: chapterEvents.adaptationValue,
      notes: chapterEvents.notes,
      chapterIndex: chapters.index,
      eventIndex: chapterEvents.order,
    })
    .from(chapterEvents)
    .innerJoin(chapters, eq(chapters.id, chapterEvents.chapterId))
    .where(eq(chapterEvents.projectId, projectId))
    .orderBy(asc(chapters.index), asc(chapterEvents.order))
    .all();
}

export function selectChaptersForExtractionInStoryOrder(
  db: MarkArtLandDb,
  projectId: string,
  chapterIds: string[],
): { id: string; title: string; index: number }[] {
  if (chapterIds.length === 0) return [];
  return db
    .select({ id: chapters.id, title: chapters.title, index: chapters.index })
    .from(chapters)
    .where(and(eq(chapters.projectId, projectId), inArray(chapters.id, chapterIds)))
    .orderBy(asc(chapters.index))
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
    .where(
      and(eq(chapters.projectId, projectId), inArray(chapters.writeState, ["idle", "failed"])),
    )
    .orderBy(asc(chapters.index))
    .get();
  if (!firstUnfinished) throw new Error("no_writable_chapter");
  if (requested.length !== 1 || requested[0]?.id !== firstUnfinished.id) {
    throw new Error("chapter_sequence_blocked");
  }
}
