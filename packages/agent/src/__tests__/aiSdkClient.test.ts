import { describe, expect, it } from "vitest";
import { extractCacheUsageFromMetadata } from "../aiSdkClient.js";

describe("extractCacheUsageFromMetadata", () => {
  it("reads Anthropic camelCase cache token metadata", () => {
    expect(
      extractCacheUsageFromMetadata({
        anthropic: {
          cacheReadInputTokens: 120,
          cacheCreationInputTokens: 40,
        },
      }),
    ).toEqual({ cacheReadTokens: 120, cacheWriteTokens: 40 });
  });

  it("reads snake_case cache token metadata from compatible providers", () => {
    expect(
      extractCacheUsageFromMetadata({
        deepseek: {
          prompt_cache_hit_tokens: 300,
          prompt_cache_miss_tokens: 90,
        },
      }),
    ).toEqual({ cacheReadTokens: 300, cacheWriteTokens: undefined });
  });

  it("reads AI SDK OpenAI-compatible cachedPromptTokens metadata", () => {
    expect(
      extractCacheUsageFromMetadata({
        deepseek: {
          cachedPromptTokens: 512,
        },
      }),
    ).toEqual({ cacheReadTokens: 512, cacheWriteTokens: undefined });
  });
});
