/**
 * `providerBaseUrl` 的解析优先级守护。
 *
 * 守护的契约：优先级是「model 端点端口 + 用户地址的 host」→ model 端点 → 用户配置 →
 * def 默认端点；标了 `fixed` 的 baseUrl 输入归 definition 所有，字段隐藏前存下的旧值不生效。
 * 覆盖的是「同一台机器另一个实例」这类部署（host 用用户填的入口，只借 model 的端口），
 * 契约细节见 `packages/providers/src/baseUrl.ts` 文件头与 `normalizeProviderBaseUrl`。
 */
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

  it("defaults studio Qwen and ComfyUI models to the configured production gateways", () => {
    const qwenDef = BUILTIN_PROVIDERS.find((p) => p.id === "qwen-studio") as ProviderDef;
    const qwen = qwenDef.models.find((m) => m.modelName === "qwen");
    expect(providerBaseUrl(qwenDef, config({ providerId: "qwen-studio" }), qwen)).toBe(
      "http://192.0.2.10:8400/v1",
    );

    const studioH3 = comfyDef.models.find((m) => m.modelName === "comfyui-studio-h3");
    expect(providerBaseUrl(comfyDef, config({ inputValues: {} }), studioH3)).toBe(
      "http://192.0.2.10:8191",
    );
  });

  it("splices the ref2va model's own port onto the connection's configured host, rather than using either alone", () => {
    const modelName = "comfyui-minimax-h3-configa-ref2va";
    const def = specializeDefForModel(comfyDef, modelName);
    const model = def.models.find((m) => m.modelName === modelName);
    const cfg = config({ inputValues: { baseUrl: "http://192.0.2.10:8188" } });
    // 两种现成取值都不对：连接的 baseUrl 打到没加载 ref2va 模型的实例，
    // model 的字面地址是部署机本机占位符，别的机器访问不到。正解是 host 取连接、端口取 model。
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
    // 字段隐藏之前存下的旧值不得压过 definition 里的官方端点，否则请求会打到失效代理。
    const cfg = config({
      providerId: "deepseek",
      inputValues: { baseUrl: "https://proxy.example.test/v1" },
    });
    expect(providerBaseUrl(deepseekDef, cfg)).toBe("https://api.deepseek.com/v1");
  });
});
