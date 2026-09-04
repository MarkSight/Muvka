import { type MarkArtLandDb, chapters, tasks } from "@markartland/db";
import { newId } from "@markartland/shared";
import { ACTIVE_GENERATION_STATES } from "@markartland/shared/enums";
import { and, inArray } from "drizzle-orm";
import { updateChapter } from "./dataObjects/narrativeCommands";

const ACTIVE_TASK_STATES = ["pending", "running"];

const INTERRUPTED_WRITE_ERROR = "Chapter writing was interrupted before completion.";
const INTERRUPTED_EVENT_ERROR = "Chapter event extraction was interrupted before completion.";

export function repairStaleTextGenerationStates(db: MarkArtLandDb): {
  writeStates: number;
  eventStates: number;
} {
  const activeTasks = db
    .select({
      type: tasks.type,
      relatedObject: tasks.relatedObject,
    })
    .from(tasks)
    .where(inArray(tasks.state, ACTIVE_TASK_STATES))
    .all();

  const activeChapterWrites = new Set(
    activeTasks
      .filter(
        (task) =>
          task.type === "chapter_writing" &&
          task.relatedObject?.kind === "chapter" &&
          task.relatedObject.id,
      )
      .map((task) => task.relatedObject?.id as string),
  );
  const activeChapterEvents = new Set(
    activeTasks
      .filter(
        (task) =>
          task.type === "chapter_event_extraction" &&
          task.relatedObject?.kind === "chapter" &&
          task.relatedObject.id,
      )
      .map((task) => task.relatedObject?.id as string),
  );

  let writeStates = 0;
  let eventStates = 0;
  const rows = db
    .select({
      id: chapters.id,
      projectId: chapters.projectId,
      writeState: chapters.writeState,
      writeError: chapters.writeError,
      eventState: chapters.eventState,
      eventError: chapters.eventError,
    })
    .from(chapters)
    .where(and(inArray(chapters.writeState, [...ACTIVE_GENERATION_STATES])))
    .all();

  for (const row of rows) {
    if (!activeChapterWrites.has(row.id)) {
      updateChapter(
        db,
        { projectId: row.projectId, actor: "system", source: "recovery", operationId: newId("op") },
        row.id,
        {
          writeState: "failed",
          writeError: row.writeError?.trim() || INTERRUPTED_WRITE_ERROR,
        },
      );
      writeStates += 1;
    }
  }

  const eventRows = db
    .select({
      id: chapters.id,
      projectId: chapters.projectId,
      eventError: chapters.eventError,
    })
    .from(chapters)
    .where(inArray(chapters.eventState, [...ACTIVE_GENERATION_STATES]))
    .all();

  for (const row of eventRows) {
    if (!activeChapterEvents.has(row.id)) {
      updateChapter(
        db,
        { projectId: row.projectId, actor: "system", source: "recovery", operationId: newId("op") },
        row.id,
        {
          eventState: "failed",
          eventError: row.eventError?.trim() || INTERRUPTED_EVENT_ERROR,
        },
      );
      eventStates += 1;
    }
  }

  return { writeStates, eventStates };
}
