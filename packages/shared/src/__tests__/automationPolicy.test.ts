/**
 * 自动生产策略的纯函数判据测试。
 *
 * 覆盖三件事：产品默认值、总开关与逐门开关的组合、以及「哪些门状态允许自动通过」这一
 * 安全边界（fail 与指纹过期永远不放行）。
 */

import { describe, expect, it } from "vitest";
import {
  AUTOMATION_ACTOR_ID,
  AUTOMATION_POLICY_VERSION,
  AutomationPolicySchema,
  defaultAutomationPolicy,
  isAutomationActor,
  isGateAutomated,
  policyAllowsCandidateAdoption,
  policyContinuityConfirmation,
  reviewAutomationPolicy,
} from "../automationPolicy.js";

describe("automationPolicy", () => {
  it("默认是自动生产，且每项门都已打开", () => {
    const policy = defaultAutomationPolicy(undefined);
    expect(policy.mode).toBe("auto");
    expect(policy.version).toBe(AUTOMATION_POLICY_VERSION);
    expect(policy.gates).toEqual({
      candidateAdoption: "auto",
      keyframeApproval: "auto",
      continuityAck: "auto",
      productionDecision: "auto",
      deliveryReview: "auto",
    });
    expect(isGateAutomated(policy, "candidateAdoption")).toBe(true);
  });

  it("部署开关 review 回退到逐项人工确认，未知值按默认 auto 处理", () => {
    expect(defaultAutomationPolicy("review").mode).toBe("review");
    expect(defaultAutomationPolicy("REVIEW").mode).toBe("auto");
    expect(defaultAutomationPolicy("").mode).toBe("auto");
  });

  it("局部策略补默认值：只写 mode 也能解析出完整门表", () => {
    const parsed = AutomationPolicySchema.parse({ mode: "review" });
    expect(parsed.mode).toBe("review");
    expect(parsed.gates.candidateAdoption).toBe("auto");
    expect(parsed.adoption.acceptProvisional).toBe(true);
  });

  it("总开关 review 时任何门都不自动；auto 时逐门开关生效", () => {
    const review = reviewAutomationPolicy();
    expect(isGateAutomated(review, "candidateAdoption")).toBe(false);
    expect(isGateAutomated(review, "deliveryReview")).toBe(false);
    const auto = AutomationPolicySchema.parse({
      mode: "auto",
      gates: { candidateAdoption: "auto", deliveryReview: "manual" },
    });
    expect(isGateAutomated(auto, "candidateAdoption")).toBe(true);
    expect(isGateAutomated(auto, "deliveryReview")).toBe(false);
  });

  it("采用判据：pass/manual/warn/unavailable/legacy 可自动，fail 与 stale 永远不放行", () => {
    const policy = defaultAutomationPolicy(undefined);
    for (const status of [
      "pass",
      "manual",
      "warn",
      "unavailable",
      "legacy_unverifiable",
    ] as const) {
      expect(policyAllowsCandidateAdoption(policy, { status })).toBe(true);
    }
    expect(policyAllowsCandidateAdoption(policy, { status: "fail" })).toBe(false);
    expect(policyAllowsCandidateAdoption(policy, { status: "pass", stale: true })).toBe(false);
    expect(policyAllowsCandidateAdoption(policy, { status: "warn", stale: true })).toBe(false);
  });

  it("采用判据可收紧：不接 provisional 时不自动采用 warn/unavailable，不接旧候选时不自动采用 legacy", () => {
    const strict = AutomationPolicySchema.parse({
      adoption: { acceptProvisional: false, acceptLegacy: false, maxAutoAdoptPerTarget: 1 },
    });
    expect(policyAllowsCandidateAdoption(strict, { status: "pass" })).toBe(true);
    expect(policyAllowsCandidateAdoption(strict, { status: "warn" })).toBe(false);
    expect(policyAllowsCandidateAdoption(strict, { status: "unavailable" })).toBe(false);
    expect(policyAllowsCandidateAdoption(strict, { status: "legacy_unverifiable" })).toBe(false);
  });

  it("review 模式下采用判据一律不放行", () => {
    const review = reviewAutomationPolicy();
    expect(policyAllowsCandidateAdoption(review, { status: "pass" })).toBe(false);
    expect(policyAllowsCandidateAdoption(review, { status: "legacy_unverifiable" })).toBe(false);
  });

  it("连续性确认：自动模式给出固定的自动执行者与理由，review 模式不给", () => {
    const auto = defaultAutomationPolicy(undefined);
    const confirmation = policyContinuityConfirmation(auto);
    expect(confirmation).toEqual({
      confirmed: true,
      actor: AUTOMATION_ACTOR_ID,
      reason: `auto-production:${AUTOMATION_POLICY_VERSION}:continuity_ack`,
    });
    expect(policyContinuityConfirmation(reviewAutomationPolicy())).toBeNull();
    const noContinuity = AutomationPolicySchema.parse({
      mode: "auto",
      gates: { continuityAck: "manual" },
    });
    expect(policyContinuityConfirmation(noContinuity)).toBeNull();
  });

  it("isAutomationActor 只认固定的自动执行者身份", () => {
    expect(isAutomationActor(AUTOMATION_ACTOR_ID)).toBe(true);
    expect(isAutomationActor("usr_1")).toBe(false);
    expect(isAutomationActor(null)).toBe(false);
  });
});
