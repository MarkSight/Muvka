import { describe, expect, it } from "vitest";
import { extractCacheUsageFromMetadata, toCoreMessages } from "../aiSdkClient.js";
import { applyCacheMarkers } from "../cacheMarkers.js";
import type { AgentMessage } from "../types.js";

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

  it("reads nested OpenAI cached token details from provider metadata", () => {
    expect(
      extractCacheUsageFromMetadata({
        openai: {
          usage: {
            prompt_tokens_details: {
              cached_tokens: 2048,
              cache_write_tokens: 128,
            },
          },
        },
      }),
    ).toEqual({ cacheReadTokens: 2048, cacheWriteTokens: 128 });
  });
});

describe("toCoreMessages", () => {
  it("emits Anthropic cache-control provider options on the two durable breakpoints", () => {
    const messages: AgentMessage[] = [
      { role: "user", content: "dynamic project context", systemInjected: true },
      { role: "user", content: "write episode one" },
      { role: "assistant", content: "episode one draft" },
      { role: "user", content: "compression instruction", systemInjected: true },
    ];

    const core = toCoreMessages(applyCacheMarkers(messages));

    expect(core.map((message) => "providerOptions" in message)).toEqual([
      false,
      true,
      true,
      false,
    ]);
    expect((core[1] as any).providerOptions).toEqual({
      anthropic: { cacheControl: { type: "ephemeral" } },
    });
    expect((core[2] as any).providerOptions).toEqual({
      anthropic: { cacheControl: { type: "ephemeral" } },
    });
  });
});
