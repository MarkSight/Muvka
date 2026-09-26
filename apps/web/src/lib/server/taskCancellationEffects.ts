/**
 * 任务取消副作用的历史入口，现在统一转发给 {@link applyTaskTerminalEffects}。
 *
 * 仅为旧导入与聚焦测试保留；活动的任务变更钩子（`context.ts` 的 `safeObserver`）
 * 直接调用统一所有者。本模块不持有任何策略。
 */
import type { MarkArtLandDb } from "@markartland/db";
import type { TaskRow } from "@markartland/tasks";
import { applyTaskTerminalEffects } from "./taskTerminalEffects";

/**
 * 只处理 `cancelled` 任务：按 `TASK_TERMINAL_EFFECT_POLICIES` 施加对应的取消效果；
 * 其他状态直接返回。重复调用安全，状态转换 helper 对已是目标状态的对象会跳过。
 */
export function applyTaskCancellationEffects(db: MarkArtLandDb, task: TaskRow): void {
  if (task.state !== "cancelled") return;
  applyTaskTerminalEffects(db, task);
}
