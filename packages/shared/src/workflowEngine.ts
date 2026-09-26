/**
 * 场景阶段图的纯函数求值：边条件、节点激活集合与拓扑顺序。
 *
 * 只做计算，不读写状态、不碰数据库；节点与边的形状来自 `workflowObject.ts` 的 `ScenarioStageGraph`。
 * 求值上下文是「字段名 → 当前值」的普通对象，由调用方给出，条件表达式里的 `field` 就是它的键。
 *
 * 现状：求值函数只有单元测试消费（`packages/shared/src/__tests__/workflowEngine.test.ts`），
 * 生产链路的阶段判断走 `packages/agent/src/workflowPolicy.ts`；接入前不要假定它已经在跑。
 */

import type { EdgeCondition, ScenarioStageEdge, ScenarioStageGraph } from "./workflowObject.js";

/**
 * 条件求值上下文：键是字段名，值是当前取值。
 *
 * 缺键与值为 `undefined` 等价：`exists` 判 false，数值比较也判 false。
 */
export type WorkflowContext = Record<string, unknown>;

/**
 * 按 `operator` 比较上下文字段与条件值，返回是否成立。
 *
 * 数值比较（`gt`/`gte`/`lt`/`lte`）要求两边都是 number，否则 false；`in` 要求条件值是数组，
 * 否则 false；`exists` 只看字段是否为 null/undefined（`false`、`0`、空串都算存在）。
 * 未知 operator（持久化数据里可能出现的更新取值）一律返回 false。
 */
export function evaluateCondition(condition: EdgeCondition, context: WorkflowContext): boolean {
  const fieldValue = context[condition.field];

  switch (condition.operator) {
    case "eq":
      return fieldValue === condition.value;
    case "neq":
      return fieldValue !== condition.value;
    case "gt":
      return typeof fieldValue === "number" && typeof condition.value === "number"
        ? fieldValue > condition.value
        : false;
    case "gte":
      return typeof fieldValue === "number" && typeof condition.value === "number"
        ? fieldValue >= condition.value
        : false;
    case "lt":
      return typeof fieldValue === "number" && typeof condition.value === "number"
        ? fieldValue < condition.value
        : false;
    case "lte":
      return typeof fieldValue === "number" && typeof condition.value === "number"
        ? fieldValue <= condition.value
        : false;
    case "in":
      return Array.isArray(condition.value) ? condition.value.includes(fieldValue) : false;
    case "exists":
      return fieldValue !== undefined && fieldValue !== null;
    default:
      return false;
  }
}

/**
 * 判断一条边在当前上下文下是否可通行。
 * `condition` 为 null（或 undefined）表示无条件边，恒为 true。
 */
export function isEdgeActive(edge: ScenarioStageEdge, context: WorkflowContext): boolean {
  if (edge.condition === null || edge.condition === undefined) {
    return true;
  }
  return evaluateCondition(edge.condition, context);
}

/**
 * 判断节点的 `when` 条件是否满足。
 *
 * `when` 为 null 或 undefined 表示无条件激活；否则要求每个键在上下文里全等命中，
 * 缺键按不满足处理。注意 `when: {}` 与 `when: null` 一样返回 true（没有键要比较）。
 */
export function isNodeConditionSatisfied(
  when: Record<string, unknown> | null | undefined,
  context: WorkflowContext,
): boolean {
  if (!when) return true;
  return Object.entries(when).every(([key, value]) => context[key] === value);
}

/**
 * 求当前上下文下处于激活状态的节点集合。
 *
 * 激活规则：
 * 1. 没有入边的节点（根节点）一律激活；
 * 2. 普通节点只要有一条可通行入边的源节点已激活即激活；
 * 3. `parallel: true` 的汇合节点要求全部可通行入边的源节点都激活。
 *
 * 先按拓扑顺序求值，保证判断节点时前驱已有结论；求值前先看节点自身的 `when`，
 * 不满足的节点直接跳过，其下游也不会被它点亮。入边指向不存在的节点时按无边处理
 * （与图校验报错分工：这里不抛错，只给出可达集合）。
 */
export function resolveActiveNodes(
  stageGraph: ScenarioStageGraph,
  context: WorkflowContext,
): Set<string> {
  const activeNodes = new Set<string>();
  const nodeIds = new Set(stageGraph.nodes.map((n) => n.id));
  const nodeMap = new Map(stageGraph.nodes.map((n) => [n.id, n]));

  const incomingEdges = new Map<string, ScenarioStageEdge[]>();
  for (const node of stageGraph.nodes) {
    incomingEdges.set(node.id, []);
  }
  for (const edge of stageGraph.edges) {
    const edges = incomingEdges.get(edge.to);
    if (edges) {
      edges.push(edge);
    }
  }

  // 按拓扑序求值，保证判断某节点时它的前驱已经有结论
  let order: string[];
  try {
    order = topologicalOrder(stageGraph, context);
  } catch {
    // 图里有环时拓扑排序会抛错，这里退回节点声明顺序继续求解；环本身由图校验报错
    order = stageGraph.nodes.map((n) => n.id);
  }

  for (const nodeId of order) {
    const node = nodeMap.get(nodeId);
    if (!node) continue;

    // 先看节点自身的 when：不满足就不激活，也不让它点亮下游节点
    if (!isNodeConditionSatisfied(node.when, context)) {
      continue;
    }

    const incoming = incomingEdges.get(nodeId) ?? [];

    if (incoming.length === 0) {
      activeNodes.add(nodeId);
      continue;
    }

    // 只认两端都存在的边；指向未知节点的边是配置错误，由图校验负责报错
    const validIncoming = incoming.filter((e) => nodeIds.has(e.from));
    if (validIncoming.length === 0) {
      activeNodes.add(nodeId);
      continue;
    }

    if (node.parallel) {
      const allPredecessorsActive = validIncoming.every(
        (edge) => isEdgeActive(edge, context) && activeNodes.has(edge.from),
      );
      if (allPredecessorsActive) {
        activeNodes.add(nodeId);
      }
    } else {
      const anyPredecessorActive = validIncoming.some(
        (edge) => isEdgeActive(edge, context) && activeNodes.has(edge.from),
      );
      if (anyPredecessorActive) {
        activeNodes.add(nodeId);
      }
    }
  }

  return activeNodes;
}

/**
 * 计算阶段图的拓扑顺序。
 *
 * 只统计当前上下文下可通行的边，未激活的分支不参与排序；结果满足「每个节点排在其有效前驱之后」。
 * 参数 `context` 省略时按空上下文处理，即只算无条件边。
 *
 * @throws Error 图里存在环时抛出（消息含 `cycle`），调用方需自行决定降级方式。
 */
export function topologicalOrder(
  stageGraph: ScenarioStageGraph,
  context: WorkflowContext = {},
): string[] {
  const nodeIds = stageGraph.nodes.map((n) => n.id);
  const nodeSet = new Set(nodeIds);

  // 邻接表只收当前上下文下可通行的边，跨不存在节点的边直接忽略
  const adjacency = new Map<string, string[]>();
  const inDegree = new Map<string, number>();

  for (const id of nodeIds) {
    adjacency.set(id, []);
    inDegree.set(id, 0);
  }

  for (const edge of stageGraph.edges) {
    if (!nodeSet.has(edge.from) || !nodeSet.has(edge.to)) continue;
    if (!isEdgeActive(edge, context)) continue;

    adjacency.get(edge.from)?.push(edge.to);
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
  }

  // Kahn 算法：反复取出入度为 0 的节点，出队顺序由节点声明顺序决定
  const queue: string[] = [];
  for (const [id, degree] of inDegree) {
    if (degree === 0) {
      queue.push(id);
    }
  }

  const result: string[] = [];
  while (queue.length > 0) {
    const node = queue.shift();
    if (!node) break;
    result.push(node);

    for (const neighbor of adjacency.get(node) ?? []) {
      const newDegree = (inDegree.get(neighbor) ?? 1) - 1;
      inDegree.set(neighbor, newDegree);
      if (newDegree === 0) {
        queue.push(neighbor);
      }
    }
  }

  if (result.length !== nodeIds.length) {
    throw new Error("Stage graph contains a cycle");
  }

  return result;
}

/**
 * 取某节点的全部直接前驱节点 ID。
 *
 * 按 `edges` 声明顺序返回，同一前驱有多条边时重复出现；不判断边是否可通行，
 * 需要激活语义时用 {@link resolveActiveNodes}。
 */
export function getPredecessors(stageGraph: ScenarioStageGraph, nodeId: string): string[] {
  return stageGraph.edges.filter((e) => e.to === nodeId).map((e) => e.from);
}

/**
 * 取某节点的全部直接后继节点 ID。
 *
 * 同样按 `edges` 声明顺序返回、不去重，也不判断边是否可通行。
 */
export function getSuccessors(stageGraph: ScenarioStageGraph, nodeId: string): string[] {
  return stageGraph.edges.filter((e) => e.from === nodeId).map((e) => e.to);
}

/** 取根节点（没有任何入边的节点）；只看边是否存在，不看边的条件。 */
export function findRootNodes(stageGraph: ScenarioStageGraph): string[] {
  const hasIncoming = new Set(stageGraph.edges.map((e) => e.to));
  return stageGraph.nodes.filter((n) => !hasIncoming.has(n.id)).map((n) => n.id);
}

/** 取叶子节点（没有任何出边的节点）；同样只看边是否存在。 */
export function findLeafNodes(stageGraph: ScenarioStageGraph): string[] {
  const hasOutgoing = new Set(stageGraph.edges.map((e) => e.from));
  return stageGraph.nodes.filter((n) => !hasOutgoing.has(n.id)).map((n) => n.id);
}
