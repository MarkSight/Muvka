import type { ProviderConfig, ProviderDef } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { providerForModelRef } from "./connectionStatus";

const defs: ProviderDef[] = [
  provider("remote", "Remote", "remote-model"),
  provider("local", "Local", "local-model"),
];

const configs: ProviderConfig[] = [config("remote", true), config("local", true, ["custom-local"])];

describe("providerForModelRef", () => {
  it("uses the provider encoded in the project model reference", () => {
    expect(providerForModelRef("text", "local::custom-local", configs, defs)?.def.id).toBe("local");
  });

  it("falls back to matching enabled model names before the first provider", () => {
    expect(providerForModelRef("text", "custom-local", configs, defs)?.def.id).toBe("local");
  });
});

function provider(id: string, name: string, modelName: string): ProviderDef {
  return {
    id,
    version: "1",
    name,
    description: "",
    transport: "openai_compatible",
    defaultConcurrency: 1,
    defaultRateLimitPerMin: 0,
    inputs: [],
    endpoints: {
      baseUrl: "http://example.test/v1",
      submitPath: "",
      pollPath: "",
      authHeader: "Authorization",
      authPrefix: "Bearer ",
    },
    models: [
      {
        kind: "text",
        name: modelName,
        modelName,
        supportsThinking: false,
        contextWindow: 1000,
        maxOutputTokens: 1000,
        supportsPromptCache: false,
      },
    ],
  };
}

function config(
  providerId: string,
  enabled: boolean,
  enabledModels: string[] = [],
): ProviderConfig {
  return {
    id: `cfg_${providerId}`,
    providerId,
    enabled,
    concurrency: null,
    rateLimitPerMin: null,
    inputValues: {},
    enabledModels,
    lastTestAt: null,
    lastTestOk: null,
  };
}
