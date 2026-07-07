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
  reason: "review_note_succeeded" | "review_missing";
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
      return {
        id: gate.id,
        label: gate.label,
        objectIds: gate.objectIds,
        requiredBefore: gate.requiredBefore,
        appliesToTargets,
        evidenceTaskIds: evidenceTasks.map((task) => task.id),
        satisfied,
        reason: satisfied ? "review_note_succeeded" : "review_missing",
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
