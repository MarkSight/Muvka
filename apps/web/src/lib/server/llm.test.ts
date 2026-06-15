import type { ProviderConfig, ProviderDef } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { encodeModelRef, resolveTextModelCandidate } from "./llm";

const defs: ProviderDef[] = [
  {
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
  },
  {
    id: "lmstudio",
    version: "1.0",
    name: "LM Studio",
    description: "",
    transport: "openai_compatible",
    defaultConcurrency: 4,
    defaultRateLimitPerMin: 0,
    inputs: [],
    endpoints: {
      baseUrl: "http://127.0.0.1:1234/v1",
      submitPath: "",
      pollPath: "",
      authHeader: "Authorization",
      authPrefix: "Bearer ",
    },
    models: [
      {
        kind: "text",
        name: "Loaded local model",
        modelName: "local-model",
        supportsThinking: false,
        contextWindow: 32768,
        maxOutputTokens: 8192,
        supportsPromptCache: false,
      },
    ],
  },
];

const configs: ProviderConfig[] = defs.map((def) => ({
  id: `cfg_${def.id}`,
  providerId: def.id,
  enabled: true,
  concurrency: null,
  rateLimitPerMin: null,
  inputValues: {},
  enabledModels: [],
  lastTestAt: null,
  lastTestOk: null,
}));

describe("resolveTextModelCandidate", () => {
  it("honors encoded provider references for dynamic model names", () => {
    const resolved = resolveTextModelCandidate(
      [configs[0]!, configs[1]!],
      defs,
      encodeModelRef("lmstudio", "qwen3-local"),
    );

    expect(resolved).toMatchObject({ providerId: "lmstudio", modelName: "qwen3-local" });
  });

  it("uses a dynamic model name when a single enabled text provider is available", () => {
    const resolved = resolveTextModelCandidate([configs[1]!], defs, "qwen3-local");

    expect(resolved).toMatchObject({ providerId: "lmstudio", modelName: "qwen3-local" });
  });

  it("does not guess a provider for an unknown dynamic model with multiple enabled providers", () => {
    expect(resolveTextModelCandidate(configs, defs, "qwen3-local")).toBeNull();
  });
});
