import { type TaskEntrypoint, type TaskType, assertTaskCreatable } from "@markartland/shared";

export function assertTaskEntrypoint(type: TaskType, entrypoint: TaskEntrypoint): void {
  const policy = assertTaskCreatable({ type, entrypoint });
  if (!policy.ok) {
    throw new Error(`Task ${type} cannot be created from ${entrypoint}: ${policy.error.code}`);
  }
}
