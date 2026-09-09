import type { MarkArtLandDb } from "@markartland/db";
import type { QualityReadModel } from "./deliveryQualityReadModel";
import {
  type ProjectWorkflowView,
  type WorkflowTaskRef,
  readProjectWorkflowView,
} from "./projectWorkflowView";

export interface WorkflowReviewGateStatus {
  id: string;
  label: string;
  objectIds: string[];
  requiredBefore: string[];
  appliesToTargets: string[];
  evidenceTaskIds: string[];
  satisfied: boolean;
  reason:
    | "review_note_succeeded"
    | "review_missing"
    | "review_unreachable"
    // G-03: quality read model supersedes manual note checking
    | "quality_passed"
    | "quality_failed"
    | "quality_uncertain";
}

export interface WorkflowReviewGateEvaluation {
  blocked: boolean;
  targetObjectIds: string[];
  gates: WorkflowReviewGateStatus[];
}

export class WorkflowReviewGateError extends Error {
  readonly code = "workflow_review_gate_blocked";

  constructor(readonly evaluation: WorkflowReviewGateEvaluation) {
    super("workflow_review_gate_blocked");
    this.name = "WorkflowReviewGateError";
  }
}

/**
 * Evaluate workflow review gates for a project, optionally informed by a
 * quality read model. When the quality read model is provided, it takes
 * precedence over manual review-note checking — the gate passes only when all
 * required quality checks pass. The review_note is still recorded for audit
 * but does not override current media evidence.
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
 * Evaluate workflow review gates from an in-memory workflow view.
 *
 * When `qualityReadModel` is provided, the gate satisfaction is determined by
 * the quality read model's overall status: all required checks must pass for
 * the gate to be satisfied. The review_note is recorded but does not override
 * media evidence — this satisfies the "professional record only" rule.
 *
 * When `qualityReadModel` is undefined (legacy path), the original review-note
 * based logic applies unchanged.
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
      if (targetSet.size > 0 && appliesToTargets.length === 0) return null;

      const evidenceTasks = view.tasks.filter((task) => task.workflowReviewGateId === gate.id);
      const reviewNoteExists = evidenceTasks.some(isSucceededReviewNoteTask);
      // A gate whose scenario has no review node pointing at it has no way to
      // ever collect evidence. Reporting that as "review_missing" would block
      // the guarded entry permanently and read as a user problem; it is a
      // scenario-configuration problem, so it is named and does not block.
      const reachable = reviewNodeExists(view, gate.id);

      // Determine satisfaction: quality read model takes precedence when available
      let satisfied: boolean;
      let reason: WorkflowReviewGateStatus["reason"];

      if (!reachable) {
        // Unreachable gate is a scenario-configuration problem — never blocks
        // the workflow, independent of quality or review notes.
        satisfied = true;
        reason = "review_unreachable";
      } else if (qualityReadModel) {
        // G-03: quality read model determines gate status.
        // review_note is still recorded in evidenceTaskIds but does not
        // override media evidence.
        const requiredGates = qualityReadModel.gates.filter((g) => g.required);

        if (requiredGates.length === 0) {
          satisfied = true;
          reason = "quality_passed";
        } else {
          const allPassed = requiredGates.every((g) => g.passed);
          if (allPassed) {
            satisfied = true;
            reason = "quality_passed";
          } else {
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
        // Legacy path: review-note based checking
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

export function assertProjectWorkflowReviewGates(
  db: MarkArtLandDb,
  projectId: string,
  targetObjectIds: string[],
): void {
  const evaluation = evaluateProjectWorkflowReviewGates(db, projectId, targetObjectIds);
  if (evaluation.blocked) throw new WorkflowReviewGateError(evaluation);
}

function isSucceededReviewNoteTask(task: WorkflowTaskRef): boolean {
  return task.state === "succeeded" && task.relatedObject?.kind === "review_note";
}

/**
 * Evidence can only exist if some `review` node writes a review_note and names
 * this gate — that is the only shape `resolveProjectTaskBinding` can stamp
 * `workflowReviewGateId` from.
 */
function reviewNodeExists(view: ProjectWorkflowView, gateId: string): boolean {
  return view.stageGraph.nodes.some((node) => {
    if (node.reviewGateId !== gateId) return false;
    if (node.type !== "review" || !node.outputObjects.includes("review_note")) return false;
    // …and the node must be dispatchable: without a capability binding carrying
    // a task type, nothing can create a task stamped with this gate id.
    return view.capabilityBindings.some(
      (binding) => binding.nodeId === node.id && binding.taskTypes.length > 0,
    );
  });
}
