/**
 * 中央工作区的纯逻辑层：视图解析、空态几何钳制与时间线分页参数。
 *
 * 映射：`resolveWorkspaceView(phase, activeThreadId)` 把「恢复阶段 + 是否有活动会话」映射成
 * 四个视图名；恢复态优先，避免在可能仍存在的会话上闪空态。
 * 本文件不引 React、不取数、不持久化：`CreationWorkspace` 只是渲染方，
 * `CreationHomeShell` 是唯一的状态所有者（D-012）。
 */

/** 之前提交过的会话的恢复阶段（D-002 #7）。 */
export type CreationRestorePhase = "loading" | "ready" | "failed";

/** 中央区域四选一的视图名。 */
export type CreationWorkspaceView = "restore-loading" | "restore-failed" | "empty" | "timeline";

/**
 * D-001/D-011：没有活动会话渲染空态生成器，有活动会话渲染请求时间线。
 * 恢复中/恢复失败期间恢复态优先——绝不能在可能仍存在的会话上闪一下空态。
 */
export function resolveWorkspaceView(
  phase: CreationRestorePhase,
  activeThreadId: string | null,
): CreationWorkspaceView {
  if (phase === "loading") return "restore-loading";
  if (phase === "failed") return "restore-failed";
  return activeThreadId ? "timeline" : "empty";
}

/**
 * D-011：空态输入卡的中线必须落在可用高度的 30%～38% 之间。
 * 34% 是 CSS token 对齐的文档中点；钳制保证父级传入的覆盖值也留在这个区间里。
 */
export const EMPTY_STATE_CENTER_LINE_MIN = 0.3;
/** 区间上限：0.38（可用高度的 38%）。 */
export const EMPTY_STATE_CENTER_LINE_MAX = 0.38;
/** 文档中点：0.34，也是 `NaN` 的兜底值。 */
export const EMPTY_STATE_CENTER_LINE_DEFAULT = 0.34;
/** D-011：空态输入卡高度不得小于 176px。 */
export const EMPTY_STATE_CARD_MIN_HEIGHT_PX = 176;

/**
 * 把中线比例钳制到 D-011 的区间。`NaN` 回退成文档中点，
 * 越界值收到最近的边界，调用方不必自己判断。
 */
export function clampEmptyStateCenterLine(ratio: number): number {
  if (Number.isNaN(ratio)) return EMPTY_STATE_CENTER_LINE_DEFAULT;
  return Math.min(EMPTY_STATE_CENTER_LINE_MAX, Math.max(EMPTY_STATE_CENTER_LINE_MIN, ratio));
}

/**
 * D-002/D-011：活动会话的时间线每页取 500 个请求，用游标往后翻。
 * limit 钳制到 1..500，调用方不能要一个无界页；游标只有空白时降级为「第一页」。
 */
export const TIMELINE_PAGE_SIZE = 500;

/**
 * 把调用方给的分页选项规整成 `{ limit, cursor }`：limit 取整并钳制到 1..500
 * （非有限值按 1 处理），空白游标归一成 `null`（表示第一页）。
 */
export function timelinePaginationParams(options: {
  cursor?: string | null;
  limit?: number;
}): { limit: number; cursor: string | null } {
  const requested = Math.floor(options.limit ?? TIMELINE_PAGE_SIZE);
  const limit = Math.min(
    Math.max(Number.isFinite(requested) ? requested : 1, 1),
    TIMELINE_PAGE_SIZE,
  );
  const cursor = options.cursor?.trim();
  return cursor ? { limit, cursor } : { limit, cursor: null };
}
