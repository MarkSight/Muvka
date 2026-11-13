/** 缓冲重生成时用户的选择：采纳、只保留当前、丢弃。 */
export type RegenerateDecision = "accept" | "keepOnly" | "discard";
/** G1 缓冲契约：`stage` 暂存候选并等产品决策，返回用户决定。 */
export interface RegenerateBufferContract {
  stage(candidate: { kind: string; id: string }): Promise<RegenerateDecision>;
}

/**
 * 决定重生成走哪条路：注入的契约带 `stage` 函数就用 `buffered`（候选先暂存，用户再裁决），
 * 否则退回 `legacy-confirm`（旧的确认框流程）。
 *
 * 判定是鸭子类型，只看有没有 `stage`，不校验契约版本；契约缺失是当前默认状态。
 */
export function resolveRegenerateFlow(
  g1Contract: RegenerateBufferContract | undefined,
): "buffered" | "legacy-confirm" {
  return g1Contract && typeof g1Contract.stage === "function" ? "buffered" : "legacy-confirm";
}
