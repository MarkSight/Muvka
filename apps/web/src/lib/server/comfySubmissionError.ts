/**
 * ComfyUI 提交失败的分类（D-210）：把「请求到底有没有送到网关」讲清楚，供重试、计费与恢复各自决策。
 *
 * 独立成模块是因为 `workers.ts` 只需要这个错误类型，不应该为此依赖整个传输层（`comfyClient.ts`）。
 * 分类只来自传输层代码里的阶段标记，不解析错误文案。
 */

/**
 * 提交结果分类（D-210）。依据是代码里的阶段标记，不是错误文案：
 * - `not_accepted`：`/prompt` 尚未发出（连接未建立、参考图上传阶段失败），网关不可能收到任务；
 * - `maybe_accepted`：`/prompt` 已发出但没拿到可用响应或 prompt_id，任务可能已在远端排队；
 * - `rejected`：网关明确拒绝（4xx、节点校验错误）。
 */
export type ComfySubmissionClass = "not_accepted" | "maybe_accepted" | "rejected";
/** 失败发生的提交阶段：连接建立 / 参考图上传 / `/prompt` 已发出。 */
export type ComfySubmissionStage = "connect" | "upload" | "prompt_sent";

/** 分类对应的诊断码；`rejected` 没有专属码，沿用网关原始报错。 */
const SUBMISSION_DIAGNOSTIC_CODE: Record<ComfySubmissionClass, string | null> = {
  not_accepted: "comfy_submission_not_delivered",
  maybe_accepted: "comfy_submission_unconfirmed",
  rejected: null,
};

/**
 * 带分类的提交失败。`message` 以 `[诊断码] ` 开头（`rejected` 除外），任务页据此翻成三语白话；
 * 原始错误在 `cause`。本类不改变重试策略，只负责把「送达没有」讲清楚。
 */
export class ComfySubmissionError extends Error {
  readonly code = "comfy_submission_error";

  constructor(
    readonly classification: ComfySubmissionClass,
    readonly stage: ComfySubmissionStage,
    original: Error,
  ) {
    const diagnostic = SUBMISSION_DIAGNOSTIC_CODE[classification];
    super(diagnostic ? `[${diagnostic}] ${original.message}` : original.message);
    this.name = "ComfySubmissionError";
    (this as { cause?: unknown }).cause = original;
  }
}

/** 取一个错误的提交分类；不是 {@link ComfySubmissionError} 返回 null（本地校验失败、取消等）。 */
export function comfySubmissionClass(err: unknown): ComfySubmissionClass | null {
  return err instanceof ComfySubmissionError ? err.classification : null;
}
