import type { ProviderConfig, ProviderDef } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { BUILTIN_PROVIDERS } from "../builtin.js";
import { discoverProviderModels } from "../modelDiscovery.js";

const openaiCompatibleDef: ProviderDef = {
  id: "deepseek",
  version: "1.0",
  name: "DeepSeek",
  description: "",
  transport: "openai_compatible",
  defaultConcurrency: 4,
  defaultRateLimitPerMin: 0,
  inputs: [],
  endpoints: {
    baseUrl: "https://api.deepseek.com/v1",
    submitPath: "",
    pollPath: "",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
  },
  models: [
    {
      kind: "text",
      name: "DeepSeek V4 Flash",
      modelName: "deepseek-v4-flash",
      supportsThinking: false,
      contextWindow: 128000,
      maxOutputTokens: 8192,
      supportsPromptCache: true,
    },
  ],
};

const config: ProviderConfig = {
  id: "cfg_1",
  providerId: "deepseek",
  enabled: true,
  concurrency: null,
  rateLimitPerMin: null,
  inputValues: { apiKey: "secret" },
  enabledModels: [],
  lastTestAt: null,
  lastTestOk: null,
};

describe("discoverProviderModels", () => {
  it("keeps the local-model capability within the local server limit and adds a vision model", () => {
    const lmstudio = BUILTIN_PROVIDERS.find((provider) => provider.id === "lmstudio");
    const local = lmstudio?.models.find((model) => model.modelName === "local-model");
    expect(JSON.stringify(local)).toBe(
      JSON.stringify({
        kind: "text",
        name: "Loaded local model",
        modelName: "local-model",
        supportsThinking: false,
        contextWindow: 128 * 1024,
        maxOutputTokens: 128 * 1024,
        supportsPromptCache: false,
      }),
    );
    expect(lmstudio?.models).toContainEqual(
      expect.objectContaining({
        kind: "text",
        name: "Qwen3.6 27B (vision)",
        modelName: "qwen3.6-27b",
        supportsVision: true,
        contextWindow: 128 * 1024,
        supportsPromptCache: false,
      }),
    );
  });

  it("keeps each built-in text model within its declared generation capability", () => {
    const textModels = BUILTIN_PROVIDERS.flatMap((provider) =>
      provider.models
        .filter((model) => model.kind === "text")
        .map((model) => ({ providerId: provider.id, model })),
    );

    expect(textModels.length).toBeGreaterThan(0);
    for (const { providerId, model } of textModels) {
      const expected = providerId === "lmstudio" ? 128 * 1024 : 256 * 1024;
      expect(model.contextWindow).toBe(expected);
      expect(model.maxOutputTokens).toBe(expected);
    }
  });

  it("lists OpenAI-compatible model ids from /models", async () => {
    const calls: { url: string; headers: unknown }[] = [];
    const fetchFn: typeof fetch = async (url, init) => {
      calls.push({ url: String(url), headers: init?.headers });
      return new Response(
        JSON.stringify({
          data: [{ id: "deepseek-v4-pro" }, { id: "deepseek-v4-flash" }],
        }),
        { status: 200 },
      );
    };

    const models = await discoverProviderModels(openaiCompatibleDef, config, "text", fetchFn);

    expect(calls[0]?.url).toBe("https://api.deepseek.com/v1/models");
    expect(calls[0]?.headers).toMatchObject({ Authorization: "Bearer secret" });
    expect(models.map((model) => model.modelName)).toEqual([
      "deepseek-v4-pro",
      "deepseek-v4-flash",
    ]);
    expect(models[0]).toMatchObject({
      kind: "text",
      name: "deepseek-v4-pro",
      modelName: "deepseek-v4-pro",
      source: "remote",
    });
  });

  it("uses a configured baseUrl and falls back to static models when discovery fails", async () => {
    const fetchFn: typeof fetch = async () => new Response("nope", { status: 500 });

    const models = await discoverProviderModels(
      openaiCompatibleDef,
      {
        ...config,
        inputValues: { baseUrl: "http://127.0.0.1:1234/v1" },
      },
      "text",
      fetchFn,
    );

    expect(models).toEqual([
      {
        kind: "text",
        name: "DeepSeek V4 Flash",
        modelName: "deepseek-v4-flash",
        source: "static",
      },
    ]);
  });

  it("normalizes local OpenAI-compatible roots to the versioned API path", async () => {
    const calls: string[] = [];
    const fetchFn: typeof fetch = async (url) => {
      calls.push(String(url));
      return new Response(JSON.stringify({ data: [{ id: "local-model" }] }), { status: 200 });
    };

    await discoverProviderModels(
      {
        ...openaiCompatibleDef,
        id: "lmstudio",
        endpoints: { ...openaiCompatibleDef.endpoints, baseUrl: "http://127.0.0.1:1234/v1" },
      },
      {
        ...config,
        providerId: "lmstudio",
        inputValues: { baseUrl: "http://127.0.0.1:1234" },
      },
      "text",
      fetchFn,
    );

    expect(calls).toEqual(["http://127.0.0.1:1234/v1/models"]);
  });
});
