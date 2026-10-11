/**
 * 失败后「重试」与成片「重新生成」的产品语义：文案与确认门的唯一出口。
 *
 * 设计来源：`docs/designs/2026-10-09-成片后续改进.md` §7A 决议 Q5。
 * 三类动作：
 *   1. 免费重试（`comfy_submission_not_delivered`）：请求确定没发出去，预占已释放，按钮写「不扣费」，直接提交；
 *   2. 有重复风险（`comfy_submission_unconfirmed`）：请求可能已送达且对账不可用，点击后必须先确认，确认前不提交；
 *   3. 重新生成：已有成片再生成会再次消耗积分，由调用方用 {@link regenerateCreditsConfirm} 确认。
 *   其余失败保持普通「重试」，不在这里编造计费语义。
 * 边界：纯函数，不发请求、不持有状态；失败码的识别复用 `findDiagnosticCode`（与白话词条同一份登记）。
 * 费用预估：仓库里还没有客户端可用的积分预估入口（`costQuoteBridge` 恒为 unavailable，且单位是 USD），
 * 所以重新生成只写「将再次消耗积分」，不显示预计数值；预估入口落地后在 `regenerateCreditsConfirm` 一处接入。
 */

import type { ConfirmOptions } from "@/components/ConfirmDialog";
import type { Dict } from "@/lib/i18n/dictionaries";
import { findDiagnosticCode } from "./diagnosticCodeText";
import type { TaskLike } from "./taskButtons";

export type RetryKind = "plain" | "free" | "duplicate_risk";

/** 按失败原因里的诊断码判定重试类别；空原因与未登记的码都是普通重试。 */
export function retryKindOf(reason: string | null | undefined): RetryKind {
  if (!reason) return "plain";
  const code = findDiagnosticCode(reason);
  if (code === "comfy_submission_not_delivered") return "free";
  if (code === "comfy_submission_unconfirmed") return "duplicate_risk";
  return "plain";
}

/** 重试按钮文案：只有「确定没发出去」写「不扣费」；有重复风险的按钮仍叫「重试」，风险在确认框里说。 */
export function retryActionLabel(kind: RetryKind, t: Dict): string {
  return kind === "free" ? t.retryFree : t.queueRetry;
}

/** 点击重试前的确认框；只有可能重复生成的重试需要，其余返回 null（直接提交）。 */
export function retryConfirm(kind: RetryKind, t: Dict): ConfirmOptions | null {
  if (kind !== "duplicate_risk") return null;
  return {
    title: t.retryDuplicateTitle,
    message: t.retryDuplicateConfirm,
    confirmLabel: t.retryDuplicateConfirmLabel,
  };
}

/** 已有成片再次生成的确认框：说明会再次消耗积分（见文件头的费用预估说明）。 */
export function regenerateCreditsConfirm(t: Dict): ConfirmOptions {
  return { message: t.regenerateCreditsConfirm, confirmLabel: t.regenerate };
}

/**
 * 某条视频轨最新一次成片任务的失败原因；最新一条是成功、仍在跑或没有任务时返回 null。
 *
 * 只看 `video_generation` 且关联到该轨的终态任务，取创建时间最新的一条（口径同 `latestObjectPromptFailure`）。
 */
export function latestVideoFailureReason(tasks: TaskLike[], trackId: string): string | null {
  const latest = tasks
    .filter(
      (task) =>
        task.type === "video_generation" &&
        task.relatedObject?.kind === "video_track" &&
        task.relatedObject.id === trackId &&
        (task.state === "failed" || task.state === "succeeded"),
    )
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0];
  return latest?.state === "failed" ? (latest.failureReason ?? null) : null;
}

/** 批量重试确认消息：选中项里有可能重复生成的，就在原消息（费用 / 等待估计）后追加一段提醒。 */
export function batchRetryMessage(
  base: string,
  reasons: ReadonlyArray<string | null | undefined>,
  t: Dict,
): string {
  return reasons.some((reason) => retryKindOf(reason) === "duplicate_risk")
    ? `${base}\n\n${t.retryDuplicateBatchNote}`
    : base;
}
