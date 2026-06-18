export type SkillTreeNodeType = "directory" | "overview" | "skill" | "file";

export function visibleSkillTreeChildren(
  nodeId: string,
  expandedNodes: ReadonlySet<string>,
  filtering: boolean,
): boolean {
  return filtering || expandedNodes.has(nodeId);
}

export function isSkillToggleVisible(node: {
  type: SkillTreeNodeType;
  isOverview: boolean;
}): boolean {
  return node.type === "skill" && !node.isOverview;
}
