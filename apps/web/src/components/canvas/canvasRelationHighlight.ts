/**
 * 一阶（只看直接邻居）的关联高亮，图视图与瀑布视图共用。
 *
 * 边界（D-028）：纯函数，不 import React；两组视图的高亮口径必须一致，
 *   改这里会同时影响图视图与瀑布视图的暗化表现。
 */
import type { WaterfallEdgeInput } from "./canvasViewModel";

/** 高亮结果：一次算好三组集合，渲染方按集合查表。 */
export interface RelationHighlight {
  /** 所有聚焦节点加上它们的直接上下游邻居 */
  nodes: Set<string>;
  /** 聚焦节点的直接上游（边的 from 端）；与 `downstream` 可能重合（双向边） */
  upstream: Set<string>;
  /** 聚焦节点的直接下游（边的 to 端） */
  downstream: Set<string>;
  /** 边 id，格式与 InfiniteCanvas 自己的 Edge.id 一致（`${from}->${to}`；
   *  结构边 `asset_variation` 用 `${from}~>${to}`），调用方可以直接比对 */
  edges: Set<string>;
}

/** 边 id 的口径：结构边用 `~>` 与业务边区分开，调用方按同一规则生成才比得上。 */
function edgeId(edge: WaterfallEdgeInput): string {
  return edge.kind === "asset_variation" ? `${edge.from}~>${edge.to}` : `${edge.from}->${edge.to}`;
}

/**
 * 求多个聚焦节点的直接邻居闭包（hover 与选中可以同时给）。
 *
 * 多个焦点取并集；`focusIds` 为空返回四个空集合（两个视图默认都不暗化）。
 * `asset_variation` 结构边与业务边同等参与：两端不分方向都查，因此基础资产与派生素材
 * 只要聚焦其中之一，另一个就会被高亮。
 */
export function relationHighlight(
  edges: WaterfallEdgeInput[],
  focusIds: string[],
): RelationHighlight {
  const nodes = new Set<string>();
  const upstream = new Set<string>();
  const downstream = new Set<string>();
  const highlightedEdges = new Set<string>();
  if (focusIds.length === 0) return { nodes, upstream, downstream, edges: highlightedEdges };

  const focusSet = new Set(focusIds);
  for (const id of focusIds) nodes.add(id);

  for (const edge of edges) {
    const isOutgoing = focusSet.has(edge.from);
    const isIncoming = focusSet.has(edge.to);
    if (!isOutgoing && !isIncoming) continue;
    if (isOutgoing) {
      downstream.add(edge.to);
      nodes.add(edge.to);
    }
    if (isIncoming) {
      upstream.add(edge.from);
      nodes.add(edge.from);
    }
    highlightedEdges.add(edgeId(edge));
  }

  return { nodes, upstream, downstream, edges: highlightedEdges };
}
