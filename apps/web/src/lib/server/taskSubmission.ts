/**
 * 任务提交响应的统一形状：所有生成入口都用它回报新建与复用。
 *
 * 数据通道：路由累加 `addTaskSubmission` → 返回给客户端 → 客户端 `summarizeTaskSubmission` 统计。
 * 字段含义：`taskIds` 是本次涉及的全部任务；`createdTaskIds` / `reusedTaskIds` 按是否命中判重拆开；
 * 只要复用过一次，`deduped` 就为 true。
 * 遗留兼容：老入口的 `taskId` / `state` / `reused` 仍保留在 `singleTaskSubmission` 的返回里，
 * 是超集而不是第二套契约（老调用方还在读）。
 */
import type { CreateTaskInput, CreateTaskResult } from "@markartland/tasks";

/** 任务提交响应；`createdTaskIds` 与 `reusedTaskIds` 互斥，合起来就是 `taskIds`。 */
export interface TaskSubmissionResponse {
  /** 本次涉及的全部任务 id（新建 + 复用）。 */
  taskIds: string[];
  /** 本次真正新建的任务 id。 */
  createdTaskIds: string[];
  /** 命中判重、复用了已有活动任务的任务 id。 */
  reusedTaskIds: string[];
  /** 是否至少复用过一次；批量提交里可能同时有新建与复用。 */
  deduped: boolean;
}

/** 空响应；三个数组各自独立，调用方可以直接 push。 */
export function emptyTaskSubmission(): TaskSubmissionResponse {
  return {
    taskIds: [],
    createdTaskIds: [],
    reusedTaskIds: [],
    deduped: false,
  };
}

/** 把一次入队结果累加进响应（原地修改）；命中复用会同时置 `deduped`。 */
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
 * 单对象提交，形状与批量提交一致。
 *
 * 所有生成入口——批量或单个——都用标准 {@link TaskSubmissionResponse} 回答，
 * 才能让客户端的 `summarizeTaskSubmission` 看到真实计数。老的 `taskId` / `state` / `reused`
 * 字段仍挂在返回上，因为旧调用方还在读；它们是超集，不是第二套契约。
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
 * 首页会话式生成的任务行投影（首页会话式生成与项目选择 D-022）。
 *
 * 创建 scope 是唯一的归属来源：任务行的 `scopeId` 由它推导，`projectId` 只作为遗留的
 * NOT NULL 兼容列写入——绝不反向，也绝不采用客户端传来的 projectId。私有 scope 没有项目，
 * 而 `tasks.project_id` 是 NOT NULL，因此用既有的空串哨兵值（scope 审计已接受空串表示无项目）。
 * 项目型 scope 缺 projectId 时抛 `project_scope_missing_project`。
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
 * 为一次冻结的生成请求/尝试构造任务中心输入（C-005）。
 * 两种模态共用这一个任务类型，因此也共用与所有遗留生成 worker 相同的队列——没有第二条派发路径。
 *
 * `maxRetries` 有意保持 0：按 D-025，重试是一条新的 attempt 行，从同一行重跑已派发/已接受的
 * 尝试可能把付费的 provider 作业提交两次；重试作为新尝试由 generations API 负责。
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
