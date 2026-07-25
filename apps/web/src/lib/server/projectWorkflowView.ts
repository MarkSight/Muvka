import { type MarkArtLandDb, eq, projects, tasks } from "@markartland/db";
import { resolveCreativeObjectId } from "@markartland/shared";
import { desc } from "drizzle-orm";
import { resolveProjectScenario } from "./scenarios";

type RelatedObjectRef = { kind: string; id: string } | null;

export interface WorkflowTaskRef {
  id: string;
  type: string;
  state: string;
  relatedObject: RelatedObjectRef;
  workflowNodeId: string | null;
  workflowReviewGateId: string | null;
  createdAt: number;
}

export interface WorkflowObjectRuntimeView {
  id: string;
  taskCount: number;
  instanceRefs: Array<{ id: string; taskIds: string[] }>;
}

export interface WorkflowNodeRuntimeView {
  id: string;
  label: string;
  /** i18n key for builtin scenario node labels; undefined for custom scenarios. */
  labelKey?: string;
  type: string;
  inputObjects: string[];
  outputObjects: string[];
  actions: string[];
  reviewGateId: string | null;
  taskIds: string[];
  taskCountsByState: Record<string, number>;
}

export interface ProjectWorkflowView {
  scenarioId: string;
  objectGraph: ReturnType<typeof resolveProjectScenario>["objectGraph"];
  stageGraph: ReturnType<typeof resolveProjectScenario>["stageGraph"];
  capabilityBindings: ReturnType<typeof resolveProjectScenario>["capabilityBindings"];
  reviewGates: ReturnType<typeof resolveProjectScenario>["reviewGates"];
  tasks: WorkflowTaskRef[];
  objects: WorkflowObjectRuntimeView[];
  nodes: WorkflowNodeRuntimeView[];
  unboundTasks: WorkflowTaskRef[];
}

export function readProjectWorkflowView(db: MarkArtLandDb, projectId: string): ProjectWorkflowView {
  const projectType =
    db
      .select({ projectType: projects.projectType })
      .from(projects)
      .where(eq(projects.id, projectId))
      .get()?.projectType ?? null;
  const scenario = resolveProjectScenario(db, projectType);
  const rows = db
    .select({
      id: tasks.id,
      type: tasks.type,
      state: tasks.state,
      relatedObject: tasks.relatedObject,
      payload: tasks.payload,
      createdAt: tasks.createdAt,
    })
    .from(tasks)
    .where(eq(tasks.projectId, projectId))
    .orderBy(desc(tasks.createdAt))
    .all();
  const taskRefs = rows.map((row) => toWorkflowTaskRef(row));
  const objectIds = new Set(scenario.objectGraph.objects);
  const nodeIds = new Set(scenario.stageGraph.nodes.map((node) => node.id));

  const objects = scenario.objectGraph.objects.map((objectId) => {
    const instanceTasks = taskRefs.filter(
      (task) => resolveCreativeObjectId(task.relatedObject?.kind) === objectId,
    );
    const byInstance = new Map<string, string[]>();
    for (const task of instanceTasks) {
      const objectRefId = task.relatedObject?.id;
      if (!objectRefId) continue;
      const taskIds = byInstance.get(objectRefId) ?? [];
      taskIds.push(task.id);
      byInstance.set(objectRefId, taskIds);
    }
    return {
      id: objectId,
      taskCount: instanceTasks.length,
      instanceRefs: [...byInstance.entries()].map(([id, taskIds]) => ({ id, taskIds })),
    };
  });

  const nodes = scenario.stageGraph.nodes.map((node) => {
    const nodeTasks = taskRefs.filter((task) => task.workflowNodeId === node.id);
    return {
      id: node.id,
      label: node.label,
      labelKey: `stageNode_${scenario.id}_${node.id}`,
      type: node.type,
      inputObjects: node.inputObjects,
      outputObjects: node.outputObjects,
      actions: node.actions,
      reviewGateId: node.reviewGateId,
      taskIds: nodeTasks.map((task) => task.id),
      taskCountsByState: countTasksByState(nodeTasks),
    };
  });

  const unboundTasks = taskRefs.filter((task) => {
    if (task.workflowNodeId && nodeIds.has(task.workflowNodeId)) return false;
    const objectId = resolveCreativeObjectId(task.relatedObject?.kind);
    return Boolean(objectId && objectIds.has(objectId));
  });

  return {
    scenarioId: scenario.id,
    objectGraph: scenario.objectGraph,
    stageGraph: scenario.stageGraph,
    capabilityBindings: scenario.capabilityBindings,
    reviewGates: scenario.reviewGates,
    tasks: taskRefs,
    objects,
    nodes,
    unboundTasks,
  };
}

function toWorkflowTaskRef(row: {
  id: string;
  type: string;
  state: string;
  relatedObject: RelatedObjectRef;
  payload: Record<string, unknown>;
  createdAt: number;
}): WorkflowTaskRef {
  return {
    id: row.id,
    type: row.type,
    state: row.state,
    relatedObject: row.relatedObject,
    workflowNodeId:
      typeof row.payload.workflowNodeId === "string" ? row.payload.workflowNodeId : null,
    workflowReviewGateId:
      typeof row.payload.workflowReviewGateId === "string"
        ? row.payload.workflowReviewGateId
        : null,
    createdAt: row.createdAt,
  };
}

function countTasksByState(tasksForNode: WorkflowTaskRef[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const task of tasksForNode) {
    counts[task.state] = (counts[task.state] ?? 0) + 1;
  }
  return counts;
}
