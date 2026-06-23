import { describe, expect, it, vi } from "vitest";
import { runAssetCardProcessing } from "./assetCardProcessingAction";

describe("资产卡片统一处理入口", () => {
  it("regression: 制作页重新生成不再绕到提示词生成入口（2026-06-23）", async () => {
    const request = vi.fn().mockResolvedValue({});

    await runAssetCardProcessing(request, "project-1", "asset-1", "更新后的提示词");

    expect(request).toHaveBeenNthCalledWith(1, "/api/projects/project-1/assets/asset-1", {
      method: "PATCH",
      json: { prompt: "更新后的提示词" },
    });
    expect(request).toHaveBeenNthCalledWith(2, "/api/projects/project-1/assets/generate", {
      method: "POST",
      json: { assetIds: ["asset-1"] },
    });
  });

  it("直接生成只提交图片任务", async () => {
    const request = vi.fn().mockResolvedValue({});

    await runAssetCardProcessing(request, "project-1", "asset-1");

    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("/api/projects/project-1/assets/generate", {
      method: "POST",
      json: { assetIds: ["asset-1"] },
    });
  });

  it("提示词保存失败时不提交图片任务", async () => {
    const request = vi.fn().mockRejectedValueOnce(new Error("save failed"));

    await expect(
      runAssetCardProcessing(request, "project-1", "asset-1", "更新后的提示词"),
    ).rejects.toThrow("save failed");
    expect(request).toHaveBeenCalledTimes(1);
  });
});
