import { describe, expect, it, vi } from "vitest";
import { runAssetCardProcessing } from "./assetCardProcessingAction";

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
