import { type ProjectChange, projectChange } from "@markartland/shared";

/**
 * A task change is only the trigger for project-scoped query invalidation.
 * The client invalidation owner decides which active project queries refresh.
 */
export function taskProjectChanges(projectId: string): ProjectChange[] {
  return [projectChange("tasks", { projectId })];
}
