/**
 * 一次 LLM 执行的预算与超时契约：按调用用途（`LlmPurpose`）给出超时、调用次数与输出 token 上限，
 * 并把 finishReason 和失败归类成稳定的执行错误码。
 *
 * 数据通道：调用方（`session.ts` 的回合循环、宿主 `llm.ts` 的文本调用、worker）取
 * `DEFAULT_LLM_POLICIES[purpose]` 建预算，再用 `assertBudget` / `clampOutputTokens` 约束这一次执行。
 * 边界：本模块不解析 provider 与模型（解析在 `apps/web/src/lib/server/llm.ts` 的 `resolveTextLlm`），
 * 也不发请求，只提供数字和错误分类。
 * 单位：`timeoutMs` 为 ms；`maxOutputTokens`、`maxTotalOutputTokens` 为 token 数。
 */

import { TEXT_GENERATION_TOKEN_LIMIT } from "@muvka/shared";
import type { LlmFinishReason, LlmPurpose } from "./types.js";

/** 执行失败分类。审计与重试判定按它分支，不要解析 message 文本。 */
export type LlmExecutionErrorCode =
  | "cancelled"
  | "timeout"
  | "provider_error"
  | "output_limit"
  | "invalid_output"
  | "incomplete"
  | "budget_exhausted"
  | "stalled"
  | "tool_contract_error"
  | "deterministic_input_error";

/** 某个用途的执行上限。 */
export interface LlmExecutionPolicy {
  purpose: LlmPurpose;
  /** 单次请求的输出上限（token 数）；最终还要被 provider 能力与请求值夹一次，见 `clampOutputTokens`。 */
  maxOutputTokens: number;
  /** 单次请求的墙钟超时，单位 ms。 */
  timeoutMs: number;
  /** 该用途允许的调用次数上限（调用前判定，所以实际最多调用这么多次）。 */
  maxCalls: number;
  /** 其中允许的修复调用次数。 */
  maxRepairCalls: number;
  /** 整轮累计输出上限（token 数），含修复调用。 */
  maxTotalOutputTokens: number;
}

/** 调用方自己维护的可变计数器，每次调用后累加；`assertBudget` 只读它。 */
export interface LlmExecutionBudget {
  /** 已发起的调用次数。 */
  calls: number;
  /** 其中属于修复的调用次数。 */
  repairCalls: number;
  /** 已累计的完成 token 数。 */
  outputTokens: number;
}

/** `retryDecision` 的结论：是否重试、允许几次、下一步换什么动作。 */
export interface LlmRetryDecision {
  /** 是否值得重试。 */
  retry: boolean;
  /** 建议的重试次数上限；真的要不要重试由调用方决定。 */
  maxRetries: number;
  /** 重试方式：原步骤重试 / 修复一次 / 拆小输入 / 换兜底 / 停止。 */
  nextAction: "retry_same_step" | "repair_once" | "split_input" | "use_fallback" | "stop";
}

/**
 * 各用途的默认执行上限。
 *
 * 输出上限统一取 `TEXT_GENERATION_TOKEN_LIMIT`（256k）：共用同一个天花板，避免某个用途的策略
 * 把本身合法的结果截断（回归用例见 `llmExecution.test.ts` 的 20260622 一条）；真正的失控保护
 * 靠调用次数与墙钟时间。超时按用途分档，交互轮 300s、隔离技能子循环 900s、压缩/修复 180s、预热 30s。
 *
 * 用途与调用点的对应：`agent_turn` 是主 Agent 一轮，`isolated_skill` 是隔离子循环（`toolLoop.ts`），
 * `compression`/`prewarm` 是会话压缩与缓存预热（`session.ts`），其余五个
 * （`structured_generation`/`structured_repair`/`asset_extract`/`asset_prompt`/`worker_text`）
 * 是宿主侧的文本调用（`apps/web/src/lib/server/` 下的 worker 与提示词生成）。
 */
export const DEFAULT_LLM_POLICIES: Record<LlmPurpose, LlmExecutionPolicy> = {
  agent_turn: policy("agent_turn", 300_000, 12, 1),
  // 本地模型生成长文档（分镜表、导演计划）一轮要产出上万 token，300s 不够；放宽到 900s。
  isolated_skill: policy("isolated_skill", 900_000, 8, 1),
  compression: policy("compression", 180_000, 1, 0),
  prewarm: policy("prewarm", 30_000, 1, 0),
  structured_generation: policy("structured_generation", 300_000, 2, 1),
  structured_repair: policy("structured_repair", 180_000, 1, 0),
  asset_extract: policy("asset_extract", 240_000, 2, 1),
  asset_prompt: policy("asset_prompt", 120_000, 1, 1),
  worker_text: policy("worker_text", 300_000, 2, 1),
};

/**
 * 组装一条策略。总输出预算与单次上限取同一个值：这一轮最多产出一次上限的量，
 * 超出即 `budget_exhausted`，不用再维护第二套数字。
 */
function policy(
  purpose: LlmPurpose,
  timeoutMs: number,
  maxCalls: number,
  maxRepairCalls: number,
  maxOutputTokens = TEXT_GENERATION_TOKEN_LIMIT,
): LlmExecutionPolicy {
  return {
    purpose,
    maxOutputTokens,
    timeoutMs,
    maxCalls,
    maxRepairCalls,
    maxTotalOutputTokens: maxOutputTokens,
  };
}

/**
 * 取请求值、provider 能力值、用途策略上限三者的最小值，向下取整，最小为 1。
 *
 * 无效值（`undefined`、非有限数、≤0）不参与取最小，所以三者都无效时结果是 1 而不是 `NaN`：
 * 「拿不准就只给 1 个 token」比发出一个没有上限的请求安全。省略 `purpose` 时按 `worker_text` 计。
 */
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

/**
 * finishReason → 错误码，返回 null 表示这次结束不算错误。
 *
 * `length` 归为 `output_limit`：输出被上限截断，是「没写完」不是「调用失败」，
 * 宿主的审计据此标记 truncated。
 */
export function errorCodeForFinishReason(
  finishReason: LlmFinishReason,
): LlmExecutionErrorCode | null {
  if (finishReason === "length") return "output_limit";
  if (finishReason === "content_filter" || finishReason === "error") return "provider_error";
  return null;
}

/**
 * 按错误码给出重试建议。
 *
 * 产品决策（2026-10-10，docs/designs/2026-10-10-生成任务不停止与来源锁定.md）：生成任务只有
 * 取消（用户暂停/掉线）与预算耗尽允许停止；超时、provider 报错按原步骤重试一次，结构不对
 * （非法输出、工具契约错误）允许一次修复调用，输出超长、必需工具未提交（incomplete）与
 * 停滞（stalled）也按原步骤重试。deterministic_input_error 由骨架来源锁预防，不靠重试。
 * 这里只给建议，真正重试与否由调用方决定。
 */
export function retryDecision(code: LlmExecutionErrorCode): LlmRetryDecision {
  switch (code) {
    case "timeout":
    case "provider_error":
      return { retry: true, maxRetries: 1, nextAction: "retry_same_step" };
    case "invalid_output":
    case "tool_contract_error":
      return { retry: true, maxRetries: 1, nextAction: "repair_once" };
    case "output_limit":
    case "incomplete":
    case "stalled":
      return { retry: true, maxRetries: 1, nextAction: "retry_same_step" };
    case "cancelled":
    case "budget_exhausted":
    case "deterministic_input_error":
      return { retry: false, maxRetries: 0, nextAction: "stop" };
  }
}

/**
 * 调用前检查预算，超出即抛 `budget_exhausted`。
 *
 * 判定在调用之前：`calls >= maxCalls` 失败，所以一轮最多发起 `maxCalls` 次；
 * 输出侧 `outputTokens + nextOutputTokens > maxTotalOutputTokens` 才算超（正好等于上限仍放行）。
 * `nextOutputTokens` 是调用方对本次输出量的预估，给 0 表示不预扣。
 */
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

/**
 * 从 provider 抛出的错误里读 HTTP 状态码；SDK 的 `APICallError` 与测试 fake 都带 `statusCode`。
 * 读不到（网络中断、socket 关闭、非 HTTP 错误）返回 undefined，由调用方按瞬时故障处理。
 */
export function providerErrorStatus(error: unknown): number | undefined {
  const status = (error as { statusCode?: unknown } | null | undefined)?.statusCode;
  return typeof status === "number" && Number.isFinite(status) ? status : undefined;
}

/**
 * provider 明确拒绝时还值不值得重试。
 *
 * 4xx（除了 408 请求超时、409 冲突、425 过早重试、429 限流）是「这次请求本身不会被接受」：
 * 401 密钥失效、403 无权限、404 模型不存在、400 请求格式不对，重试只会把任务无限挂在队列里
 * （2026-10-11：key 失效的任务会一直退避重试，直到用户手动删掉）。其余（无状态码的网络中断、
 * 5xx、429）按瞬时故障继续重试。
 */
export function providerErrorAllowsRetry(error: unknown): boolean {
  // 容量拒绝是 400，但它是「这份输入放不进这个模型」，不是瞬时故障；重试只会重复被拒。
  if (isContextWindowRejection(error)) return false;
  const status = providerErrorStatus(error);
  if (status === undefined) return true;
  // 4xx 之外（3xx/5xx、以及非 HTTP 数字）按瞬时故障处理。
  if (status < 400 || status > 499) return true;
  return PROVIDER_RETRYABLE_4XX.has(status);
}

/** 4xx 里仍值得重试的例外：请求超时、并发冲突、过早重试、限流。 */
const PROVIDER_RETRYABLE_4XX = new Set([408, 409, 425, 429]);

/**
 * 不报数字的容量拒绝文案。
 *
 * 有的网关只给一句「超上下文了」，既不带窗口也不带输入计数（实测火山连接上的
 * `deepseek-v4-flash` 回 `[code=context_length_exceeded] Input is too long: the request exceeds
 * the model's token context limit…`）。这类拒绝同样只能换输入，不能靠降输出预算或重试解决，
 * 所以要和带数字的 `maximum context length` 一样被认出来。
 */
const CONTEXT_WINDOW_REJECTION =
  /context[ _-]?length[ _-]?exceeded|maximum context length|context window (?:is )?(?:too small|exceeded|exhausted)|exceeds? (?:the )?model'?s? (?:maximum )?(?:token )?context (?:limit|length|window)|input is too long|prompt is too long|(?:request|input|prompt) (?:is )?too long for (?:this|the selected) model|token (?:context )?limit exceeded/i;

/** 是不是「这份输入放不进这个模型」的容量拒绝；只看文案，不看状态码。 */
export function isContextWindowRejection(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return message.length > 0 && CONTEXT_WINDOW_REJECTION.test(message);
}

/** 执行错误：`code` 供审计与重试分类；不显式传 `retry` 时按 `retryDecision(code)` 取默认建议。 */
export class LlmExecutionError extends Error {
  /**
   * @param code 失败分类，决定默认重试建议
   * @param message 给人看的说明；审计与重试都不解析它
   * @param retry 覆盖默认重试建议，一般不用传
   */
  constructor(
    readonly code: LlmExecutionErrorCode,
    message: string,
    readonly retry = retryDecision(code),
  ) {
    super(message);
    this.name = "LlmExecutionError";
  }
}
