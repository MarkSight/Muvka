export const LOD_LABEL_THRESHOLD = 0.5;
export const LOD_BLOCK_THRESHOLD = 0.25;
export type CanvasLodTier = "full" | "label" | "block";

export function resolveLodTier(scale: number): CanvasLodTier {
  if (!Number.isFinite(scale) || scale >= LOD_LABEL_THRESHOLD) return "full";
  if (scale >= LOD_BLOCK_THRESHOLD) return "label";
  return "block";
}
