/**
 * Generation failure explanations (首页画面操作失败处理, 2026-09-24).
 *
 * Worker/provider failures reach the timeline as raw reason strings
 * (`creation_generation_provider_disabled: enable comfyui in Settings → …`,
 * `fetch failed`, `CUDA out of memory`, …). The creator sees a plain category
 * message with the next step; the raw text stays available behind a
 * "technical details" disclosure for support. Pure — the card renders it.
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

export interface GenerationFailureExplanation {
  category: GenerationFailureCategory;
  /** i18n key of the plain-language message. */
  messageKey: string;
  /** Whether a straight retry makes sense (else fix something first). */
  retryable: boolean;
}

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
