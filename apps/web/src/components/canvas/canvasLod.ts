/** 缩放到此值及以上用全量渲染（视口 scale，1 = 100%）。 */
export const LOD_LABEL_THRESHOLD = 0.5;
/** 缩放到此值及以上只留标签；更低就用色块占位。 */
export const LOD_BLOCK_THRESHOLD = 0.25;
/** 图视图节点的三档细节；`block` 档不挂媒体与文字。 */
export type CanvasLodTier = "full" | "label" | "block";

/**
 * 按视口缩放取细节档；边界含等号（0.5 算 full，0.25 算 label）。
 *
 * 传入非有限数按 `full` 处理，避免 NaN 比较悄悄落到最省档。
 * 影响面：只有图视图的节点渲染读它；改档位边界会同时改变缩小后还挂载哪些媒体与文字。
 */
export function resolveLodTier(scale: number): CanvasLodTier {
  if (!Number.isFinite(scale) || scale >= LOD_LABEL_THRESHOLD) return "full";
  if (scale >= LOD_BLOCK_THRESHOLD) return "label";
  return "block";
}
