import { TEXT_GENERATION_TOKEN_LIMIT } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_LLM_POLICIES,
  LlmExecutionError,
  assertBudget,
  clampOutputTokens,
  errorCodeForFinishReason,
  providerErrorAllowsRetry,
  retryDecision,
} from "../llmExecution.js";

describe("统一 LLM 执行契约", () => {
  it("同时受请求值和 provider 能力上限约束", () => {
    expect(clampOutputTokens(20_000, TEXT_GENERATION_TOKEN_LIMIT, "asset_prompt")).toBe(20_000);
    expect(clampOutputTokens(2_048, TEXT_GENERATION_TOKEN_LIMIT, "asset_prompt")).toBe(2_048);
    expect(clampOutputTokens(undefined, 128, "asset_prompt")).toBe(128);
  });

  it("regression: 所有生成用途统一允许 256k 输出（20260622-生成对象32k异常截断.md）", () => {
    for (const policy of Object.values(DEFAULT_LLM_POLICIES)) {
      expect(policy.maxOutputTokens).toBe(TEXT_GENERATION_TOKEN_LIMIT);
      expect(policy.maxTotalOutputTokens).toBe(TEXT_GENERATION_TOKEN_LIMIT);
    }
    expect(clampOutputTokens(undefined, TEXT_GENERATION_TOKEN_LIMIT, "agent_turn")).toBe(
      TEXT_GENERATION_TOKEN_LIMIT,
    );
  });

  it("regression: 除取消/预算/确定性输入错误外都可重试（2026-10-10-生成任务不停止与来源锁定.md）", () => {
    // 用户裁决：生成任务只有取消（暂停/掉线）与预算耗尽允许停止。
    for (const code of [
      "timeout",
      "provider_error",
      "invalid_output",
      "tool_contract_error",
      "output_limit",
      "incomplete",
      "stalled",
    ] as const) {
      expect(retryDecision(code), code).toMatchObject({ retry: true });
    }
    expect(retryDecision("cancelled")).toMatchObject({ retry: false, nextAction: "stop" });
    expect(retryDecision("budget_exhausted")).toMatchObject({ retry: false, nextAction: "stop" });
    expect(retryDecision("deterministic_input_error")).toMatchObject({
      retry: false,
      nextAction: "stop",
    });
  });

  it("输出超长按原步骤重试，不再判死", () => {
    expect(errorCodeForFinishReason("length")).toBe("output_limit");
    expect(retryDecision("output_limit")).toEqual({
      retry: true,
      maxRetries: 1,
      nextAction: "retry_same_step",
    });
  });

  it("非法结构只允许一次短修复，取消不允许重试", () => {
    expect(retryDecision("invalid_output")).toMatchObject({
      retry: true,
      maxRetries: 1,
      nextAction: "repair_once",
    });
    expect(retryDecision("cancelled")).toMatchObject({ retry: false, maxRetries: 0 });
  });

  it("调用次数或总输出预算耗尽时抛出明确错误", () => {
    const policy = DEFAULT_LLM_POLICIES.asset_prompt;
    expect(() =>
      assertBudget(policy, { calls: policy.maxCalls, repairCalls: 0, outputTokens: 0 }),
    ).toThrowError(LlmExecutionError);
    expect(() =>
      assertBudget(
        policy,
        {
          calls: 0,
          repairCalls: 0,
          outputTokens: policy.maxTotalOutputTokens,
        },
        1,
      ),
    ).toThrow(/budget exhausted/i);
  });
});

// 对应 docs/fixlog/2026-10-11-model-input-capacity-guard.md：4xx 是 provider 明确拒绝，
// key 失效 / 模型名不存在这类原因重试多少次都不会好；只有瞬时故障值得继续重试。
describe("provider 拒绝的重试分类", () => {
  const withStatus = (statusCode: number) =>
    Object.assign(new Error(`provider rejected with ${statusCode}`), {
      name: "AI_APICallError",
      statusCode,
    });

  it.each([401, 403, 404, 400, 422])("%d：配置与鉴权类明确拒绝不再重试", (statusCode) => {
    expect(providerErrorAllowsRetry(withStatus(statusCode))).toBe(false);
  });

  it.each([408, 409, 425, 429, 500, 502, 503, 504])("%d：瞬时故障继续重试", (statusCode) => {
    expect(providerErrorAllowsRetry(withStatus(statusCode))).toBe(true);
  });

  it("没有状态码的错误按瞬时故障处理（网络中断、socket 中断）", () => {
    expect(providerErrorAllowsRetry(new Error("fetch failed"))).toBe(true);
    expect(providerErrorAllowsRetry({})).toBe(true);
    expect(providerErrorAllowsRetry("plain string failure")).toBe(true);
  });

  it("非有限状态码不参与判定", () => {
    expect(providerErrorAllowsRetry(withStatus(Number.NaN))).toBe(true);
    expect(providerErrorAllowsRetry(withStatus(999))).toBe(true);
  });
});
