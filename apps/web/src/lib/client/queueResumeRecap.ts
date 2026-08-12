import type { TaskRow } from "./taskQueueStore";

export const RESUME_RECAP_CAP = 20;
const LAST_SEEN_AT_PREFIX = "markartland.queueLastSeenAt.";

export function lastSeenAtKey(projectId: string): string {
  return `${LAST_SEEN_AT_PREFIX}${projectId}`;
}

export function readLastSeenAt(projectId: string): number | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(lastSeenAtKey(projectId));
    if (raw === null || raw.trim() === "") return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

export function writeLastSeenAt(projectId: string, ts: number): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(lastSeenAtKey(projectId), String(ts));
  } catch {
    // A denied or full local storage must not block the queue UI.
  }
}

export function computeRecap(
  tasks: readonly TaskRow[],
  lastSeenAt: number | null,
): { items: TaskRow[]; overflow: number } {
  if (lastSeenAt === null) return { items: [], overflow: 0 };

  const completed = tasks
    .filter(
      (task) =>
        task.endTime !== null &&
        task.endTime > lastSeenAt &&
        (task.state === "succeeded" || task.state === "failed" || task.state === "cancelled"),
    )
    .sort((a, b) => (b.endTime ?? 0) - (a.endTime ?? 0));

  return {
    items: completed.slice(0, RESUME_RECAP_CAP),
    overflow: Math.max(0, completed.length - RESUME_RECAP_CAP),
  };
}
