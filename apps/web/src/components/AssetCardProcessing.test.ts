import { describe, expect, it, vi } from "vitest";
import {
  assetFailureSuppressedByAdoptedResult,
  runAssetCardProcessing,
} from "./assetCardProcessingAction";

describe("资产卡片统一处理入口", () => {
  it("手动编辑保存：PATCH 用户原文，dispatch 不重新授权（promptMode: reuse）", async () => {
    const request = vi.fn().mockResolvedValue({});

    await runAssetCardProcessing(request, "project-1", "asset-1", {
      prompt: "更新后的提示词",
      promptMode: "reuse",
    });

    expect(request).toHaveBeenNthCalledWith(1, "/api/projects/project-1/assets/asset-1", {
      method: "PATCH",
      json: { prompt: "更新后的提示词" },
    });
    expect(request).toHaveBeenNthCalledWith(2, "/api/projects/project-1/assets/generate", {
      method: "POST",
      json: { assetIds: ["asset-1"], promptMode: "reuse" },
    });
  });

  it("首次生成图片：不 PATCH，直接以 promptMode: reuse 派发（信任现有草稿）", async () => {
    const request = vi.fn().mockResolvedValue({});

    await runAssetCardProcessing(request, "project-1", "asset-1", { promptMode: "reuse" });

    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("/api/projects/project-1/assets/generate", {
      method: "POST",
      json: { assetIds: ["asset-1"], promptMode: "reuse" },
    });
  });

  it("regression: 重新生成按钮不再回填旧提示词，而是以 promptMode: regenerate 派发（2026-09-05）", async () => {
    const request = vi.fn().mockResolvedValue({});

    await runAssetCardProcessing(request, "project-1", "asset-1", { promptMode: "regenerate" });

    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("/api/projects/project-1/assets/generate", {
      method: "POST",
      json: { assetIds: ["asset-1"], promptMode: "regenerate" },
    });
  });

  it("面板选中图像模型时，派发 body 带显式 model ref（2026-10-09 资产清单图片模型选择 D-003）", async () => {
    const request = vi.fn().mockResolvedValue({});

    await runAssetCardProcessing(request, "project-1", "asset-1", { promptMode: "reuse" }, "a::m1");

    expect(request).toHaveBeenCalledWith("/api/projects/project-1/assets/generate", {
      method: "POST",
      json: { assetIds: ["asset-1"], promptMode: "reuse", model: "a::m1" },
    });
  });

  it("model 为 null / 缺省时派发 body 不带 model 字段，老调用方请求形态不变", async () => {
    const request = vi.fn().mockResolvedValue({});

    // 深比较是精确匹配：实际 body 多一个 model 键就会让上面的断言失败。
    await runAssetCardProcessing(request, "project-1", "asset-1", { promptMode: "reuse" }, null);

    expect(request).toHaveBeenCalledWith("/api/projects/project-1/assets/generate", {
      method: "POST",
      json: { assetIds: ["asset-1"], promptMode: "reuse" },
    });
  });

  it("提示词保存失败时不提交图片任务", async () => {
    const request = vi.fn().mockRejectedValueOnce(new Error("save failed"));

    await expect(
      runAssetCardProcessing(request, "project-1", "asset-1", {
        prompt: "更新后的提示词",
        promptMode: "reuse",
      }),
    ).rejects.toThrow("save failed");
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe("失败但有采纳结果时的卡片展示裁决（2026-10-09 生成失败详情收敛到任务中心 D-003）", () => {
  it("failed 且已有采纳结果：卡片按成功呈现，失败详情只在任务中心", () => {
    expect(
      assetFailureSuppressedByAdoptedResult({
        generationState: "failed",
        generatedImagePath: "images/a.png",
      }),
    ).toBe(true);
    expect(
      assetFailureSuppressedByAdoptedResult({
        generationState: "failed",
        filePath: "videos/a.mp4",
      }),
    ).toBe(true);
  });

  it("failed 但没有任何采纳结果：不折叠，卡片照常标失败", () => {
    expect(assetFailureSuppressedByAdoptedResult({ generationState: "failed" })).toBe(false);
  });

  it("非 failed 状态即使有采纳结果也不折叠（正常成功呈现不受影响）", () => {
    expect(
      assetFailureSuppressedByAdoptedResult({
        generationState: "succeeded",
        generatedImagePath: "images/a.png",
      }),
    ).toBe(false);
  });
});
