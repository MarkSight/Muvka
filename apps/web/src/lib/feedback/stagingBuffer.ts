/** 三态缓冲的状态：`staged` 是唯一非终态，其余三个都是终态且不再迁移。 */
export type StagingState = "staged" | "accepted" | "keptOnly" | "discarded";
/** 用户对暂存内容的选择；每个动作对应一个终态。 */
export type StagingActionKind = "accept" | "keepOnly" | "discard";

/**
 * 暂存缓冲的状态机：从 `staged` 迁到某个终态并返回新状态。
 *
 * 当前状态不是 `staged` 时抛错（fail-fast）——UI 层理应在终态下禁用按钮，命中即程序员错误；
 * 未知 action 抛 `TypeError`。
 * 只算状态、不看数据：回写业务失败时状态留在 `staged`，由调用方重试，不存在「卡在中间」的脏状态。
 * 设计来源：`docs/designs/2026-08-12-交互反馈与撤销原语.md` D-013/D-014。
 */
export function transitionStaging(current: StagingState, action: StagingActionKind): StagingState {
  if (current !== "staged") {
    throw new Error(`staging buffer is already terminal: ${current}`);
  }
  if (action === "accept") return "accepted";
  if (action === "keepOnly") return "keptOnly";
  if (action === "discard") return "discarded";
  throw new TypeError(`staging action is invalid: ${String(action)}`);
}
