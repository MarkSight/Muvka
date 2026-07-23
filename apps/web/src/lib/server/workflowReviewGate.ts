import type { MarkArtLandDb } from "@markartland/db";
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
  reason: "review_note_succeeded" | "review_missing" | "review_unreachable";
}

export interface WorkflowReviewGateEvaluation {
  blocked: boolean;
  targetObjectIds: string[];
  gates: WorkflowReviewGateStatus[];
}

export class WorkflowReviewGateError extends Error {
  constructor(readonly evaluation: WorkflowReviewGateEvaluation) {
    super("workflow_review_gate_blocked");
    this.name = "WorkflowReviewGateError";
  }
}

export function evaluateProjectWorkflowReviewGates(
  db: MarkArtLandDb,
  projectId: string,
  targetObjectIds: string[] = [],
): WorkflowReviewGateEvaluation {
  return evaluateWorkflowReviewGates(readProjectWorkflowView(db, projectId), targetObjectIds);
}

export function evaluateWorkflowReviewGates(
  view: ProjectWorkflowView,
  targetObjectIds: string[] = [],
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
      const satisfied = evidenceTasks.some(isSucceededReviewNoteTask);
      // A gate whose scenario has no review node pointing at it has no way to
      // ever collect evidence. Reporting that as "review_missing" would block
      // the guarded entry permanently and read as a user problem; it is a
      // scenario-configuration problem, so it is named and does not block.
      const reachable = reviewNodeExists(view, gate.id);
      return {
        id: gate.id,
        label: gate.label,
        objectIds: gate.objectIds,
        requiredBefore: gate.requiredBefore,
        appliesToTargets,
        evidenceTaskIds: evidenceTasks.map((task) => task.id),
        satisfied: satisfied || !reachable,
        reason: satisfied
          ? "review_note_succeeded"
          : reachable
            ? "review_missing"
            : "review_unreachable",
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
