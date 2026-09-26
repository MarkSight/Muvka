/**
 * 工作流评审门禁：判断场景声明的 gate 是否已被证据满足，供受保护入口在动手前拦截。
 *
 * 数据通道：`ProjectWorkflowView`（场景定义 + 项目任务）→ 本模块 → 交付门禁断言
 * （`deliveryGateAssertion`）；可选传入交付质量读模型 `QualityReadModel`，用媒体实测证据替代人工评审记录判定。
 * 边界：只评估，不写库、不创建评审任务；`review_note` 由实现评审节点能力的任务写入。
 *
 * 不变量：
 *   1. 通过证据只认 `review_note` 类型且已成功的任务，生成类任务成功不算评审通过；
 *   2. 门禁按 `requiredBefore` 与目标对象取交集筛选，交集为空的门禁不参与本次评估；
 *   3. 场景里没有可派发评审节点的门禁永不阻塞（原因记为 `review_unreachable`）。
 *
 * 被 `apps/web/src/lib/server/workflowReviewGate.test.ts` 按源码文本扫描：要求本模块集中评估门禁，
 * 且「只认成功的评审记录」这条判据要留在实现里（不能只写在注释里）。
 */

import type { MarkArtLandDb } from "@markartland/db";
import type { QualityReadModel } from "./deliveryQualityReadModel";
import {
  type ProjectWorkflowView,
  type WorkflowTaskRef,
  readProjectWorkflowView,
} from "./projectWorkflowView";

/** 单个门禁的评估结果：约束了哪些对象、命中了哪些目标、判定结果与依据。 */
export interface WorkflowReviewGateStatus {
  id: string;
  label: string;
  /** 门禁评审的对象类型列表（场景声明，如 `video_track`）。 */
  objectIds: string[];
  /** 必须先过该门的对象类型列表；同时用来判断门禁是否与本次目标相关。 */
  requiredBefore: string[];
  /** 本次评估实际命中的目标类型：`targetObjectIds` 为空时等于 `requiredBefore`，否则是两者的交集。 */
  appliesToTargets: string[];
  /** 带该门禁 id 的证据任务 id，不论成功与否，用于解释「为什么没过」。 */
  evidenceTaskIds: string[];
  satisfied: boolean;
  /**
   * 判定依据：
   * `review_note_succeeded` / `review_missing` 是遗留的评审记录路径；
   * `quality_*` 是质量读模型路径（有读模型时优先）；
   * `review_unreachable` 表示场景没配可派发的评审节点，按不阻塞处理。
   */
  reason:
    | "review_note_succeeded"
    | "review_missing"
    | "review_unreachable"
    // G-03：有质量读模型时，媒体实测证据优先于人工评审记录。
    | "quality_passed"
    | "quality_failed"
    | "quality_uncertain";
}

/** 一次门禁评估的结果：是否阻塞、评估了哪些目标、每个相关门禁的状态。 */
export interface WorkflowReviewGateEvaluation {
  blocked: boolean;
  targetObjectIds: string[];
  gates: WorkflowReviewGateStatus[];
}

/**
 * 门禁未通过时 Assert 版本抛出的错误。
 *
 * `code` 固定为 `workflow_review_gate_blocked`，调用方据此返回稳定的错误码；完整评估结果挂在
 * `evaluation` 上，路由可以把它原样带给前端解释被哪个门禁挡住。
 */
export class WorkflowReviewGateError extends Error {
  readonly code = "workflow_review_gate_blocked";

  constructor(readonly evaluation: WorkflowReviewGateEvaluation) {
    super("workflow_review_gate_blocked");
    this.name = "WorkflowReviewGateError";
  }
}

/**
 * 读项目工作流视图后评估门禁，供带 `projectId` 的调用点使用。
 *
 * 传了质量读模型时由读模型判定通过与否：必需的检查项全部通过才算过；`review_note` 仍记进
 * `evidenceTaskIds` 供审计，但不能推翻当前媒体证据。
 */
export function evaluateProjectWorkflowReviewGates(
  db: MarkArtLandDb,
  projectId: string,
  targetObjectIds: string[] = [],
  qualityReadModel?: QualityReadModel,
): WorkflowReviewGateEvaluation {
  return evaluateWorkflowReviewGates(
    readProjectWorkflowView(db, projectId),
    targetObjectIds,
    qualityReadModel,
  );
}

/**
 * 从内存中的工作流视图评估门禁，是带库版本与断言版本的共同实现。
 *
 * `targetObjectIds` 为空表示评估全部门禁，否则只评估 `requiredBefore` 与之有交集的门禁
 * （交集为空的门禁整条不出现在结果里，因而也不会阻塞）；此时成功返回 `gates: []`、`blocked: false`。
 *
 * 判定优先顺序：
 *   1. 场景不可达的门禁直接算过（`review_unreachable`）；
 *   2. 传了质量读模型时按读模型判定：无必需项或全部通过为 `quality_passed`，有明确失败为
 *      `quality_failed`，其余（检查未跑或结论未知）为 `quality_uncertain`——后两者都阻塞；
 *   3. 都没有时走遗留路径，按是否存在成功的评审记录判定。
 */
export function evaluateWorkflowReviewGates(
  view: ProjectWorkflowView,
  targetObjectIds: string[] = [],
  qualityReadModel?: QualityReadModel,
): WorkflowReviewGateEvaluation {
  const targetSet = new Set(targetObjectIds);
  const gates = view.reviewGates
    .map((gate) => {
      const appliesToTargets =
        targetSet.size === 0
          ? gate.requiredBefore
          : gate.requiredBefore.filter((objectId) => targetSet.has(objectId));
      // 目标为空时按门禁自身的 `requiredBefore` 报「适用于哪些」；没有交集的门禁整条丢掉，
      // 否则断言版本会为与本次交付无关的门禁抛错。
      if (targetSet.size > 0 && appliesToTargets.length === 0) return null;

      const evidenceTasks = view.tasks.filter((task) => task.workflowReviewGateId === gate.id);
      const reviewNoteExists = evidenceTasks.some(isSucceededReviewNoteTask);
      // 场景里没有任何评审节点指向这个门禁，就永远收不到证据。把它报成 `review_missing` 会
      // 永久堵住受保护入口、看起来还像用户的问题；这其实是场景配置问题，所以单列原因且不阻塞。
      const reachable = reviewNodeExists(view, gate.id);

      let satisfied: boolean;
      let reason: WorkflowReviewGateStatus["reason"];

      if (!reachable) {
        // 不可达门禁不再看质量与评审记录，一律不阻塞。
        satisfied = true;
        reason = "review_unreachable";
      } else if (qualityReadModel) {
        // 有质量读模型时以它为准；评审记录仍留在 `evidenceTaskIds` 里，但不参与判定。
        const requiredGates = qualityReadModel.gates.filter((g) => g.required);

        if (requiredGates.length === 0) {
          // 没有必需检查项时视为通过，避免门禁因为「没配检查」而永久阻塞。
          satisfied = true;
          reason = "quality_passed";
        } else {
          const allPassed = requiredGates.every((g) => g.passed);
          if (allPassed) {
            satisfied = true;
            reason = "quality_passed";
          } else {
            // 区分「明确失败」和「还没结论」：前者前端显示失败原因，后者提示重跑检查。
            const hasFail = requiredGates.some(
              (g) => !g.passed && g.evidence.some((e) => e.verdict === "fail"),
            );
            if (hasFail) {
              satisfied = false;
              reason = "quality_failed";
            } else {
              satisfied = false;
              reason = "quality_uncertain";
            }
          }
        }
      } else {
        // 遗留路径：没有质量读模型时只看有没有成功的评审记录。
        satisfied = reviewNoteExists;
        reason = reviewNoteExists ? "review_note_succeeded" : "review_missing";
      }

      return {
        id: gate.id,
        label: gate.label,
        objectIds: gate.objectIds,
        requiredBefore: gate.requiredBefore,
        appliesToTargets,
        evidenceTaskIds: evidenceTasks.map((task) => task.id),
        satisfied,
        reason,
      } satisfies WorkflowReviewGateStatus;
    })
    .filter((gate): gate is WorkflowReviewGateStatus => Boolean(gate));

  return {
    blocked: gates.some((gate) => !gate.satisfied),
    targetObjectIds,
    gates,
  };
}

/**
 * 断言版本：门禁未通过时抛 {@link WorkflowReviewGateError}，通过时返回 undefined。
 *
 * 只适合放在「已经开始写数据之前」的入口；错误里带完整评估结果，路由据此返回
 * `workflow_review_gate_blocked`。注意它自己重新读一遍工作流视图，不接收调用方已有的视图。
 */
export function assertProjectWorkflowReviewGates(
  db: MarkArtLandDb,
  projectId: string,
  targetObjectIds: string[],
): void {
  const evaluation = evaluateProjectWorkflowReviewGates(db, projectId, targetObjectIds);
  if (evaluation.blocked) throw new WorkflowReviewGateError(evaluation);
}

/** 这条任务算不算评审通过证据：关联对象是 `review_note` 且任务已成功。 */
function isSucceededReviewNoteTask(task: WorkflowTaskRef): boolean {
  return task.state === "succeeded" && task.relatedObject?.kind === "review_note";
}

/**
 * 场景里是否存在能产生该门禁证据的评审节点。
 *
 * 要同时满足三件事：节点类型是 `review`、产出对象含 `review_note`、且有能力绑定挂到它身上并带
 * 任务类型——`resolveProjectTaskBinding` 只会从这种形状的节点上盖 `workflowReviewGateId`，
 * 缺任何一条都不可能有任务带着这个门禁 id。
 */
function reviewNodeExists(view: ProjectWorkflowView, gateId: string): boolean {
  return view.stageGraph.nodes.some((node) => {
    if (node.reviewGateId !== gateId) return false;
    if (node.type !== "review" || !node.outputObjects.includes("review_note")) return false;
    // 还要可派发：没有带任务类型的能力绑定，就创建不出带该门禁 id 的任务。
    return view.capabilityBindings.some(
      (binding) => binding.nodeId === node.id && binding.taskTypes.length > 0,
    );
  });
}
