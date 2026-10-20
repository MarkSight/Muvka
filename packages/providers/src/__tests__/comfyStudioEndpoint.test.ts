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

// 同一复盘的部署默认值回归，防止未保存的连接继续显示或使用旧端口。
describe("regression: 内置 Studio 连接使用已验证的共享闸门布局（2026-10-20）", () => {
  it.each([
    ["qwen-studio", "http://192.0.2.10:8002/v1"],
    ["qwen3-tts-customvoice-local", "http://192.0.2.10:8003"],
    ["comfyui", "http://192.0.2.10:8281"],
  ])("%s 默认地址和表单地址与服务器一致", (providerId, baseUrl) => {
    const def = BUILTIN_PROVIDERS.find((provider) => provider.id === providerId) as ProviderDef;
    expect(providerBaseUrl(def, null)).toBe(baseUrl);
    expect(def.inputs.find((input) => input.key === "baseUrl")?.placeholder).toBe(baseUrl);
    expect(def.defaultConcurrency).toBe(1);
  });

  it("文本模型名和预算匹配服务器模型列表", () => {
    const def = BUILTIN_PROVIDERS.find((provider) => provider.id === "qwen-studio") as ProviderDef;
    expect(def.models).toEqual([
      expect.objectContaining({
        kind: "text",
        modelName: "Qwen3.8-27B-FP8",
        contextWindow: 32768,
        maxOutputTokens: 32768,
      }),
    ]);
  });
});
