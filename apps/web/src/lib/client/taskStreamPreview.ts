export interface TaskStreamPreviewTask {
  type: string;
  state: string;
  relatedObject: { kind: string; id: string } | null;
}

export function taskLiveStreamKey(task: TaskStreamPreviewTask, projectId: string): string | null {
  if (!isTaskUnfinished(task)) return null;
  return taskStreamKey(task, projectId);
}

export function taskStreamKey(task: TaskStreamPreviewTask, projectId: string): string | null {
  const id = task.relatedObject?.id;
  switch (task.type) {
    case "chapter_writing":
      return id ? `chapter:${id}` : null;
    case "story_bible_generation":
      return id ? `bible:${id}` : null;
    case "chapter_outline_generation":
      return id ? `outline:${id}` : null;
    case "chapter_event_extraction":
      return id ? `events:${id}` : null;
    case "asset_extraction":
      return `assets:${projectId}`;
    default:
      return null;
  }
}

export function isTaskUnfinished(task: Pick<TaskStreamPreviewTask, "state">): boolean {
  return task.state === "pending" || task.state === "running";
}

export function formatTaskStreamItem(item: unknown): { primary: string; secondary: string } | null {
  if (!item || typeof item !== "object") return null;
  const row = item as Record<string, unknown>;
  return {
    primary: firstString(row.title, row.coreEvent, row.name) || JSON.stringify(row),
    secondary: firstString(row.outline, row.description, row.notes),
  };
}

function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return "";
}
