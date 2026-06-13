import { describe, expect, it } from "vitest";
import { estimateTextCost, estimateUnitCost } from "../pricing.js";

describe("estimateTextCost", () => {
  it("prices DeepSeek with cache-read discount", () => {
    const { costUsd, costSource } = estimateTextCost("deepseek-chat", {
      promptTokens: 1_000_000, // includes 400K cache reads
      completionTokens: 100_000,
      cacheReadTokens: 400_000,
    });
    expect(costSource).toBe("price");
    // 600K regular input @ $0.28 + 100K output @ $0.42 + 400K cache read @ $0.028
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
