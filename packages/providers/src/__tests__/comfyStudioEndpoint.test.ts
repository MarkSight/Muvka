import type { ProviderConfig, ProviderDef } from "@muvka/shared";
import { describe, expect, it } from "vitest";
import { providerBaseUrl } from "../baseUrl.js";
import { BUILTIN_PROVIDERS } from "../builtin.js";
import { specializeDefForModel } from "../specialize.js";

const studioModels = [
  "comfyui-studio-image-t2i",
  "comfyui-studio-image-ref1",
  "comfyui-studio-image-ref2",
  "comfyui-studio-image-compose1",
  "comfyui-studio-image-compose2",
  "comfyui-minimax-h3-studio-t2v",
  "comfyui-minimax-h3-studio-i2v",
  "comfyui-minimax-h3-studio-fl2v",
  "comfyui-minimax-h3-studio-lipsync",
];

// 修复复盘：docs/fixlog/2026-10-20-comfy-configured-endpoint.md。
describe("regression: Studio 模型不覆盖连接的入口端口（2026-10-20）", () => {
  const def = BUILTIN_PROVIDERS.find((provider) => provider.id === "comfyui") as ProviderDef;

  it.each(studioModels)("%s 沿用当前连接的完整地址", (modelName) => {
    const model = def.models.find((entry) => entry.modelName === modelName);
    expect(model).toBeDefined();
    for (const baseUrl of [
      "http://192.0.2.10:8281",
      "http://127.0.0.1:18281",
      "http://comfy.test:18333/gateway",
    ]) {
      const connection: ProviderConfig = {
        id: "cfg_studio",
        providerId: "comfyui",
        enabled: true,
        inputValues: { baseUrl },
        enabledModels: [],
        concurrency: 1,
        rateLimitPerMin: null,
        lastTestAt: null,
        lastTestOk: null,
      };
      expect(providerBaseUrl(def, connection, model)).toBe(baseUrl);
      const specialized = specializeDefForModel(def, modelName);
      expect(providerBaseUrl(specialized, connection, model)).toBe(baseUrl);
      expect(providerBaseUrl(specialized, connection)).toBe(baseUrl);
    }
  });
});
