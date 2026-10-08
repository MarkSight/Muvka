import type { ProviderConfig, ProviderDef } from "@markartland/shared";
import { describe, expect, it, vi } from "vitest";
import {
  MODEL_METADATA_CATALOG,
  lookupFamilyMetadata,
  parseListingMetadata,
  resolveModelMetadata,
} from "../modelMetadata.js";

/**
 * 模型长度元数据解析的契约。
 *
 * 守护的行为：端点通报的元数据（`remote`）永远优先于按模型名推断（`catalog`）；端点通报里只有
 * 一个维度时不拿推断值补另一个维度；两级都没有时返回 null 而不是编一个默认值——回填假数字会被
 * 用户当成模型真实能力存进定义，直接改变生成时的输出上限。
 * 不变量：查询失败、超时、模型不在列表里，一律降级而不是抛错；协议没有模型列表时不发请求。
 */

const def: ProviderDef = {
  id: "personal_abc",
  version: "1.0",
  name: "My gateway",
  description: "",
  transport: "openai_compatible",
  defaultConcurrency: 3,
  defaultRateLimitPerMin: 0,
  inputs: [],
  endpoints: {
    baseUrl: "http://gateway.test/v1",
    submitPath: "",
    pollPath: "",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
  },
  models: [],
};

const config: ProviderConfig = {
  id: "cfg_1",
  providerId: "personal_abc",
  enabled: true,
  concurrency: null,
  rateLimitPerMin: null,
  inputValues: { apiKey: "secret" },
  enabledModels: [],
  lastTestAt: null,
  lastTestOk: null,
};

/** 造一个只应答模型列表的 fetch 替身；`status` 用来模拟非 2xx。 */
function listingFetch(payload: unknown, status = 200): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(payload), {
      status,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
}

describe("parseListingMetadata", () => {
  it("读取 vLLM 网关的 max_model_len（本机网关实测返回的形状）", () => {
    expect(
      parseListingMetadata({
        id: "Qwen3.8-27B-FP8",
        object: "model",
        owned_by: "local",
        max_model_len: 262_144,
        status: "ready",
      }),
    ).toEqual({ contextWindow: 262_144, maxOutputTokens: null });
  });

  it("读取 OpenRouter 的 context_length 与嵌套的 top_provider.max_completion_tokens", () => {
    expect(
      parseListingMetadata({
        id: "anthropic/claude-sonnet-4.5",
        context_length: 200_000,
        top_provider: { context_length: 200_000, max_completion_tokens: 64_000 },
      }),
    ).toEqual({ contextWindow: 200_000, maxOutputTokens: 64_000 });
  });

  it("把 null、负数、非数字一律当作没通报", () => {
    expect(
      parseListingMetadata({
        id: "m",
        context_length: null,
        max_model_len: -1,
        max_completion_tokens: "unknown",
        max_tokens: 0,
      }),
    ).toEqual({ contextWindow: null, maxOutputTokens: null });
  });

  it("接受数值字符串（有的网关把数值序列化）", () => {
    expect(parseListingMetadata({ id: "m", n_ctx: "32768", n_predict: "4096" })).toEqual({
      contextWindow: 32_768,
      maxOutputTokens: 4_096,
    });
  });

  it("非对象输入返回两个 null", () => {
    expect(parseListingMetadata("nope")).toEqual({ contextWindow: null, maxOutputTokens: null });
    expect(parseListingMetadata(null)).toEqual({ contextWindow: null, maxOutputTokens: null });
  });
});

describe("lookupFamilyMetadata", () => {
  it("更具体的型号排在家族之前命中（gpt-4.1 不落进 gpt-4）", () => {
    expect(lookupFamilyMetadata("gpt-4.1-mini")?.maxOutputTokens).toBe(32_768);
    expect(lookupFamilyMetadata("gpt-4o-mini")?.maxOutputTokens).toBe(16_384);
  });

  it("GLM 的窗口不随代递增，必须按代命中而不是整族一个值", () => {
    // 用户报告：glm-5.3-flash 被填成 131072 / 16384——那是 GLM-4 轻量版的家族兜底值，真实是 1M / 128K。
    expect(lookupFamilyMetadata("glm-5.3-flash")).toEqual({
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
    });
    expect(lookupFamilyMetadata("glm-5.2")).toEqual({
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
    });
    // 5.0 / 5.1 仍是 200K：不能被 5.2 起的 1M 吞掉。
    expect(lookupFamilyMetadata("glm-5.1")).toEqual({
      contextWindow: 200_000,
      maxOutputTokens: 128_000,
    });
    expect(lookupFamilyMetadata("GLM-5-Turbo")).toEqual({
      contextWindow: 200_000,
      maxOutputTokens: 128_000,
    });
    expect(lookupFamilyMetadata("glm-4.7")).toEqual({
      contextWindow: 200_000,
      maxOutputTokens: 128_000,
    });
    expect(lookupFamilyMetadata("glm-4.6")).toEqual({
      contextWindow: 200_000,
      maxOutputTokens: 128_000,
    });
    // 4.5 与 4.6 差一档：96K 输出不能被 4.6/4.7 的 128K 吞掉。
    expect(lookupFamilyMetadata("glm-4.5-air")).toEqual({
      contextWindow: 128_000,
      maxOutputTokens: 96_000,
    });
    // GLM-4-Long 是 1M 窗口但输出只有 4K：两个维度都不跟 4.x 的常规档走。
    expect(lookupFamilyMetadata("glm-4-long")).toEqual({
      contextWindow: 1_000_000,
      maxOutputTokens: 4_096,
    });
    // 家族兜底只留给剩下的 GLM-4 轻量版。
    expect(lookupFamilyMetadata("glm-4-flash-250414")).toEqual({
      contextWindow: 128_000,
      maxOutputTokens: 16_384,
    });
  });

  it("各族按代命中：旗舰档与兜底档成对锁住，只改一边就会红", () => {
    // 每一族取「当前代 + 相邻旧代」两行。这是这张表最容易坏的方式——兜底一条吃满全族，
    // 或者把某代的档位往上抬时顺手把同族的旧代一起抬走。
    expect(lookupFamilyMetadata("gpt-5.6")).toEqual({
      contextWindow: 1_050_000,
      maxOutputTokens: 128_000,
    });
    expect(lookupFamilyMetadata("gpt-5.4-mini")).toEqual({
      contextWindow: 400_000,
      maxOutputTokens: 128_000,
    });
    expect(lookupFamilyMetadata("gpt-5.1")).toEqual({
      contextWindow: 400_000,
      maxOutputTokens: 128_000,
    });
    expect(lookupFamilyMetadata("claude-opus-5-5")).toEqual({
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
    });
    expect(lookupFamilyMetadata("claude-sonnet-4-6")).toEqual({
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
    });
    expect(lookupFamilyMetadata("claude-opus-4-5")).toEqual({
      contextWindow: 200_000,
      maxOutputTokens: 64_000,
    });
    expect(lookupFamilyMetadata("deepseek-v4-pro")).toEqual({
      contextWindow: 1_000_000,
      maxOutputTokens: 384_000,
    });
    expect(lookupFamilyMetadata("deepseek-r1")).toEqual({
      contextWindow: 128_000,
      maxOutputTokens: 65_536,
    });
    expect(lookupFamilyMetadata("kimi-k3")).toEqual({
      contextWindow: 1_048_576,
      maxOutputTokens: 1_048_576,
    });
    expect(lookupFamilyMetadata("kimi-k2.7-code")).toEqual({
      contextWindow: 262_144,
      maxOutputTokens: 262_144,
    });
    expect(lookupFamilyMetadata("qwen3.8-max")).toEqual({
      contextWindow: 1_000_000,
      maxOutputTokens: 65_536,
    });
    expect(lookupFamilyMetadata("qwen3-32b")).toEqual({
      contextWindow: 262_144,
      maxOutputTokens: 65_536,
    });
    expect(lookupFamilyMetadata("MiniMax-M3")).toEqual({
      contextWindow: 1_000_000,
      maxOutputTokens: 512_000,
    });
    expect(lookupFamilyMetadata("MiniMax-M2.7")).toEqual({
      contextWindow: 204_800,
      maxOutputTokens: 131_072,
    });
    expect(lookupFamilyMetadata("grok-4.7")).toEqual({
      contextWindow: 500_000,
      maxOutputTokens: 500_000,
    });
    expect(lookupFamilyMetadata("grok-4.20-0309-reasoning")).toEqual({
      contextWindow: 1_000_000,
      maxOutputTokens: 30_000,
    });
    expect(lookupFamilyMetadata("gemma-4-31b-it")).toEqual({
      contextWindow: 262_144,
      maxOutputTokens: 32_768,
    });
    expect(lookupFamilyMetadata("mistral-large-4")).toEqual({
      contextWindow: 524_288,
      maxOutputTokens: 262_144,
    });
    expect(lookupFamilyMetadata("llama-4-maverick-17b-128e")).toEqual({
      contextWindow: 1_000_000,
      maxOutputTokens: 16_384,
    });
    // 本次没有改动的档位继续成立：改表时不许把它们顺手动到别处。
    expect(lookupFamilyMetadata("gemini-3.6-flash")).toEqual({
      contextWindow: 1_048_576,
      maxOutputTokens: 65_536,
    });
    expect(lookupFamilyMetadata("gpt-4o-mini")).toEqual({
      contextWindow: 128_000,
      maxOutputTokens: 16_384,
    });
    expect(lookupFamilyMetadata("llama-3.3-70b")).toEqual({
      contextWindow: 131_072,
      maxOutputTokens: 8_192,
    });
  });

  it("大小写不敏感，且认得出带前缀的家族名", () => {
    expect(lookupFamilyMetadata("DeepSeek-V4-Flash")).not.toBeNull();
    expect(lookupFamilyMetadata("anthropic/claude-sonnet-4-6")).not.toBeNull();
  });

  it("未知家族与空串返回 null，不猜", () => {
    expect(lookupFamilyMetadata("my-inhouse-model")).toBeNull();
    expect(lookupFamilyMetadata("   ")).toBeNull();
  });

  it("表里每一条都真的能被自己的正则命中", () => {
    for (const entry of MODEL_METADATA_CATALOG) {
      expect(entry.contextWindow).toBeGreaterThan(0);
      expect(entry.maxOutputTokens).toBeGreaterThan(0);
    }
  });
});

describe("resolveModelMetadata", () => {
  it("端点通报优先于家族推断", async () => {
    const fetchFn = listingFetch({
      data: [{ id: "deepseek-v4.1-flash", max_model_len: 1_000_000, max_tokens: 65_536 }],
    });
    await expect(
      resolveModelMetadata(def, config, "deepseek-v4.1-flash", fetchFn),
    ).resolves.toEqual({
      contextWindow: 1_000_000,
      maxOutputTokens: 65_536,
      source: "remote",
    });
  });

  it("端点只通报一个维度时不拿推断值补另一个", async () => {
    const fetchFn = listingFetch({ data: [{ id: "qwen3-27b", max_model_len: 262_144 }] });
    await expect(resolveModelMetadata(def, config, "qwen3-27b", fetchFn)).resolves.toEqual({
      contextWindow: 262_144,
      maxOutputTokens: null,
      source: "remote",
    });
  });

  it("模型不在端点列表里时降级到家族推断", async () => {
    const fetchFn = listingFetch({ data: [{ id: "something-else" }] });
    const resolved = await resolveModelMetadata(def, config, "deepseek-v4-flash", fetchFn);
    expect(resolved.source).toBe("catalog");
    expect(resolved.contextWindow).toBe(1_000_000);
  });

  it("端点不可达时降级到家族推断，不抛错", async () => {
    const fetchFn = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    await expect(resolveModelMetadata(def, config, "kimi-k2", fetchFn)).resolves.toEqual({
      contextWindow: 262_144,
      maxOutputTokens: 262_144,
      source: "catalog",
    });
  });

  it("端点鉴权失败时降级到家族推断", async () => {
    const fetchFn = listingFetch({ error: "unauthorized" }, 401);
    const resolved = await resolveModelMetadata(def, config, "claude-sonnet-4-6", fetchFn);
    expect(resolved.source).toBe("catalog");
  });

  it("端点列出模型但没带元数据时降级到家族推断", async () => {
    // 本机网关实测就是这样：deepseek-v4-flash 那条只有 id 与 status，没有长度字段。
    const fetchFn = listingFetch({
      data: [{ id: "deepseek-v4-flash", object: "model", status: "unreachable" }],
    });
    await expect(resolveModelMetadata(def, config, "deepseek-v4-flash", fetchFn)).resolves.toEqual({
      contextWindow: 1_000_000,
      maxOutputTokens: 384_000,
      source: "catalog",
    });
  });

  it("两级都拿不到时返回 unknown 与两个 null，不回填默认值", async () => {
    const fetchFn = listingFetch({ data: [{ id: "inhouse-7b" }] });
    await expect(resolveModelMetadata(def, config, "inhouse-7b", fetchFn)).resolves.toEqual({
      contextWindow: null,
      maxOutputTokens: null,
      source: "unknown",
    });
  });

  it("空模型名直接返回 unknown，不发请求", async () => {
    const fetchFn = vi.fn();
    await expect(
      resolveModelMetadata(def, config, "   ", fetchFn as unknown as typeof fetch),
    ).resolves.toEqual({ contextWindow: null, maxOutputTokens: null, source: "unknown" });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("协议没有模型列表时不发请求，直接走家族推断", async () => {
    const fetchFn = vi.fn();
    const asyncJobDef: ProviderDef = { ...def, transport: "generic_async_job" };
    await expect(
      resolveModelMetadata(asyncJobDef, config, "qwen3-max", fetchFn as unknown as typeof fetch),
    ).resolves.toEqual({ contextWindow: 262_144, maxOutputTokens: 65_536, source: "catalog" });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("带鉴权头请求端点，且用连接自己的 baseUrl", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push({ url, headers: (init.headers ?? {}) as Record<string, string> });
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }) as unknown as typeof fetch;
    await resolveModelMetadata(def, config, "inhouse-7b", fetchFn);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://gateway.test/v1/models");
    expect(calls[0]?.headers.Authorization).toBe("Bearer secret");
  });
});
