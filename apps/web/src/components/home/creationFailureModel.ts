/**
 * 把生成失败的原因串归类成人能看懂的一句话（首页画面操作失败处理, 2026-09-24）。
 *
 * 数据通道：worker/provider 失败时原样写下的 reason（`creation_generation_provider_disabled: …`、
 * `fetch failed`、`CUDA out of memory` 等，见 `TimelineOutputView.errorReason`）→ 本模块
 * → 候选卡与「我的空间」记录按 `messageKey` 查 i18n 词条渲染，原始串只放在「技术细节」里给支持用。
 *
 * 边界：纯函数，不发起请求、不抛错、不含任何用户可见文案——文案在 i18n 表，靠 `messageKey` 引用。
 * 分类只影响展示与 `data-failure-category` 属性，不决定服务端能否重试。
 *
 * 不变量：`RULES` 里第一条命中的规则生效，顺序即优先级（见该常量的注释）。
 */

/**
 * 失败类别；跨端契约里的稳定取值，候选卡把它写到 `data-failure-category` 上供测试与样式使用，
 * 新增类别要同时补 `MESSAGE_KEYS` 与 i18n 词条。
 */
export type GenerationFailureCategory =
  | "connection"
  | "local_offline"
  | "workflow"
  | "timeout"
  | "gpu_memory"
  | "reference_missing"
  | "content_policy"
  | "unknown_outcome"
  | "unsupported"
  | "download"
  | "cancelled"
  | "generic";

/** 一次失败归类的完整结果，渲染方需要的信息都在这里。 */
export interface GenerationFailureExplanation {
  category: GenerationFailureCategory;
  /** 平实说明文案的 i18n key；文案本体不在本文件。 */
  messageKey: string;
  /** 直接重试是否有意义；`false` 表示要先改配置或内容再试。目前只有测试在读它，界面尚未据此禁用重试。 */
  retryable: boolean;
}

/**
 * 判据表，顺序即优先级：`find` 取第一条命中的规则，写在前面的会遮挡后面的。
 * 匹配的是 worker/provider 原样留下的 reason 文本（英文 code 前缀、异常串，也可能含中文），
 * 新增类别时要插在比它更泛的规则之前，否则永远轮不到。
 */
const RULES: ReadonlyArray<{
  category: GenerationFailureCategory;
  test: RegExp;
  retryable: boolean;
}> = [
  { category: "cancelled", test: /\bcancell?ed\b/i, retryable: true },
  {
    category: "unknown_outcome",
    test: /outcome is unknown|submission_outcome_unknown/i,
    retryable: true,
  },
  {
    category: "content_policy",
    test: /sensitive|moderation|content[ _-]?policy|违规|审核|safety/i,
    retryable: false,
  },
  {
    category: "gpu_memory",
    test: /out of memory|\bOOM\b|CUDA|allocation on device/i,
    retryable: true,
  },
  {
    category: "workflow",
    test: /workflow_binding_(missing|stale)|workflow_missing/i,
    retryable: false,
  },
  {
    category: "connection",
    test: /provider_disabled|provider_unavailable|not configured|unauthori[sz]ed|\b401\b|\b403\b|api key/i,
    retryable: false,
  },
  {
    category: "local_offline",
    test: /ECONNREFUSED|ECONNRESET|fetch failed|socket hang up|comfyui.*(offline|unreachable)|network/i,
    retryable: true,
  },
  { category: "timeout", test: /timeout|timed out|ETIMEDOUT/i, retryable: true },
  {
    category: "reference_missing",
    test: /input_version_missing|media version is gone|input_version_forbidden/i,
    retryable: false,
  },
  {
    category: "unsupported",
    test: /provider_unsupported|not_wired|capability_conflict|modality_unsupported/i,
    retryable: false,
  },
  { category: "download", test: /could not download|poll_missing_url/i, retryable: true },
];

/**
 * 类别 → i18n key；表是穷尽的（`Record` 键类型保证每个类别都有词条），
 * 渲染方拿到 key 后自己查表，本文件不拼文案。
 */
const MESSAGE_KEYS: Record<GenerationFailureCategory, string> = {
  connection: "creationFailureConnection",
  local_offline: "creationFailureLocalOffline",
  workflow: "creationFailureWorkflow",
  timeout: "creationFailureTimeout",
  gpu_memory: "creationFailureGpuMemory",
  reference_missing: "creationFailureReferenceMissing",
  content_policy: "creationFailureContentPolicy",
  unknown_outcome: "creationFailureUnknownOutcome",
  unsupported: "creationFailureUnsupported",
  download: "creationFailureDownload",
  cancelled: "creationFailureCancelled",
  generic: "creationFailureGeneric",
};

/**
 * 归类一条失败原因。
 *
 * `null`/`undefined`/空串都没有判据可匹配，按 `generic` 处理且可重试——「没拿到原因」不等于
 * 「不可重试」；同样，任何不认识的 reason 也落回 `generic` + 可重试，不会因为服务端新增了
 * 一种失败文案就禁用重试按钮。
 */
export function explainGenerationFailure(
  reason: string | null | undefined,
): GenerationFailureExplanation {
  const text = reason ?? "";
  const rule = RULES.find((entry) => entry.test.test(text));
  const category = rule?.category ?? "generic";
  return {
    category,
    messageKey: MESSAGE_KEYS[category],
    retryable: rule?.retryable ?? true,
  };
}
