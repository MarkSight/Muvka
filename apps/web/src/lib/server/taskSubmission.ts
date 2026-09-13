import type { CreateTaskInput, CreateTaskResult } from "@markartland/tasks";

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

/**
 * Scope-truth projection for creation-home task rows (首页会话式生成与项目选择
 * D-022, T-E04-F04-022). The creation scope is the ONLY ownership owner: the
 * task row's `scopeId` is derived from it and `projectId` is written purely as
 * the legacy NOT NULL compatibility column — never the other way around, and
 * never from a client-supplied projectId. Private scopes have no project, and
 * `tasks.project_id` is NOT NULL, so the established empty-string sentinel is
 * used (the scope audit already tolerates `""` as "no project projection").
 */
export function creationTaskScopeProjection(scope: {
  id: string;
  kind: string;
  projectId: string | null;
}): { scopeId: string; projectId: string } {
  if (scope.kind === "project") {
    if (!scope.projectId) throw new Error(`project_scope_missing_project: ${scope.id}`);
    return { scopeId: scope.id, projectId: scope.projectId };
  }
  return { scopeId: scope.id, projectId: "" };
}

/**
 * Build the TaskCenter input for one frozen generation request/attempt
 * (C-005). Both modalities ride this ONE task type and therefore the same
 * queue as every legacy generation worker — there is no second dispatch path.
 *
 * `maxRetries` stays 0 on purpose: D-025 makes a retry a NEW attempt row, and
 * re-running a dispatching/accepted attempt from the same row could submit a
 * paid provider job twice. The generations API owns retry-as-new-attempt.
 */
export function creationGenerationTaskInput(
  scope: { id: string; kind: string; projectId: string | null },
  ids: { requestId: string; attemptId: string },
): CreateTaskInput {
  const projection = creationTaskScopeProjection(scope);
  return {
    projectId: projection.projectId,
    scopeId: projection.scopeId,
    type: "creation_generation",
    relatedObject: { kind: "generation_request", id: ids.requestId },
    description: `creation generation ${ids.requestId}`,
    maxRetries: 0,
    payload: { requestId: ids.requestId, attemptId: ids.attemptId },
  };
}
