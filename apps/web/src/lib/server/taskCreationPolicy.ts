/**
 * Web 侧的任务创建门禁与工作流绑定解析：入队前在这里统一挡住被禁用的任务类型与错误入口。
 *
 * 边界：类型与入口的合法性判定在 `@markartland/shared` 的 `assertTaskCreatable`，本模块只做抛错适配，
 * 不复制共享层的策略枚举（`taskCreationPolicy.test.ts` 用源码断言钉住这一点）。
 * 工作流绑定按项目场景解析，解析不到不阻塞创建（`strict` 例外）。
 * 被 `apps/web/src/lib/server/taskCreationPolicy.test.ts` 按源码文本扫描：不得出现共享层
 * 拒绝错误 code 的字面量（源码与注释都算）。
 */
import { type MarkArtLandDb, eq, projects } from "@markartland/db";
import {
  type TaskEntrypoint,
  type TaskType,
  assertTaskCreatable,
  resolveWorkflowTaskBinding,
  workflowTaskBindingCandidates,
} from "@markartland/shared";
import { auditOwner } from "./audit/auditOwner";
import { resolveProjectScenario } from "./scenarios";

/**
 * 唯一入口门禁：调共享层的 `assertTaskCreatable`，不通过就抛带错误 code 的普通 `Error`。
 * 所有 web 侧任务创建者（路由、agent、worker 内部入队）在新建任务前都要先过这里。
 */
export function assertTaskEntrypoint(type: TaskType, entrypoint: TaskEntrypoint): void {
  const policy = assertTaskCreatable({ type, entrypoint });
  if (!policy.ok) {
    throw new Error(`Task ${type} cannot be created from ${entrypoint}: ${policy.error.code}`);
  }
}

/**
 * 按项目场景解析任务应绑定的工作流节点（可带审核门）。
 *
 * 返回值：`{}` 表示没有绑定——场景没有该类型的候选节点，或候选存在但没有匹配项。
 * 非 strict 时无绑定不阻塞创建；`strict: true` 且候选存在却匹配不到时抛 `workflow_task_unbound`。
 * 候选为空（场景没有对象工作流）时 strict 也不抛：老任务类型仍然可以通过。
 */
export function resolveProjectTaskBinding(
  db: MarkArtLandDb,
  projectId: string,
  input: {
    type: TaskType;
    relatedObjectKind?: string | null;
    providerKind?: "text" | "image" | "video" | "tts" | null;
    strict?: boolean;
  },
): { workflowNodeId?: string; workflowReviewGateId?: string | null } {
  const projectType =
    db
      .select({ projectType: projects.projectType })
      .from(projects)
      .where(eq(projects.id, projectId))
      .get()?.projectType ?? null;
  const scenario = resolveProjectScenario(db, projectType);
  const candidates = workflowTaskBindingCandidates(scenario, input.type);
  if (candidates.length === 0) {
    traceWorkflowTaskBinding(projectId, input, "no_candidates", []);
    return {};
  }
  const resolved = resolveWorkflowTaskBinding(scenario, {
    taskType: input.type,
    relatedObjectKind: input.relatedObjectKind,
    providerKind: input.providerKind,
  });
  if (!resolved) {
    traceWorkflowTaskBinding(
      projectId,
      input,
      "unmatched",
      candidates.map((candidate) => candidate.node.id),
    );
    if (input.strict) {
      throw new Error(
        `Task ${input.type} is not bound to this scenario object: workflow_task_unbound`,
      );
    }
    return {};
  }
  traceWorkflowTaskBinding(
    projectId,
    input,
    "bound",
    candidates.map((candidate) => candidate.node.id),
    resolved.node.id,
    resolved.node.reviewGateId,
  );
  return {
    workflowNodeId: resolved.node.id,
    workflowReviewGateId: resolved.node.reviewGateId,
  };
}

/**
 * 写一条 `workflow_task_binding` 审计事件，记录候选节点、命中节点与结果。
 * 审计是旁路：这里的异常一律吞掉（Observer isolation），不能让诊断信息影响任务创建。
 */
function traceWorkflowTaskBinding(
  projectId: string,
  input: {
    type: TaskType;
    relatedObjectKind?: string | null;
    providerKind?: "text" | "image" | "video" | "tts" | null;
  },
  outcome: "bound" | "unmatched" | "no_candidates",
  candidateNodeIds: string[],
  workflowNodeId: string | null = null,
  workflowReviewGateId: string | null = null,
): void {
  try {
    auditOwner.event("workflow_task_binding", {
      projectId,
      taskType: input.type,
      relatedObjectKind: input.relatedObjectKind ?? null,
      providerKind: input.providerKind ?? null,
      candidateNodeIds,
      workflowNodeId,
      workflowReviewGateId,
      outcome,
    });
  } catch {
    // Observer isolation：绑定诊断绝不能反过来打断任务创建。
  }
}
