import type { MarkArtLandDb } from "@markartland/db";
import type { TaskRow } from "@markartland/tasks";
import { applyTaskTerminalEffects } from "./taskTerminalEffects";

/**
 * Reconcile the related object's state when a task ends in `failed`.
 *
 * Workers set their own target to `failed` inside their catch block, so in the
 * normal case this is a no-op (the transition helpers return `reused` when the
 * row is already in the target state). It exists for the failures that happen
 * BEFORE the worker reaches its first state transition — a missing
 * `relatedObject`, a row deleted between enqueue and dispatch, an empty prompt,
 * a provider that cannot be resolved. Those throw out of the worker's preflight,
 * so the task row goes `failed` while the asset / storyboard / track stays at
 * `queued` forever: the UI shows a permanently queued card with no error, and
 * nothing ever retries it.
 *
 * Compatibility entrypoint for focused tests and older internal imports. The
 * policy and all writes are owned by {@link applyTaskTerminalEffects}; the live
 * `onTaskChange` hook calls that unified owner directly.
 */
export function applyTaskFailureEffects(db: MarkArtLandDb, task: TaskRow): void {
  if (task.state !== "failed") return;
  applyTaskTerminalEffects(db, task);
}
