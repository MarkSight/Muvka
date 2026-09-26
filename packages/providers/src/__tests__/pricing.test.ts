/**
 * 费用估算的价格与计费口径守护（`estimateTextCost` / `estimateUnitCost`）。
 *
 * 守护的契约：`promptTokens` 已含 cache-read，套输入价之前要先减掉；价目表里没有的
 * 模型返回 `costUsd: null`（不是 0），本地模型才是 0；视频按秒计价，ComfyUI 本地为 0。
 * 期望值按 `packages/providers/src/pricing.ts` 的单价手算（DeepSeek V3.2：输入 0.28、
 * 输出 0.42、缓存读 0.028，单位 USD / 百万 token），不是线上账单采样。
 */
import { describe, expect, it } from "vitest";
import { estimateTextCost, estimateUnitCost } from "../pricing.js";

describe("estimateTextCost", () => {
  it("prices DeepSeek with cache-read discount", () => {
    const { costUsd, costSource } = estimateTextCost("deepseek-chat", {
      promptTokens: 1_000_000, // 其中 40 万 token 走缓存读
      completionTokens: 100_000,
      cacheReadTokens: 400_000,
    });
    expect(costSource).toBe("price");
    // 常规输入 60 万 token @ $0.28 + 输出 10 万 @ $0.42 + 缓存读 40 万 @ $0.028（每百万）
    expect(costUsd).toBeCloseTo(0.6 * 0.28 + 0.1 * 0.42 + 0.4 * 0.028, 10);
  });

  it("tolerates version suffixes", () => {
    const versioned = estimateTextCost("deepseek-chat-v3.2", {
      promptTokens: 1000,
      completionTokens: 0,
    });
    expect(versioned.costSource).toBe("price");
  });

  it("returns unknown for unknown or empty models — never guesses", () => {
    expect(estimateTextCost("custom", { promptTokens: 100, completionTokens: 10 }).costUsd).toBe(
      null,
    );
    expect(estimateTextCost("", { promptTokens: 100, completionTokens: 10 }).costUsd).toBe(null);
    expect(estimateTextCost("c", { promptTokens: 100, completionTokens: 10 }).costUsd).toBe(null);
  });

  it("prices local models at zero", () => {
    expect(
      estimateTextCost("local-model", { promptTokens: 1000, completionTokens: 1000 }).costUsd,
    ).toBe(0);
  });
});

describe("estimateUnitCost", () => {
  it("prices video by the second and local ComfyUI at zero", () => {
    expect(estimateUnitCost("video", "seedance-2-0", 10).costUsd).toBeCloseTo(1.2, 10);
    expect(estimateUnitCost("image", "comfyui-image", 4).costUsd).toBe(0);
  });
});
