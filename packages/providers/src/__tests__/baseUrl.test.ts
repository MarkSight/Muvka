import type { ProviderConfig, ProviderDef } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { providerBaseUrl } from "../baseUrl.js";
import { BUILTIN_PROVIDERS } from "../builtin.js";
import { specializeDefForModel } from "../specialize.js";

function config(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: "cfg_1",
    providerId: "comfyui",
    enabled: true,
    concurrency: null,
    rateLimitPerMin: null,
    inputValues: {},
    enabledModels: [],
    lastTestAt: null,
    lastTestOk: null,
    ...overrides,
  };
}

describe("providerBaseUrl", () => {
  const comfyDef = BUILTIN_PROVIDERS.find((p) => p.id === "comfyui") as ProviderDef;

  it("uses the connection's configured baseUrl for models without their own endpoint override", () => {
    const def = specializeDefForModel(comfyDef, "comfyui-video");
    const cfg = config({ inputValues: { baseUrl: "http://192.0.2.10:8188" } });
    const model = def.models.find((m) => m.modelName === "comfyui-video");
    expect(providerBaseUrl(def, cfg, model)).toBe("http://192.0.2.10:8188");
  });

  it("splices the ref2va model's own port onto the connection's configured host, rather than using either alone", () => {
    const modelName = "comfyui-minimax-h3-configa-ref2va";
    const def = specializeDefForModel(comfyDef, modelName);
    const model = def.models.find((m) => m.modelName === modelName);
    const cfg = config({ inputValues: { baseUrl: "http://192.0.2.10:8188" } });
    // Neither the connection's own baseUrl (wrong instance — no ref2va model
    // loaded there) nor the model's literal localhost placeholder (unreachable
    // from a client that isn't the deploy box itself) is correct here.
    expect(providerBaseUrl(def, cfg, model)).toBe("http://192.0.2.10:8191");
  });

  it("falls back to the model's own baseUrl literally when the connection has no configured baseUrl", () => {
    const modelName = "comfyui-minimax-h3-configa-ref2va";
    const def = specializeDefForModel(comfyDef, modelName);
    const model = def.models.find((m) => m.modelName === modelName);
    const cfg = config({ inputValues: {} });
    expect(providerBaseUrl(def, cfg, model)).toBe("http://192.0.2.10:8191");
  });

  it("resolves a fixed (official-endpoint) input from the definition, ignoring stale stored values", () => {
    const deepseekDef = BUILTIN_PROVIDERS.find((p) => p.id === "deepseek") as ProviderDef;
    expect(deepseekDef.inputs.some((input) => input.key === "baseUrl" && input.fixed)).toBe(true);
    // A value saved before the field was hidden must never win over the
    // definition's official endpoint.
    const cfg = config({
      providerId: "deepseek",
      inputValues: { baseUrl: "https://proxy.example.test/v1" },
    });
    expect(providerBaseUrl(deepseekDef, cfg)).toBe("https://api.deepseek.com/v1");
  });
});
