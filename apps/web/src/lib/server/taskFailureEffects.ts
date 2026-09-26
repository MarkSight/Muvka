import type { MarkArtLandDb } from "@markartland/db";
import type { TaskRow } from "@markartland/tasks";
import { applyTaskTerminalEffects } from "./taskTerminalEffects";

/**
 * 任务以 `failed` 收场时，把关联对象的状态对回失败。
 *
 * worker 自己在 catch 块里就会把目标置为失败，所以常规情况这里是空操作——状态转换 helper
 * 发现行已经是目标状态时会返回 `reused`。它兜的是 worker 走到第一次状态转换之前就失败的情况：
 * 缺 `relatedObject`、入队到派发之间行被删、空提示词、解析不到 provider。这些错误从 worker 的
 * preflight 抛出，任务行变成 `failed`，而资产/分镜/轨道永远停在 `queued`：UI 上是一张永远排队、
 * 没有错误提示的卡片，也没有任何东西会重试它。
 *
 * 兼容入口：聚焦测试与旧的内部导入仍用它。策略与写入都归 {@link applyTaskTerminalEffects}；
 * 活动的 `onTaskChange` 钩子直接调用那个统一所有者。
 */
export function applyTaskFailureEffects(db: MarkArtLandDb, task: TaskRow): void {
  if (task.state !== "failed") return;
  applyTaskTerminalEffects(db, task);
}
