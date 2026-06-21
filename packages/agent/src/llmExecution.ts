import type { LlmFinishReason, LlmPurpose } from "./types.js";

export type LlmExecutionErrorCode =
  | "cancelled"
  | "timeout"
  | "provider_error"
  | "output_limit"
  | "invalid_output"
  | "budget_exhausted"
  | "stalled"
  | "tool_contract_error"
  | "deterministic_input_error";

export interface LlmExecutionPolicy {
  purpose: LlmPurpose;
  maxOutputTokens: number;
  timeoutMs: number;
  maxCalls: number;
  maxRepairCalls: number;
  maxTotalOutputTokens: number;
}

export interface LlmExecutionBudget {
  calls: number;
  repairCalls: number;
  outputTokens: number;
}

export interface LlmRetryDecision {
  retry: boolean;
  maxRetries: number;
  nextAction: "retry_same_step" | "repair_once" | "split_input" | "use_fallback" | "stop";
}

export const DEFAULT_LLM_POLICIES: Record<LlmPurpose, LlmExecutionPolicy> = {
  // Historical production data reached 7,682 completion tokens, while a local
  // model incident visibly exceeded 23k. Normal generation therefore gets a
  // 32k ceiling; runaway protection belongs to call/total budgets, not a
  // typical-response-sized single-call limit.
  agent_turn: policy("agent_turn", 32_768, 300_000, 12, 1, 98_304),
  isolated_skill: policy("isolated_skill", 32_768, 300_000, 8, 1, 65_536),
  compression: policy("compression", 8_192, 180_000, 1, 0, 8_192),
  prewarm: policy("prewarm", 256, 30_000, 1, 0, 256),
  structured_generation: policy("structured_generation", 32_768, 300_000, 2, 1, 49_152),
  structured_repair: policy("structured_repair", 16_384, 180_000, 1, 0, 16_384),
  asset_extract: policy("asset_extract", 16_384, 240_000, 2, 1, 24_576),
  asset_prompt: policy("asset_prompt", 4_096, 120_000, 1, 0, 4_096),
  worker_text: policy("worker_text", 32_768, 300_000, 2, 1, 49_152),
};

function policy(
  purpose: LlmPurpose,
  maxOutputTokens: number,
  timeoutMs: number,
  maxCalls: number,
  maxRepairCalls: number,
  maxTotalOutputTokens: number,
): LlmExecutionPolicy {
  return {
    purpose,
    maxOutputTokens,
    timeoutMs,
    maxCalls,
    maxRepairCalls,
    maxTotalOutputTokens,
  };
}

export function clampOutputTokens(
  requested: number | undefined,
  providerCapability: number | undefined,
  purpose: LlmPurpose = "worker_text",
): number {
  const policyLimit = DEFAULT_LLM_POLICIES[purpose].maxOutputTokens;
  const candidates = [requested, providerCapability, policyLimit].filter(
    (value): value is number => Number.isFinite(value) && (value ?? 0) > 0,
  );
  return Math.max(1, Math.floor(Math.min(...candidates)));
}

export function errorCodeForFinishReason(
  finishReason: LlmFinishReason,
): LlmExecutionErrorCode | null {
  if (finishReason === "length") return "output_limit";
  if (finishReason === "content_filter" || finishReason === "error") return "provider_error";
  return null;
}

export function retryDecision(code: LlmExecutionErrorCode): LlmRetryDecision {
  switch (code) {
    case "timeout":
    case "provider_error":
      return { retry: true, maxRetries: 1, nextAction: "retry_same_step" };
    case "invalid_output":
    case "tool_contract_error":
      return { retry: true, maxRetries: 1, nextAction: "repair_once" };
    case "output_limit":
      return { retry: false, maxRetries: 0, nextAction: "split_input" };
    case "cancelled":
    case "budget_exhausted":
    case "stalled":
    case "deterministic_input_error":
      return { retry: false, maxRetries: 0, nextAction: "stop" };
  }
}

export function assertBudget(
  policy: LlmExecutionPolicy,
  budget: LlmExecutionBudget,
  nextOutputTokens = 0,
): void {
  if (
    budget.calls >= policy.maxCalls ||
    budget.outputTokens + nextOutputTokens > policy.maxTotalOutputTokens
  ) {
    throw new LlmExecutionError(
      "budget_exhausted",
      `LLM budget exhausted for ${policy.purpose}: calls ${budget.calls}/${policy.maxCalls}, output tokens ${budget.outputTokens}/${policy.maxTotalOutputTokens}.`,
    );
  }
}

export class LlmExecutionError extends Error {
  constructor(
    readonly code: LlmExecutionErrorCode,
    message: string,
    readonly retry = retryDecision(code),
  ) {
    super(message);
    this.name = "LlmExecutionError";
  }
}
