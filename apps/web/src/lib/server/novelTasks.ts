import { type MarkArtLandDb, storyBible } from "@markartland/db";
import { newId, now } from "@markartland/shared";
import type { CreateTaskResult, TaskCenter, TaskRow } from "@markartland/tasks";
import { and, eq } from "drizzle-orm";
import { defaultModelRefForKind } from "./defaultModels";
import { assertTaskEntrypoint } from "./taskCreationPolicy";

interface StoryBibleNovel {
  id: string;
  title: string;
}

interface ChapterOutlineNovel {
  id: string;
  title: string;
  append: boolean;
  count?: number;
}

interface ChapterWritingTarget {
  id: string;
  novelId?: string;
  title: string;
  index: number;
  chain: boolean;
  instruction?: string;
}

export function enqueueStoryBibleGeneration(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  projectId: string,
  novel: StoryBibleNovel,
): TaskRow {
  return enqueueStoryBibleGenerationResult(db, taskCenter, projectId, novel).task;
}

export function enqueueStoryBibleGenerationResult(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  projectId: string,
  novel: StoryBibleNovel,
): CreateTaskResult {
  assertTaskEntrypoint("story_bible_generation", "page_route");
  const result = taskCenter.createOrReuseActive({
    projectId,
    type: "story_bible_generation",
    relatedObject: { kind: "novel", id: novel.id },
    model: defaultModelRefForKind(db, projectId, "text"),
    description: `Generate story bible: ${novel.title}`,
    payload: {
      desc: { key: "story_bible", params: { title: novel.title } },
    },
  });
  if (!result.reused) markStoryBibleQueued(db, projectId, novel.id);
  return result;
}

export function enqueueChapterOutlineGeneration(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  projectId: string,
  novel: ChapterOutlineNovel,
): TaskRow {
  return enqueueChapterOutlineGenerationResult(db, taskCenter, projectId, novel).task;
}

export function enqueueChapterOutlineGenerationResult(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  projectId: string,
  novel: ChapterOutlineNovel,
): CreateTaskResult {
  assertTaskEntrypoint("chapter_outline_generation", "page_route");
  return taskCenter.createOrReuseActive({
    projectId,
    type: "chapter_outline_generation",
    relatedObject: { kind: "novel", id: novel.id },
    model: defaultModelRefForKind(db, projectId, "text"),
    description: `${novel.append ? "Extend" : "Generate"} chapter outline: ${novel.title}`,
    payload: {
      append: novel.append,
      count: novel.count,
      desc: {
        key: novel.append ? "chapter_outline_extend" : "chapter_outline",
        params: { title: novel.title },
      },
    },
    maxRetries: 0,
  });
}

export function enqueueChapterWriting(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  projectId: string,
  chapter: ChapterWritingTarget,
): TaskRow {
  return enqueueChapterWritingResult(db, taskCenter, projectId, chapter).task;
}

export function enqueueChapterWritingResult(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  projectId: string,
  chapter: ChapterWritingTarget,
): CreateTaskResult {
  assertTaskEntrypoint("chapter_writing", "page_route");
  return taskCenter.createOrReuseActive({
    projectId,
    type: "chapter_writing",
    relatedObject: { kind: "chapter", id: chapter.id },
    model: defaultModelRefForKind(db, projectId, "text"),
    description: `Write chapter ${chapter.index + 1}: ${chapter.title}`,
    payload: {
      desc: {
        key: "chapter_writing",
        params: { index: chapter.index + 1, title: chapter.title },
      },
      chain: chapter.chain,
      ...(chapter.novelId ? { novelId: chapter.novelId } : {}),
      ...(chapter.instruction ? { instruction: chapter.instruction } : {}),
    },
  });
}

function markStoryBibleQueued(db: MarkArtLandDb, projectId: string, novelId: string): void {
  db.transaction((tx) => {
    const existing = tx.select().from(storyBible).where(eq(storyBible.projectId, projectId)).get();
    if (existing) {
      tx.update(storyBible)
        .set({ state: "queued", version: existing.version + 1, updatedAt: now() })
        .where(and(eq(storyBible.projectId, projectId), eq(storyBible.id, existing.id)))
        .run();
      return;
    }

    tx.insert(storyBible)
      .values({
        id: newId("bible"),
        projectId,
        novelId,
        structured: {},
        content: "",
        state: "queued",
        errorReason: null,
        version: 0,
        updatedAt: now(),
      })
      .run();
  });
}
