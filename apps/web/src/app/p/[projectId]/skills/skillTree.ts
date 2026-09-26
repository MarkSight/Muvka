/** 技能树节点类型；`overview` 是技能包的说明行，本身不是可启停的技能。 */
export type SkillTreeNodeType = "directory" | "overview" | "skill" | "file";

/**
 * 节点的子层是否应该展开。
 *
 * 搜索过滤态下一律展开：命中的条目可能落在收起的分支里，不展开就等于搜不到。
 */
export function visibleSkillTreeChildren(
  nodeId: string,
  expandedNodes: ReadonlySet<string>,
  filtering: boolean,
): boolean {
  return filtering || expandedNodes.has(nodeId);
}

/**
 * 节点是否显示启用开关。
 *
 * 只有真正的技能行可启停；`overview` 行同样带 `skillName`，但它是包说明，没有独立状态可切。
 */
export function isSkillToggleVisible(node: {
  type: SkillTreeNodeType;
  isOverview: boolean;
}): boolean {
  return node.type === "skill" && !node.isOverview;
}
