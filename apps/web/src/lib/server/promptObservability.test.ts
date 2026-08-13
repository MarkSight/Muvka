import { describe, expect, it } from "vitest";
import { summarizeVideoGenerationInput } from "./promptObservability";

describe("视频生成输入摘要（D-022）", () => {
  it("只保留结构化事实，不复制原提示词或本地路径", () => {
    const identityStyle = "silver scar identity lock, indigo cloak";
    const localPath = "C:\\private\\project\\hero-reference.png";
    const prompt = [
      "IDENTITY AND STYLE",
      identityStyle,
      "",
      "SCENE AND SUBJECT",
      `A portal hall uses ${localPath}`,
      '角色身份描述锁：silver scar；降级标记 source:"text_fallback" confidence:"low"',
      "prompt_budget_trimmed:true",
    ].join("\n");

    const summary = summarizeVideoGenerationInput({
      prompt,
      referenceRoles: ["first_frame", "identity_ref"],
      workflowCapacity: 2,
    });

    expect(summary).toEqual({
      styleFragmentPresent: true,
      styleFragmentLength: identityStyle.length,
      identityLockPresent: true,
      referenceCount: 2,
      referenceRoles: ["first_frame", "identity_ref"],
      workflowCapacity: 2,
      singleImageFallback: false,
      budgetTrimmed: true,
      degradedFeatureCard: true,
    });
    expect(JSON.stringify(summary)).not.toContain(prompt);
    expect(JSON.stringify(summary)).not.toContain(localPath);
  });

  it("容量为一但收到多张参考图时产生单图降级标记", () => {
    const summary = summarizeVideoGenerationInput({
      prompt: "SCENE AND SUBJECT\nA lone scout enters the gate.",
      referenceRoles: ["first_frame", "identity_ref"],
      workflowCapacity: 1,
    });

    expect(summary.singleImageFallback).toBe(true);
    expect(summary.referenceCount).toBe(2);
    expect(summary.referenceRoles).toEqual(["first_frame", "identity_ref"]);
    expect(summary.styleFragmentPresent).toBe(false);
    expect(summary.styleFragmentLength).toBe(0);
  });

  it("仅有样式标题不等于身份锁存在", () => {
    const summary = summarizeVideoGenerationInput({
      prompt: "IDENTITY AND STYLE\ncinematic lighting and cel animation",
      referenceRoles: ["first_frame"],
      workflowCapacity: 1,
    });

    expect(summary.styleFragmentPresent).toBe(true);
    expect(summary.identityLockPresent).toBe(false);
    expect(summary.singleImageFallback).toBe(false);
  });

  it("非高置信视觉卡的稳定标记也会进入降级摘要", () => {
    const summary = summarizeVideoGenerationInput({
      prompt: '降级标记 source:"vision" confidence:"medium" feature_card_degraded:true',
      referenceRoles: ["first_frame"],
      workflowCapacity: 1,
    });

    expect(summary.degradedFeatureCard).toBe(true);
  });
});
