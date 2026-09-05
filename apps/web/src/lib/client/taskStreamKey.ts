import { generationStreamKey } from "@/lib/generationStreamKey";
import type { TaskRow } from "./taskQueueStore";

type RelatedObject = TaskRow["relatedObject"];

/**
 * Maps a queued task to the generation-stream key its worker publishes to, so
 * a task-queue card can tail the live text instead of just showing a spinner.
 * Mirrors the exact key construction at each task's generation site (see
 * apps/web/src/lib/server/workers.ts and creativeDocumentTasks.ts) — returns
 * null for task types that don't stream text (image/video jobs, exports,
 * etc.), which callers treat as "no live preview available".
 */
export function taskStreamKey(
  task: Pick<TaskRow, "type" | "projectId" | "relatedObject">,
): string | null {
  const related = task.relatedObject;
  switch (task.type) {
    case "story_bible_generation":
      return related ? generationStreamKey.bible(related.id) : null;
    case "chapter_outline_generation":
      return related ? generationStreamKey.outline(related.id) : null;
    case "chapter_writing":
      return related ? generationStreamKey.chapter(related.id) : null;
    case "chapter_event_extraction":
      return related ? generationStreamKey.events(related.id) : null;
    case "asset_extraction":
      return generationStreamKey.assets(task.projectId);
    case "creative_document_generation":
      return creativeDocumentStreamKey(task.projectId, related);
    default:
      return null;
  }
}

function creativeDocumentStreamKey(projectId: string, related: RelatedObject): string | null {
  if (!related) return null;
  switch (related.kind) {
    case "script_workspace":
      // id is `${projectId}:skeleton` or `${projectId}:strategy`.
      return related.id.endsWith(":strategy")
        ? generationStreamKey.strategy(projectId)
        : generationStreamKey.skeleton(projectId);
    case "script_episode":
      return generationStreamKey.episodeScript(related.id);
    case "episode_workspace":
      // id is `${scriptEpisodeId}:shooting_plan` — the stream itself is keyed
      // by the episode id alone.
      return generationStreamKey.shootingPlan(related.id.replace(/:shooting_plan$/, ""));
    case "storyboard_table":
      return generationStreamKey.storyboard(related.id);
    default:
      return null;
  }
}
