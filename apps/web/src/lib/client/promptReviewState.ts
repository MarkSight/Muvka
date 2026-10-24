/**
 * 「增强」候选流程的评审状态形状：候选从生成到接受 / 丢弃之间的四态，与要不要先出候选的判定。
 *
 * 设计来源 `docs/designs/2026-08-12-提示词可控编辑与增强.md`：D-004 增强模式分 auto / on / off，
 * `on` 先出候选再提交、`off` 保持原有直写路径、`auto` 交给阈值判断。本模块只持有判定与状态名，
 * 候选文本与迁移编排由消费组件（GenerationBar）自己管理。
 */

import type { EnhanceMode } from "./generationBarState";

/** 候选流程的四个状态；`idle` 不渲染 diff，`generating`/`ready` 才挂评审界面。 */
export type ReviewStatus = "idle" | "generating" | "ready" | "error";

/**
 * 这次生成要不要先出候选再提交（D-004）。
 *
 * `on` 一律出，`off` 一律不出，`auto` 按当前文本长度是否达到 `autoThreshold` 决定。
 * 阈值常量归 `generationBarState`，本函数只接收它。
 */
export function shouldProduceCandidate(
  mode: EnhanceMode,
  textLength: number,
  autoThreshold: number,
): boolean {
  if (mode === "on") return true;
  if (mode === "off") return false;
  return textLength >= autoThreshold;
}
