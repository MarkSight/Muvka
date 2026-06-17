import type { CreateTaskResult } from "@markartland/tasks";

export interface TaskSubmissionResponse {
  taskIds: string[];
  createdTaskIds: string[];
  reusedTaskIds: string[];
  deduped: boolean;
}

export function emptyTaskSubmission(): TaskSubmissionResponse {
  return {
    taskIds: [],
    createdTaskIds: [],
    reusedTaskIds: [],
    deduped: false,
  };
}

export function addTaskSubmission(
  response: TaskSubmissionResponse,
  result: CreateTaskResult,
): void {
  response.taskIds.push(result.task.id);
  if (result.reused) {
    response.reusedTaskIds.push(result.task.id);
    response.deduped = true;
  } else {
    response.createdTaskIds.push(result.task.id);
  }
}
