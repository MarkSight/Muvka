import type { ProviderConfig, ProviderDef } from "@muvka/shared";
import { describe, expect, it } from "vitest";
import { BUILTIN_PROVIDERS } from "../builtin.js";
import {
  MAX_DISCOVERED_MODELS,
  MAX_DISCOVERED_MODEL_ID_LENGTH,
  ModelDiscoveryError,
  discoverProviderModels,
} from "../modelDiscovery.js";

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

  it("uses the official MiniMax static model declaration without probing /models", async () => {
    const minimax = BUILTIN_PROVIDERS.find((provider) => provider.id === "minimax");
    if (!minimax) throw new Error("missing minimax provider");
    let called = false;
    const models = await discoverProviderModels(
      minimax,
      {
        ...config,
        providerId: minimax.id,
      },
      "text",
      (async () => {
        called = true;
        throw new Error("MiniMax discovery is static");
      }) as typeof fetch,
    );
    expect(called).toBe(false);
    expect(models).toEqual([
      {
        kind: "text",
        name: "MiniMax M3",
        modelName: "minimax-m3",
        source: "static",
      },
    ]);
  });

  it("keeps each built-in text model within its declared generation capability", () => {
    const textModels = BUILTIN_PROVIDERS.flatMap((provider) =>
      provider.models
        .filter((model) => model.kind === "text")
        .map((model) => ({ providerId: provider.id, model })),
    );

    expect(textModels.length).toBeGreaterThan(0);
    for (const { providerId, model } of textModels) {
      const localBudgets: Record<string, number> = { lmstudio: 128 * 1024, "qwen-studio": 32768 };
      const expected = localBudgets[providerId] ?? 256 * 1024;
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

  it("透传网关返回的 status（如 unreachable），缺省或非字符串不带该字段（F-006）", async () => {
    const fetchFn: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: "m-ok", status: "ready" },
            { id: "m-down", status: "unreachable" },
            { id: "m-none" },
            { id: "m-bad", status: 42 },
            { id: "m-blank", status: "  " },
          ],
        }),
        { status: 200 },
      );
    const models = await discoverProviderModels(openaiCompatibleDef, config, "text", fetchFn);
    const byId = Object.fromEntries(models.map((model) => [model.modelName, model]));
    expect(byId["m-ok"]?.status).toBe("ready");
    expect(byId["m-down"]?.status).toBe("unreachable");
    expect("status" in byId["m-none"]!).toBe(false);
    expect("status" in byId["m-bad"]!).toBe(false);
    expect("status" in byId["m-blank"]!).toBe(false);
  });

  it("static fallback entries never carry a status (F-006)", async () => {
    const fetchFn: typeof fetch = async () => new Response("{}", { status: 404 });
    const models = await discoverProviderModels(openaiCompatibleDef, config, "text", fetchFn);
    expect(models.every((model) => !("status" in model))).toBe(true);
  });

  it("uses a configured baseUrl and reports explicit failure on server errors (D-004)", async () => {
    const fetchFn: typeof fetch = async () => new Response("nope", { status: 500 });

    await expect(
      discoverProviderModels(
        openaiCompatibleDef,
        {
          ...config,
          inputValues: { baseUrl: "http://127.0.0.1:1234/v1" },
        },
        "text",
        fetchFn,
      ),
    ).rejects.toMatchObject({ code: "discovery_unreachable" });
  });

  it("never masks auth failures as a static listing (D-004)", async () => {
    for (const status of [401, 403]) {
      const fetchFn: typeof fetch = async () =>
        new Response(JSON.stringify({ error: "nope" }), { status });
      await expect(
        discoverProviderModels(openaiCompatibleDef, config, "text", fetchFn),
      ).rejects.toMatchObject({ code: "discovery_auth_failed" });
    }
  });

  it("falls back to static models only when discovery is unsupported (404/405)", async () => {
    for (const status of [404, 405]) {
      const fetchFn: typeof fetch = async () => new Response("nope", { status });
      const models = await discoverProviderModels(openaiCompatibleDef, config, "text", fetchFn);
      expect(models).toEqual([
        {
          kind: "text",
          name: "DeepSeek V4 Flash",
          modelName: "deepseek-v4-flash",
          source: "static",
        },
      ]);
    }
  });

  it("reports failure on timeout, malformed JSON and missing data arrays (D-004)", async () => {
    const timeout: typeof fetch = async () => {
      throw new Error("The operation was aborted due to timeout");
    };
    await expect(
      discoverProviderModels(openaiCompatibleDef, config, "text", timeout),
    ).rejects.toMatchObject({ code: "discovery_unreachable" });

    const malformed: typeof fetch = async () =>
      new Response("<html>not json</html>", { status: 200 });
    await expect(
      discoverProviderModels(openaiCompatibleDef, config, "text", malformed),
    ).rejects.toMatchObject({ code: "discovery_malformed_response" });

    const wrongShape: typeof fetch = async () =>
      new Response(JSON.stringify({ models: ["x"] }), { status: 200 });
    await expect(
      discoverProviderModels(openaiCompatibleDef, config, "text", wrongShape),
    ).rejects.toMatchObject({ code: "discovery_malformed_response" });

    const empty: typeof fetch = async () =>
      new Response(JSON.stringify({ data: [] }), { status: 200 });
    await expect(
      discoverProviderModels(openaiCompatibleDef, config, "text", empty),
    ).rejects.toMatchObject({ code: "discovery_empty_response" });
  });

  it("dedupes ids, drops oversized ids and caps the listing at 2000 (D-004)", async () => {
    const data: { id: string }[] = [];
    for (let index = 0; index < MAX_DISCOVERED_MODELS + 50; index++) {
      data.push({ id: `model-${index}` });
    }
    data.push(
      { id: "model-0" },
      { id: "  model-1  " },
      { id: "x".repeat(MAX_DISCOVERED_MODEL_ID_LENGTH + 1) },
    );
    const fetchFn: typeof fetch = async () =>
      new Response(JSON.stringify({ data }), { status: 200 });

    const models = await discoverProviderModels(openaiCompatibleDef, config, "text", fetchFn);
    expect(models).toHaveLength(MAX_DISCOVERED_MODELS);
    expect(new Set(models.map((model) => model.modelName)).size).toBe(MAX_DISCOVERED_MODELS);
    expect(models.some((model) => model.modelName.length > MAX_DISCOVERED_MODEL_ID_LENGTH)).toBe(
      false,
    );
  });

  it("keeps known cross-modal models out of a text listing (D-004)", async () => {
    const def: ProviderDef = {
      ...openaiCompatibleDef,
      models: [
        ...openaiCompatibleDef.models,
        {
          kind: "image",
          name: "Image maker",
          modelName: "deepseek-v4-flash-image",
          modes: ["text"],
          aspectRatios: ["1:1"],
          supportsNegativePrompt: false,
          promptLanguage: "auto",
          referenceStrengthSupported: false,
        },
      ],
    };
    const fetchFn: typeof fetch = async () =>
      new Response(
        JSON.stringify({ data: [{ id: "deepseek-v4-flash-image" }, { id: "text-model" }] }),
        { status: 200 },
      );

    const models = await discoverProviderModels(def, config, "text", fetchFn);
    expect(models.map((model) => model.modelName)).toEqual(["text-model"]);
  });

  it("retains multi-modal models that are declared in the queried kind as well as others", async () => {
    const def: ProviderDef = {
      ...openaiCompatibleDef,
      models: [
        ...openaiCompatibleDef.models,
        {
          kind: "text",
          name: "Omni text",
          modelName: "omni-model",
          modes: ["chat"],
          contextWindow: 128000,
          maxOutputTokens: 4096,
          supportsVision: true,
          supportsAudioInput: false,
          supportsTools: true,
          supportsThinking: false,
          supportsStreaming: true,
          supportsSystemPrompt: true,
          pricing: { promptTokens: 0, completionTokens: 0 },
        },
        {
          kind: "image",
          name: "Omni image",
          modelName: "omni-model",
          modes: ["text"],
          aspectRatios: ["1:1"],
          supportsNegativePrompt: false,
          promptLanguage: "auto",
          referenceStrengthSupported: false,
        },
      ],
    };
    const fetchFn: typeof fetch = async () =>
      new Response(JSON.stringify({ data: [{ id: "omni-model" }, { id: "text-model" }] }), {
        status: 200,
      });

    const models = await discoverProviderModels(def, config, "text", fetchFn);
    expect(models.map((model) => model.modelName)).toEqual(["omni-model", "text-model"]);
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

// 端点路径重复自愈（2026-10-08）：Base URL 粘成 /models 结尾时列表请求不得拼成 /models/models。
describe("discoverProviderModels baseUrl self-heal", () => {
  it("requests /models once when the saved baseUrl already ends with /models", async () => {
    const seen: string[] = [];
    const fetchFn = (async (url: string | URL | Request) => {
      seen.push(String(url));
      return Response.json({ data: [{ id: "deepseek-v4-flash" }] });
    }) as typeof fetch;

    const models = await discoverProviderModels(
      openaiCompatibleDef,
      {
        ...config,
        inputValues: { apiKey: "secret", baseUrl: "https://api.deepseek.com/v1/models" },
      },
      "text",
      fetchFn,
    );

    expect(seen).toEqual(["https://api.deepseek.com/v1/models"]);
    expect(models.map((model) => model.modelName)).toContain("deepseek-v4-flash");
  });
});
