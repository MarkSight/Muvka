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

export function assertTaskEntrypoint(type: TaskType, entrypoint: TaskEntrypoint): void {
  const policy = assertTaskCreatable({ type, entrypoint });
  if (!policy.ok) {
    throw new Error(`Task ${type} cannot be created from ${entrypoint}: ${policy.error.code}`);
  }
}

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
    // Observer isolation: binding diagnostics must never break task creation.
  }
}
