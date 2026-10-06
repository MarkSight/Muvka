import { describe, expect, it, vi } from "vitest";
import { assetFailureView, runAssetCardProcessing } from "./assetCardProcessingAction";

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

describe("资产卡失败块（D-045）", () => {
  it("失败且没有任务在跑时给出原因与重试入口", () => {
    expect(
      assetFailureView(
        { generationState: "failed", errorReason: "prompt_invalid_asset_aspect" },
        false,
      ),
    ).toEqual({ reason: "prompt_invalid_asset_aspect" });
  });

  it("失败但原因为空时仍给重试入口，原因为 null", () => {
    expect(assetFailureView({ generationState: "failed", errorReason: "  " }, false)).toEqual({
      reason: null,
    });
  });

  it("任务在跑或没有失败时不显示失败块", () => {
    expect(assetFailureView({ generationState: "failed", errorReason: "x" }, true)).toBeNull();
    expect(assetFailureView({ generationState: "succeeded", errorReason: null }, false)).toBeNull();
  });
});
