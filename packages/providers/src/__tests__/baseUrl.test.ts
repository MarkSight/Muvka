/**
 * `providerBaseUrl` 的解析优先级守护。
 *
 * 守护的契约：优先级是「model 端点端口 + 用户地址的 host」→ model 端点 → 用户配置 →
 * def 默认端点；标了 `fixed` 的 baseUrl 输入归 definition 所有，字段隐藏前存下的旧值不生效。
 * 覆盖的是「同一台机器另一个实例」这类部署（host 用用户填的入口，只借 model 的端口），
 * 契约细节见 `packages/providers/src/baseUrl.ts` 文件头与 `normalizeProviderBaseUrl`。
 */
import type { ProviderConfig, ProviderDef } from "@muvka/shared";
import { describe, expect, it } from "vitest";
import {
  joinProviderUrl,
  providerBaseUrl,
  providerEndpointUrl,
  providerModelListingUrl,
  withoutTrailingPath,
} from "../baseUrl.js";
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
    const qwen = qwenDef.models.find((m) => m.modelName === "Qwen3.8-27B-FP8");
    expect(providerBaseUrl(qwenDef, config({ providerId: "qwen-studio" }), qwen)).toBe(
      "http://192.0.2.10:8002/v1",
    );

    const studioH3 = comfyDef.models.find((m) => m.modelName === "comfyui-minimax-h3-studio-i2v");
    expect(providerBaseUrl(comfyDef, config({ inputValues: {} }), studioH3)).toBe(
      "http://192.0.2.10:8281",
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

// 端点路径重复自愈（2026-10-08）：用户把官网示例里的完整端点粘进 Base URL 时，
// 传输层还要追加一次 submitPath，请求会打到 …/images/generations/images/generations。
// 设计见 docs/designs/2026-10-08-端点路径重复自愈.md（D-1）。
describe("withoutTrailingPath / joinProviderUrl", () => {
  it("joins a normal base and path unchanged", () => {
    expect(joinProviderUrl("https://ark.test/api/v3", "/images/generations")).toBe(
      "https://ark.test/api/v3/images/generations",
    );
  });

  it("self-heals a pasted full endpoint URL back to the single request path", () => {
    expect(
      joinProviderUrl(
        "https://ark.cn-beijing.volces.com/api/plan/v3/images/generations",
        "/images/generations",
      ),
    ).toBe("https://ark.cn-beijing.volces.com/api/plan/v3/images/generations");
  });

  it("strips repeated duplication from an already doubled value", () => {
    expect(
      withoutTrailingPath(
        "https://ark.test/api/v3/images/generations/images/generations",
        "/images/generations",
      ),
    ).toBe("https://ark.test/api/v3");
    expect(
      joinProviderUrl(
        "https://ark.test/api/v3/images/generations/images/generations",
        "/images/generations",
      ),
    ).toBe("https://ark.test/api/v3/images/generations");
  });

  it("strips case-insensitively but keeps the declared path's spelling", () => {
    expect(
      joinProviderUrl("https://ark.test/api/v3/Images/Generations", "/images/generations"),
    ).toBe("https://ark.test/api/v3/images/generations");
  });

  it("does not strip when the base only shares a prefix with the path", () => {
    expect(joinProviderUrl("https://ark.test/api/v3/images", "/images/generations")).toBe(
      "https://ark.test/api/v3/images/images/generations",
    );
  });

  it("never strips below the origin", () => {
    expect(joinProviderUrl("https://host/images/generations", "/images/generations")).toBe(
      "https://host/images/generations",
    );
  });

  it("returns the base unchanged for an empty or root path", () => {
    expect(joinProviderUrl("https://ark.test/api/v3", "")).toBe("https://ark.test/api/v3");
    expect(withoutTrailingPath("https://ark.test/api/v3", "/")).toBe("https://ark.test/api/v3");
  });
});

describe("providerEndpointUrl / providerModelListingUrl dedupe", () => {
  const ttsDef = {
    id: "tts-test",
    version: "1.0",
    name: "TTS test",
    description: "",
    transport: "generic_tts",
    inputs: [{ key: "baseUrl", label: "Base URL", type: "url", required: true, placeholder: "" }],
    endpoints: {
      baseUrl: "",
      submitPath: "/audio/speech",
      pollPath: "",
      authHeader: "Authorization",
      authPrefix: "Bearer ",
    },
    models: [],
    defaultConcurrency: 1,
    defaultRateLimitPerMin: 0,
  } as unknown as ProviderDef;

  const imageDef = {
    ...ttsDef,
    id: "image-test",
    transport: "openai_image",
    endpoints: { ...ttsDef.endpoints, submitPath: "/images/generations" },
  } as unknown as ProviderDef;

  it("heals a TTS base that already ends with the submit path", () => {
    const cfg = config({
      providerId: "tts-test",
      inputValues: { baseUrl: "https://tts.test/v1/audio/speech" },
    });
    expect(providerEndpointUrl(ttsDef, cfg, ttsDef.endpoints.submitPath)).toBe(
      "https://tts.test/v1/audio/speech",
    );
  });

  it("heals a /models listing URL whose base already ends with /models", () => {
    const cfg = config({
      providerId: "image-test",
      inputValues: { baseUrl: "https://ark.test/api/v3/models" },
    });
    expect(providerModelListingUrl(imageDef, cfg)).toBe("https://ark.test/api/v3/models");
  });
});
