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

/**
 * 这次提交是否「明确未送达」：分类 `not_accepted` 且阶段标记是连接 / 上传，即 `/prompt` 一定还没发出。
 * 分类与阶段互相印证，任何一个被改坏都不会误判。只读阶段标记，不解析文案，也不沿 `cause` 链往下找
 * （外层的分类就是最终结论）。计费释放与自动重提共用这一个判定，避免两处口径漂移。
 */
export function isUndeliveredSubmission(err: unknown): boolean {
  if (!(err instanceof ComfySubmissionError)) return false;
  return (
    err.classification === "not_accepted" && (err.stage === "connect" || err.stage === "upload")
  );
}

/**
 * 这次提交失败能否让计费释放预占（Q1 窄范围）：只有明确未送达（{@link isUndeliveredSubmission}）。
 * `maybe_accepted`、`rejected`、阶段为 `prompt_sent` 的一律否——请求可能已送达，预占要留给对账。
 */
export function submissionFailureReleasesReservation(err: unknown): boolean {
  return isUndeliveredSubmission(err);
}

/**
 * 异步生成的自动重提标注（D-212）：写成任务中心认识的 `retry` 字段。
 * 只有明确未送达才允许自动重提（次数预算由任务中心的 `retryCount / maxRetries` 管）；
 * 其余一律 `retry: false`——maybe_accepted 重提可能重复出片，rejected 重提只会再被拒。
 * 就地标注并返回同一个错误对象，保持 `instanceof ComfySubmissionError`。
 */
export function markComfySubmissionRetryPolicy<T>(err: T): T {
  if (!(err instanceof ComfySubmissionError)) return err;
  Object.assign(err, {
    retry: isUndeliveredSubmission(err)
      ? { retry: true, nextAction: "retry_automatically" }
      : { retry: false, nextAction: "inspect_failure" },
  });
  return err;
}
