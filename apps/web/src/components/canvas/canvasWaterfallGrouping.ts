/**
 * 瀑布视图的场次归组、稳定生产序排序与筛选。
 *
 * 输入是 `canvasViewModel.ts` 的条目/边形状与本文件定义的 `WaterfallFilter`，输出 `WaterfallGroup[]`；
 * 节点与边永远不离开 `InfiniteCanvas.tsx`，本模块也拿不到业务行。
 * 排序是全序且与输入数组顺序无关（同序稳定）：重排输入不改变输出，卡片位置不会因一次 refetch 抖动。
 * 边界：纯函数，无 React、无 InfiniteCanvas、无查询层——模块边界是硬约束，见
 *   docs/designs/2026-08-12-无限画布瀑布视图.md 的 D-028 与 `canvasViewModel.ts` 的同款约定。
 * @see docs/designs/2026-08-12-无限画布瀑布视图.md（本文注释引用的 D-003/D-004/D-005/D-016 与 L2/L3 均出自该文档）
 */

import {
  UNGROUPED_SCENE,
  type WaterfallEdgeInput,
  type WaterfallItemInput,
  type WaterfallItemKind,
} from "./canvasViewModel";

/** 三个筛选条件各自可选；空值表示该维度不筛选（不是「筛掉全部」）。 */
export interface WaterfallFilter {
  /** null = 不按场次筛选；含 `UNGROUPED_SCENE` 时「未归入场次」桶才保留 */
  scenes: number[] | null;
  /** null = 不按类型筛选 */
  kinds: WaterfallItemKind[] | null;
  /** 调用方已 trim；空串 = 不按关键词筛选。匹配前会转小写，只比 `searchText` 的子串 */
  keyword: string;
}

/** 一个场次分组的成品：已排序条目 + 列分区 + 复用角标；渲染层只读不改。 */
export interface WaterfallGroup {
  /** 场次号，或 `UNGROUPED_SCENE`（未归入任何场次） */
  key: number;
  /** 已按 D-004 全序排序 */
  items: WaterfallItemInput[];
  /** 列分区：每项是一段相邻的 item id（同一段必须落在同一列，避免同组资产被拆到两列） */
  clusters: string[][];
  /** item id → 它被复用的不同场次数（跨场次角标）；只有 ≥ 1 的条目才存在 */
  reuseCount: Map<string, number>;
}

/** id 比较器：只给排序一个稳定的大小关系（按码位），不做 locale 或数字序。 */
function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 算出每个条目归属的场次（L2），以及资产/轨道被复用的不同场次数（「复用于 N 个场次」角标）。
 * 端点不在 `items` 里的边直接忽略；资产取 `min(sceneNo)`（L2-c/L2-f），
 * 衍生资产最后强制跟随其基资产的组（L2-e），即使它自己有分镜边。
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
      // from = 资产/衍生，to = 分镜。衍生的归组不看自己的边（L2-e），
      // 这里只按基础资产的直连边归组。
      const fromItem = byId.get(edge.from);
      if (!fromItem || fromItem.kind !== "asset") continue;
      const scene = storyboardScene.get(edge.to);
      if (scene == null) continue;
      const set = scenesByAsset.get(edge.from) ?? new Set<number>();
      set.add(scene);
      scenesByAsset.set(edge.from, set);
    } else if (edge.kind === "track_storyboard") {
      // from = 分镜，to = 轨道。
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

  // 衍生资产始终跟随其基资产的组（L2-e），哪怕它自己带着分镜边。
  for (const item of items) {
    if (item.kind !== "derived") continue;
    const baseId = item.baseAssetId ? `as:${item.baseAssetId}` : undefined;
    const baseScene = baseId ? sceneOf.get(baseId) : undefined;
    if (baseScene != null) sceneOf.set(item.id, baseScene);
  }

  return { sceneOf, reuseCount };
}

/**
 * 单个场次桶内的稳定全序（D-004/D-005），与输入下标无关：
 * 类型顺序（资产/衍生簇 → 分镜 → 轨道）→ 簇顺序（按基础资产 `createdAt,id`）
 * → 簇内顺序（基资产在前，衍生按 `createdAt,id`）→ 分镜按 `(sceneNo, order, id)`
 * → 轨道按 `(order, id)` → 处处以 id 兜底。重排输入不改变输出。
 * 同时产出 `clusters`：资产簇是「基资产 + 它的衍生」一段，分镜/轨道各自成段。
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
 * 按场次归组（D-003）、组内排序（D-004/D-005）、再套场次/类型/关键词筛选（D-016）。
 * 未归入场次的桶固定排在所有真实场次之后；筛掉全部条目的组不输出（空组不进 DOM）。
 * 纯函数、幂等：同样的输入永远得到同样的输出，数组顺序也一样。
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
