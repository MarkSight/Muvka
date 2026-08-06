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

/**
 * Single-object submission in the same shape as a batch one.
 *
 * Every generation entrypoint — batch or single — answers with the standard
 * {@link TaskSubmissionResponse} so the client's `summarizeTaskSubmission` sees
 * real counts. The legacy `taskId`/`state`/`reused` fields stay on the payload
 * because older callers still read them; they are a superset, not a second
 * contract.
 */
export function singleTaskSubmission(result: CreateTaskResult): TaskSubmissionResponse & {
  taskId: string;
  state: CreateTaskResult["task"]["state"];
  reused: boolean;
} {
  const submission = emptyTaskSubmission();
  addTaskSubmission(submission, result);
  return {
    ...submission,
    taskId: result.task.id,
    state: result.task.state,
    reused: result.reused,
  };
}
