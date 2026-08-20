/*
 * First-order (direct-neighbor-only) relation highlight, shared by both the
 * graph view and the waterfall view (D-012). Pure function only (D-028): no
 * React.
 */

import type { WaterfallEdgeInput } from "./canvasViewModel";

export interface RelationHighlight {
  /** every focused node plus its direct upstream/downstream neighbors */
  nodes: Set<string>;
  upstream: Set<string>;
  downstream: Set<string>;
  /** edge ids, formatted the same way InfiniteCanvas's own Edge.id is (`${from}->${to}` /
   *  `${from}~>${to}` for the structural asset_variation edge) so callers can compare directly */
  edges: Set<string>;
}

function edgeId(edge: WaterfallEdgeInput): string {
  return edge.kind === "asset_variation" ? `${edge.from}~>${edge.to}` : `${edge.from}->${edge.to}`;
}

/**
 * Direct-neighbor closure for one or more focused nodes (hover and/or
 * selection). Multiple focus ids take the union of their neighborhoods. An
 * empty `focusIds` returns four empty sets. `asset_variation` structural
 * edges participate the same as any other edge — since both endpoints are
 * looked up regardless of which side is the current focus, a base asset and
 * its derived asset highlight each other no matter which one is focused.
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
