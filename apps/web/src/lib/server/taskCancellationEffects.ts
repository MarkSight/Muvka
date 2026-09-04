import type { MarkArtLandDb } from "@markartland/db";
import type { TaskRow } from "@markartland/tasks";
import { applyTaskTerminalEffects } from "./taskTerminalEffects";

/** Compatibility entrypoint; the live task-change hook uses the unified owner. */
export function applyTaskCancellationEffects(db: MarkArtLandDb, task: TaskRow): void {
  if (task.state !== "cancelled") return;
  applyTaskTerminalEffects(db, task);
}
