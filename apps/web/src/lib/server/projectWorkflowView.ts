/**
 * 项目工作流视图（读模型）：把场景定义与项目里的任务合成一份「现在走到哪」的快照。
 *
 * 数据通道：`projects`（取 projectType 解析场景）+ `tasks` → 本模块 →
 * `/api/projects/[projectId]/workflow` 与评审门禁评估（`workflowReviewGate`）；只读，不写库。
 * 边界：只做投影与分组，不创建或修改任务，也不判断门禁是否通过（那是门禁评估的事）。
 *
 * null 语义：任务 payload 里的 `workflowNodeId` 与 `workflowReviewGateId` 只认字符串，其他类型
 * （数字、对象、缺失）一律记 null——表示这条任务没绑定节点或门禁，不是「未知」。
 *
 * 被 `apps/web/src/lib/server/projectWorkflowView.test.ts` 与 `workflowReviewGate.test.ts` 按源码文本扫描：
 * 断言本模块把场景图原样带出、并保留 `workflowNodeId`、`workflowReviewGateId`、`unboundTasks` 这些字段，
 * 改动时不要把这几处判据只留在注释里。
 */
import { type MarkArtLandDb, eq, projects, tasks } from "@markartland/db";
import { resolveCreativeObjectId } from "@markartland/shared";
import { desc } from "drizzle-orm";
import { resolveProjectScenario } from "./scenarios";

/** 任务关联的业务对象；null 表示这条任务没有关联对象。 */
type RelatedObjectRef = { kind: string; id: string } | null;

/** 视图里的一条任务：只带导航与门禁判断需要的字段。 */
export interface WorkflowTaskRef {
  id: string;
  type: string;
  state: string;
  relatedObject: RelatedObjectRef;
  /** 任务绑定到的场景节点 id；null 表示没绑定（或 payload 里不是字符串）。 */
  workflowNodeId: string | null;
  /** 任务作为证据归属的评审门禁 id；null 表示不归属任何门禁。 */
  workflowReviewGateId: string | null;
  /** 创建时间，epoch 毫秒；任务的排序与展示都用它。 */
  createdAt: number;
}

/** 一类业务对象在项目里的运行情况：总量与按实例分组的任务 id。 */
export interface WorkflowObjectRuntimeView {
  id: string;
  taskCount: number;
  /** 实例 id → 挂在它上面的任务 id；实例来自任务 `relatedObject.id`，不是查业务表得来的。 */
  instanceRefs: Array<{ id: string; taskIds: string[] }>;
}

/** 一个场景节点在项目里的运行情况：职责声明加挂在该节点上的任务。 */
export interface WorkflowNodeRuntimeView {
  id: string;
  label: string;
  /**
   * 节点名的 i18n key，按 `stageNode_<场景 id>_<节点 id>` 拼出。
   * 内置场景能在字典里查到；数据库里自定义的场景查不到，读取方要自己兜底 `label`。
   */
  labelKey?: string;
  type: string;
  inputObjects: string[];
  outputObjects: string[];
  actions: string[];
  reviewGateId: string | null;
  taskIds: string[];
  /** 任务状态 → 条数，如 `{ succeeded: 2, pending: 1 }`；没有任务的节点是空对象。 */
  taskCountsByState: Record<string, number>;
}

/** 一次读出的完整工作流视图：场景声明（只读原样带出）加项目运行态。 */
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

/**
 * 读项目的工作流视图。
 *
 * 场景按项目的 `projectType` 解析；项目不存在、类型未知或场景不可用时回退内置 `comic_drama`，
 * 所以返回值里的 `scenarioId` 不一定等于项目的 projectType。任务按 `createdAt` 倒序读出，
 * 各组 `taskIds` 的顺序随之为新到旧；`createdAt` 相同的任务之间不保证顺序。
 *
 * `unboundTasks` 是「有关联对象但没落到节点上」的任务：`relatedObject.kind` 映射到场景对象图中存在，
 * 但 `workflowNodeId` 为空或指向一个不存在的节点。关联对象类型不在对象图里的任务（如旧的
 * `nonexistent_object`）不算 unbound，也不会出现在 `objects` 统计里。
 */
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
    // 关联类型要先经 `resolveCreativeObjectId` 归一：任务表里存的是历史别名
    // （如 `storyboard_table`、`episode_workspace`），不归一会全部落到 unmatched 的桶外，
    // 视图会长期显示为空。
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
    // 绑了有效节点 id 的任务已经出现在 nodes 里，不再算 unbound。
    if (task.workflowNodeId && nodeIds.has(task.workflowNodeId)) return false;
    // 剩下还要「关联对象类型在对象图内」才登记；图外类型（旧数据）既不算 unbound 也不进 objects。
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

/**
 * 把一行任务转成视图里的任务引用。
 *
 * 节点与门禁 id 从 payload 里取，只接受字符串：字段缺失或类型不对都记 null，
 * 让下面的节点分组与门禁证据筛选都不会误把脏值当绑定。
 */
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

/** 按任务状态计数；只出现实际存在过的状态，没有任务时返回空对象。 */
function countTasksByState(tasksForNode: WorkflowTaskRef[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const task of tasksForNode) {
    counts[task.state] = (counts[task.state] ?? 0) + 1;
  }
  return counts;
}
