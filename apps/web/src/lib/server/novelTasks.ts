import { type MarkArtLandDb, storyBible } from "@markartland/db";
import { newId, now } from "@markartland/shared";
import type { TaskCenter, TaskRow } from "@markartland/tasks";
import { eq } from "drizzle-orm";
import { defaultModelRefForKind } from "./defaultModels";

interface StoryBibleNovel {
  id: string;
  title: string;
}

export function enqueueStoryBibleGeneration(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  projectId: string,
  novel: StoryBibleNovel,
): TaskRow {
  markStoryBibleQueued(db, projectId, novel.id);
  return taskCenter.create({
    projectId,
    type: "story_bible_generation",
    relatedObject: { kind: "novel", id: novel.id },
    model: defaultModelRefForKind(db, projectId, "text"),
    description: `Generate story bible: ${novel.title}`,
  });
}

function markStoryBibleQueued(db: MarkArtLandDb, projectId: string, novelId: string): void {
  const existing = db.select().from(storyBible).where(eq(storyBible.projectId, projectId)).get();
  if (existing) {
    db.update(storyBible)
      .set({ state: "queued", errorReason: null, version: existing.version + 1, updatedAt: now() })
      .where(eq(storyBible.id, existing.id))
      .run();
    return;
  }

  db.insert(storyBible)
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
}
