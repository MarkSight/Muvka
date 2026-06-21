import { describe, expect, it } from "vitest";
import {
  DEFAULT_LLM_POLICIES,
  LlmExecutionError,
  assertBudget,
  clampOutputTokens,
  errorCodeForFinishReason,
  retryDecision,
} from "../llmExecution.js";

describe("统一 LLM 执行契约", () => {
  it("同时受任务策略、请求值和 provider 能力上限约束", () => {
    expect(clampOutputTokens(20_000, 32_768, "asset_prompt")).toBe(4_096);
    expect(clampOutputTokens(2_048, 32_768, "asset_prompt")).toBe(2_048);
    expect(clampOutputTokens(undefined, 128, "asset_extract")).toBe(128);
  });

  it("为真实长回复保留高于历史峰值的正常余量", () => {
    expect(DEFAULT_LLM_POLICIES.agent_turn.maxOutputTokens).toBeGreaterThanOrEqual(32_768);
    expect(DEFAULT_LLM_POLICIES.structured_generation.maxOutputTokens).toBeGreaterThanOrEqual(
      32_768,
    );
    expect(clampOutputTokens(undefined, 32_768, "agent_turn")).toBe(32_768);
  });

  it("输出长度结束被分类为不可原样重试", () => {
    expect(errorCodeForFinishReason("length")).toBe("output_limit");
    expect(retryDecision("output_limit")).toEqual({
      retry: false,
      maxRetries: 0,
      nextAction: "split_input",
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
