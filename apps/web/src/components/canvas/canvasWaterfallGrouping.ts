/*
 * Scene grouping, stable production-order sorting, and filtering for the
 * waterfall view. Pure functions only — see the module-boundary note in
 * canvasViewModel.ts (D-028): no React, no InfiniteCanvas, no query layer.
 */

import {
  UNGROUPED_SCENE,
  type WaterfallEdgeInput,
  type WaterfallItemInput,
  type WaterfallItemKind,
} from "./canvasViewModel";

export interface WaterfallFilter {
  /** null = do not filter by scene; UNGROUPED_SCENE selects the ungrouped bucket */
  scenes: number[] | null;
  /** null = do not filter by kind */
  kinds: WaterfallItemKind[] | null;
  /** already trimmed by the caller; empty string = do not filter */
  keyword: string;
}

export interface WaterfallGroup {
  /** scene number, or UNGROUPED_SCENE */
  key: number;
  /** already sorted per D-004 */
  items: WaterfallItemInput[];
  /** cluster partition: each entry is a run of adjacent item ids (same column intent) */
  clusters: string[][];
  /** item id -> distinct scene count it is reused in / spans (only present when >= 1) */
  reuseCount: Map<string, number>;
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Resolves, for every item, which scene it belongs to (L2) plus how many
 * distinct scenes an asset/track is reused in or spans (for the "reused in N
 * scenes" badge). Edges that reference an item outside `items` are ignored.
 */
function computeSceneAttribution(
  items: WaterfallItemInput[],
  edges: WaterfallEdgeInput[],
): { sceneOf: Map<string, number>; reuseCount: Map<string, number> } {
  const byId = new Map(items.map((item) => [item.id, item]));
  const storyboardScene = new Map<string, number>();
  for (const item of items) {
    if (item.kind === "storyboard" && typeof item.sceneNo === "number") {
      storyboardScene.set(item.id, item.sceneNo);
    }
  }

  const sceneOf = new Map<string, number>();
  for (const item of items) {
    if (item.kind === "storyboard" && typeof item.sceneNo === "number") {
      sceneOf.set(item.id, item.sceneNo);
    }
  }

  const scenesByAsset = new Map<string, Set<number>>();
  const scenesByTrack = new Map<string, Set<number>>();
  for (const edge of edges) {
    if (!byId.has(edge.from) || !byId.has(edge.to)) continue;
    if (edge.kind === "storyboard_asset") {
      // from = asset/derived, to = storyboard. Derived attribution ignores its
      // own edges (L2-e) — only direct base-asset edges count here.
      const fromItem = byId.get(edge.from);
      if (!fromItem || fromItem.kind !== "asset") continue;
      const scene = storyboardScene.get(edge.to);
      if (scene == null) continue;
      const set = scenesByAsset.get(edge.from) ?? new Set<number>();
      set.add(scene);
      scenesByAsset.set(edge.from, set);
    } else if (edge.kind === "track_storyboard") {
      // from = storyboard, to = track.
      const scene = storyboardScene.get(edge.from);
      if (scene == null) continue;
      const set = scenesByTrack.get(edge.to) ?? new Set<number>();
      set.add(scene);
      scenesByTrack.set(edge.to, set);
    }
  }

  const reuseCount = new Map<string, number>();
  for (const [id, scenes] of scenesByAsset) {
    sceneOf.set(id, Math.min(...scenes));
    reuseCount.set(id, scenes.size);
  }
  for (const [id, scenes] of scenesByTrack) {
    sceneOf.set(id, Math.min(...scenes));
    reuseCount.set(id, scenes.size);
  }

  // Derived assets always follow their base asset's group (L2-e), even if
  // they have their own storyboard edges.
  for (const item of items) {
    if (item.kind !== "derived") continue;
    const baseId = item.baseAssetId ? `as:${item.baseAssetId}` : undefined;
    const baseScene = baseId ? sceneOf.get(baseId) : undefined;
    if (baseScene != null) sceneOf.set(item.id, baseScene);
  }

  return { sceneOf, reuseCount };
}

/**
 * Stable, index-independent full order within one scene bucket (D-004/D-005):
 * kind order (asset/derived cluster, then storyboard, then track) → cluster
 * order (base asset createdAt,id) → within-cluster order (base first, then
 * derived by createdAt,id) → storyboard by (sceneNo,order,id) → track by
 * (order,id) → id tiebreak everywhere. Reordering the input never changes the
 * output.
 */
export function sortWaterfallItems(items: WaterfallItemInput[]): {
  items: WaterfallItemInput[];
  clusters: string[][];
} {
  const byId = new Map(items.map((item) => [item.id, item]));

  const clusterMembers = new Map<string, WaterfallItemInput[]>();
  for (const item of items) {
    if (item.kind === "asset") {
      clusterMembers.set(item.id, [...(clusterMembers.get(item.id) ?? []), item]);
    } else if (item.kind === "derived") {
      const baseId = item.baseAssetId ? `as:${item.baseAssetId}` : undefined;
      const owner = baseId ?? item.id;
      clusterMembers.set(owner, [...(clusterMembers.get(owner) ?? []), item]);
    }
  }

  const clusterEntries = [...clusterMembers.entries()].map(([owner, members]) => {
    const ownerItem = byId.get(owner);
    const base = ownerItem?.kind === "asset" ? ownerItem : undefined;
    const derivedSorted = members
      .filter((member) => member.kind === "derived")
      .sort((a, b) => a.createdAt - b.createdAt || compareIds(a.id, b.id));
    const orderedMembers = base ? [base, ...derivedSorted] : derivedSorted;
    const sortCreatedAt = base
      ? base.createdAt
      : Math.min(...orderedMembers.map((member) => member.createdAt));
    const sortId = base
      ? base.id
      : ([...orderedMembers].sort((a, b) => compareIds(a.id, b.id))[0]?.id ?? owner);
    return { orderedMembers, sortCreatedAt, sortId };
  });
  clusterEntries.sort(
    (a, b) => a.sortCreatedAt - b.sortCreatedAt || compareIds(a.sortId, b.sortId),
  );

  const assetDerivedFlat: WaterfallItemInput[] = [];
  const clusters: string[][] = [];
  for (const entry of clusterEntries) {
    if (entry.orderedMembers.length === 0) continue;
    assetDerivedFlat.push(...entry.orderedMembers);
    clusters.push(entry.orderedMembers.map((member) => member.id));
  }

  const storyboardsSorted = items
    .filter((item) => item.kind === "storyboard")
    .sort(
      (a, b) =>
        (a.sceneNo ?? 0) - (b.sceneNo ?? 0) ||
        (a.order ?? 0) - (b.order ?? 0) ||
        compareIds(a.id, b.id),
    );
  for (const storyboard of storyboardsSorted) clusters.push([storyboard.id]);

  const tracksSorted = items
    .filter((item) => item.kind === "track")
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || compareIds(a.id, b.id));
  for (const track of tracksSorted) clusters.push([track.id]);

  return { items: [...assetDerivedFlat, ...storyboardsSorted, ...tracksSorted], clusters };
}

/**
 * Groups items by scene (D-003), sorts each group's items (D-004/D-005), and
 * applies the scene/kind/keyword filter (D-016). Pure, idempotent — same
 * input always produces the same output, including array order.
 */
export function groupWaterfallItems(
  items: WaterfallItemInput[],
  edges: WaterfallEdgeInput[],
  filter: WaterfallFilter,
): WaterfallGroup[] {
  const { sceneOf, reuseCount } = computeSceneAttribution(items, edges);

  const byScene = new Map<number, WaterfallItemInput[]>();
  for (const item of items) {
    const scene = sceneOf.get(item.id) ?? UNGROUPED_SCENE;
    byScene.set(scene, [...(byScene.get(scene) ?? []), item]);
  }

  const sceneKeys = [...byScene.keys()]
    .filter((key) => key !== UNGROUPED_SCENE)
    .sort((a, b) => a - b);
  if (byScene.has(UNGROUPED_SCENE)) sceneKeys.push(UNGROUPED_SCENE);

  const scenesFilter = filter.scenes ? new Set(filter.scenes) : null;
  const kindsFilter = filter.kinds ? new Set(filter.kinds) : null;
  const keyword = filter.keyword.trim().toLowerCase();

  const groups: WaterfallGroup[] = [];
  for (const key of sceneKeys) {
    if (scenesFilter && !scenesFilter.has(key)) continue;
    const bucket = byScene.get(key) ?? [];
    const { items: sortedItems, clusters } = sortWaterfallItems(bucket);
    const filteredItems = sortedItems.filter((item) => {
      if (kindsFilter && !kindsFilter.has(item.kind)) return false;
      if (keyword && !item.searchText.includes(keyword)) return false;
      return true;
    });
    if (filteredItems.length === 0) continue;
    const keptIds = new Set(filteredItems.map((item) => item.id));
    const filteredClusters = clusters
      .map((cluster) => cluster.filter((id) => keptIds.has(id)))
      .filter((cluster) => cluster.length > 0);
    const groupReuseCount = new Map<string, number>();
    for (const item of filteredItems) {
      const count = reuseCount.get(item.id);
      if (count) groupReuseCount.set(item.id, count);
    }
    groups.push({
      key,
      items: filteredItems,
      clusters: filteredClusters,
      reuseCount: groupReuseCount,
    });
  }
  return groups;
}
