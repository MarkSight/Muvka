/** 骨架分段进度的只读投影；服务端完成判定与工作区继续入口共享这个标记。 */
export const SKELETON_PROGRESS_FORMAT = "skeleton-generation-v1";

export function skeletonProgress(structured: Record<string, unknown> | undefined): {
  completed: boolean;
  saved: number;
  total: number;
} | null {
  const value = structured?.skeletonGeneration;
  if (!value || typeof value !== "object") return null;
  const p = value as Record<string, unknown>;
  if (p.format !== SKELETON_PROGRESS_FORMAT) return null;
  return {
    completed: p.completed === true,
    saved: Array.isArray(p.steps) ? p.steps.length : 0,
    total: typeof p.total === "number" ? p.total : 0,
  };
}
