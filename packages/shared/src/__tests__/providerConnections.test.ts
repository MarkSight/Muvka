import { describe, expect, it } from "vitest";
import { SlotRole } from "../contract.js";
import { ModelKind } from "../enums.js";
import {
  ImageModelDefSchema,
  MAX_AGENT_ATTACHMENT_TEXT_CHARS,
  MAX_AGENT_TURN_ATTACHMENT_TEXT_CHARS,
  ModelDefSchema,
  ProviderDefSchema,
  TEXT_GENERATION_TOKEN_LIMIT,
  TransportKind,
  VideoModelDefSchema,
} from "../provider.js";
import {
  CONNECTION_KINDS,
  CONNECTION_MAX_MODELS,
  CONNECTION_MODEL_TOKEN_MAX,
  CONNECTION_NAME_MAX_LENGTH,
  CONNECTION_TRANSPORTS_BY_KIND,
  CreatePersonalProviderBodySchema,
  PersonalProviderDefinitionInputSchema,
  UpdatePersonalProviderBodySchema,
  auditConnectionInputValues,
  baseUrlAlreadyContainsPath,
  buildPersonalProviderDefinition,
  conflictingPersonalModelRefs,
  connectionKindsForDefinition,
  isCodingPlanMediaUrl,
  looksLikeUrl,
  personalProviderEndpointDefaults,
  personalProviderInputs,
  suggestBaseUrlFromFullEndpoint,
  transportAllowsKind,
  validatePersonalProviderClearKeys,
  validatePersonalProviderDefinition,
  validatePersonalProviderInputValues,
  withPersonalProviderEndpointDefaults,
} from "../providerConnections.js";

/**
 * 个人供应商的分类与表单契约（T-E01-F01-001，D-002 / D-008）。
 *
 * 这里的每条用例都是表单与服务端共用的行为：任一侧漂移都要变成红测试，而不是等值存进库
 * 才发现对不上。
 * 守护的契约：四个稳定类别键 text / image / video / tts 与 `ModelKind` 保持同步；协议必须
 * 真能服务该类别（「自定义接口」不等于「任意协议」）；类别由已声明模型与模型级 transport
 * 推出，不看品牌名；类别只存在 `definition` 里，顶层再放一份就拒收。
 * fixture 的 `My text service`、`personal_abc` 等都是固定占位值，不触网。
 */

const textOnly = {
  name: "My text service",
  description: "",
  capabilities: ["text"] as const,
  transport: "openai_compatible" as const,
  endpoints: {},
  inputs: [],
  models: [{ kind: "text" as const, modelName: "my-text-model", name: "My text model" }],
};

// 回归来源：docs/fixlog/2026-10-01-media-connections.md。
describe("regression: 媒体接入路径和鉴权缺失（2026-10-01）", () => {
  it("未登记模型的视频草稿仍使用视频端点", () => {
    const def = buildPersonalProviderDefinition(
      PersonalProviderDefinitionInputSchema.parse({
        name: "视频草稿",
        capabilities: ["video"],
        transport: "generic_async_job",
        models: [],
      }),
      "personal_draft",
    );
    expect(def.endpoints.submitPath).toBe("/videos/generations");
  });
  it.each([
    ["image", "openai_image", "/images/generations", ""],
    ["tts", "generic_tts", "/audio/speech", ""],
    ["video", "generic_async_job", "/videos/generations", "/videos/tasks/{id}"],
    ["image", "generic_async_job", "/images/generations", "/images/tasks/{id}"],
    ["video", "comfyui", "/prompt", "/history/{id}"],
  ] as const)("%s/%s 的空配置得到完整媒体路径", (kind, transport, submitPath, pollPath) => {
    const def = buildPersonalProviderDefinition(
      PersonalProviderDefinitionInputSchema.parse({
        name: "服务",
        capabilities: [kind],
        transport,
        models: [{ kind, modelName: "media-1" }],
      }),
      "personal_media",
    );
    expect(def.endpoints).toMatchObject({ submitPath, pollPath });
  });
  it("显式路径和鉴权覆盖在规范化后原样保留", () => {
    const def = buildPersonalProviderDefinition(
      PersonalProviderDefinitionInputSchema.parse({
        name: "服务",
        capabilities: ["video"],
        transport: "generic_async_job",
        endpoints: {
          submitPath: "/jobs",
          pollPath: "/jobs/{id}",
          authHeader: "x-key",
          authPrefix: "",
        },
        models: [{ kind: "video", modelName: "v" }],
      }),
      "personal_media",
    );
    expect(def.endpoints).toMatchObject({
      submitPath: "/jobs",
      pollPath: "/jobs/{id}",
      authHeader: "x-key",
      authPrefix: "",
    });
    expect(withPersonalProviderEndpointDefaults(def)).toEqual(def);
  });
  it("Vidu 缺省使用 Token，显式自定义前缀保持有效", () => {
    const input = PersonalProviderDefinitionInputSchema.parse({
      name: "服务",
      capabilities: ["video"],
      transport: "vidu_video",
      models: [{ kind: "video", modelName: "v" }],
    });
    expect(buildPersonalProviderDefinition(input, "personal_v").endpoints.authPrefix).toBe(
      "Token ",
    );
    expect(
      buildPersonalProviderDefinition(
        { ...input, endpoints: { ...input.endpoints, authPrefix: "Custom " } },
        "personal_v",
      ).endpoints.authPrefix,
    ).toBe("Custom ");
  });
  it("同一连接的模型覆盖拥有各自的媒体路径", () => {
    const def = buildPersonalProviderDefinition(
      PersonalProviderDefinitionInputSchema.parse({
        name: "多模态",
        capabilities: ["text", "image", "video", "tts"],
        transport: "openai_compatible",
        models: [
          { kind: "text", modelName: "t" },
          { kind: "image", modelName: "i", transport: "openai_image" },
          { kind: "video", modelName: "v", transport: "generic_async_job" },
          { kind: "tts", modelName: "s", transport: "generic_tts" },
        ],
      }),
      "personal_mix",
    );
    expect(def.endpoints.submitPath).toBe("");
    expect(def.models.slice(1).map((model) => model.endpoints?.submitPath)).toEqual([
      "/images/generations",
      "/videos/generations",
      "/audio/speech",
    ]);
    expect(personalProviderEndpointDefaults("generic_async_job", "video").pollPath).toContain(
      "{id}",
    );
  });
  it("只提示真实 Coding Plan 媒体地址，保留文字和其他主机", () => {
    expect(isCodingPlanMediaUrl("https://ark.cn-beijing.volces.com/api/coding/v3", "image")).toBe(
      true,
    );
    expect(isCodingPlanMediaUrl("https://ark.cn-beijing.volces.com/api/coding/v3", "text")).toBe(
      false,
    );
    expect(isCodingPlanMediaUrl("https://custom.test/api/coding/v3", "video")).toBe(false);
  });
});

describe("connection category contract", () => {
  it("uses the five stable keys and keeps ModelKind in step", () => {
    expect(CONNECTION_KINDS).toEqual(["text", "image", "video", "tts", "transcription"]);
    for (const kind of CONNECTION_KINDS) expect(ModelKind.parse(kind)).toBe(kind);
  });

  it("only allows protocols that a category can actually be served by", () => {
    expect(transportAllowsKind("openai_compatible", "text")).toBe(true);
    // 文本协议不可能服务视频，只出图的协议也不可能服务 TTS——
    // 「自定义接口」不等于「任意协议」。
    expect(transportAllowsKind("openai_compatible", "video")).toBe(false);
    expect(transportAllowsKind("openai_image", "tts")).toBe(false);
    expect(transportAllowsKind("generic_tts", "text")).toBe(false);
    // ComfyUI 一条连接同时服务 image 与 video（D-002）。
    expect(transportAllowsKind("comfyui", "image")).toBe(true);
    expect(transportAllowsKind("comfyui", "video")).toBe(true);
    expect(transportAllowsKind("comfyui", "text")).toBe(false);
    for (const [, transports] of Object.entries(CONNECTION_TRANSPORTS_BY_KIND)) {
      for (const transport of transports) {
        expect(TransportKind.safeParse(transport).success).toBe(true);
      }
    }
  });

  it("derives categories from declared models and per-model transports, not brand names", () => {
    expect(
      connectionKindsForDefinition({
        transport: "openai_compatible",
        models: [{ kind: "text" }, { kind: "video", transport: "vidu_video" }],
      }),
    ).toEqual(["text", "video"]);
    // 已声明的模型如果实际协议服务不了它所属类别，就不对外宣称——
    // 类别是能力声明，不是愿望。
    expect(
      connectionKindsForDefinition({ transport: "openai_image", models: [{ kind: "tts" }] }),
    ).toEqual([]);
    // ComfyUI 的两个模型族共用一条连接，产生两个类别。
    expect(
      connectionKindsForDefinition({
        transport: "comfyui",
        models: [{ kind: "image" }, { kind: "video" }],
      }),
    ).toEqual(["image", "video"]);
  });
});

describe("PersonalProviderDefinitionInputSchema (D-008 value domains)", () => {
  it("accepts a legal four-category draft body", () => {
    const parsed = PersonalProviderDefinitionInputSchema.safeParse({
      name: "Local studio",
      description: "self-hosted",
      capabilities: ["tts", "text", "image", "video"],
      transport: "generic_async_job",
      endpoints: { submitPath: "/jobs", pollPath: "/jobs/{id}" },
      models: [
        { kind: "image", modelName: "sd-xl" },
        { kind: "video", modelName: "svd" },
      ],
    });
    expect(parsed.success).toBe(true);
    // capabilities 归一化成固定的展示顺序，与输入顺序无关。
    expect(parsed.success && parsed.data.capabilities).toEqual(["text", "image", "video", "tts"]);
  });

  it("rejects unknown fields instead of silently dropping them", () => {
    const parsed = PersonalProviderDefinitionInputSchema.safeParse({
      ...textOnly,
      apiKey: "sk-smuggled",
      brand: "SomeVendor",
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects Chinese category labels — stored values are always stable keys", () => {
    const parsed = PersonalProviderDefinitionInputSchema.safeParse({
      ...textOnly,
      capabilities: ["文本"],
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects empty, duplicate and over-long fields", () => {
    for (const bad of [
      { ...textOnly, capabilities: [] },
      { ...textOnly, capabilities: ["text", "text"] },
      { ...textOnly, name: "   " },
      { ...textOnly, name: "n".repeat(CONNECTION_NAME_MAX_LENGTH + 1) },
      { ...textOnly, description: "d".repeat(501) },
      { ...textOnly, models: new Array(CONNECTION_MAX_MODELS + 1).fill(textOnly.models[0]) },
      { ...textOnly, models: [{ kind: "text", modelName: "bad\u0000id" }] },
      { ...textOnly, models: [{ kind: "text", modelName: "" }] },
    ]) {
      expect(PersonalProviderDefinitionInputSchema.safeParse(bad).success).toBe(false);
    }
  });

  it("allows a zero-model draft so an unfinished connection can still be saved", () => {
    const parsed = PersonalProviderDefinitionInputSchema.safeParse({ ...textOnly, models: [] });
    expect(parsed.success).toBe(true);
  });

  it("rejects an unknown transport outright", () => {
    const parsed = PersonalProviderDefinitionInputSchema.safeParse({
      ...textOnly,
      transport: "definitely_not_a_transport",
    });
    expect(parsed.success).toBe(false);
  });
});

describe("validatePersonalProviderDefinition (D-002 category/protocol rules)", () => {
  it("passes a legal single-category connection", () => {
    const input = PersonalProviderDefinitionInputSchema.parse(textOnly);
    expect(validatePersonalProviderDefinition(input)).toEqual({ ok: true, errors: [] });
  });

  it("refuses a declared capability that NOTHING can serve", () => {
    // openai_compatible 能服务 text 但不能服务 tts，且没有模型声明 tts 路由——
    // 这条连接会宣称一个自己永远服务不了的类别。
    const input = PersonalProviderDefinitionInputSchema.parse({
      ...textOnly,
      capabilities: ["text", "tts"],
      transport: "openai_compatible",
    });
    const result = validatePersonalProviderDefinition(input);
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.errors[0]?.code).toBe("unsupported_transport_kind");
  });

  it("allows a multimodal connection whose provider transport serves only SOME categories", () => {
    // 同一套凭证下文本走一个 API、图像/视频走另一个，正是模型级 transport 覆盖的用途；
    // provider 级协议不必覆盖所有类别。
    const input = PersonalProviderDefinitionInputSchema.parse({
      name: "My studio",
      capabilities: ["text", "image", "video"],
      transport: "generic_async_job",
      models: [
        { kind: "text", modelName: "my-text", transport: "openai_compatible" },
        { kind: "image", modelName: "my-image" },
        { kind: "video", modelName: "my-video" },
      ],
    });
    expect(validatePersonalProviderDefinition(input)).toEqual({ ok: true, errors: [] });
  });

  it("refuses a provider-level protocol that serves none of the declared capabilities", () => {
    const input = PersonalProviderDefinitionInputSchema.parse({
      ...textOnly,
      capabilities: ["text"],
      transport: "generic_tts",
    });
    const result = validatePersonalProviderDefinition(input);
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.errors[0]?.code).toBe("unsupported_transport_kind");
  });

  it("refuses a model whose capability was not declared", () => {
    const input = PersonalProviderDefinitionInputSchema.parse({
      ...textOnly,
      models: [
        { kind: "text", modelName: "a" },
        { kind: "image", modelName: "b" },
      ],
    });
    const result = validatePersonalProviderDefinition(input);
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.errors.map((error) => error.path.join("."))).toContain(
      "models.1.kind",
    );
  });

  it("refuses a per-model protocol that cannot serve that model's capability", () => {
    const input = PersonalProviderDefinitionInputSchema.parse({
      name: "Mixed",
      capabilities: ["text", "video"],
      // generic_async_job 能合法服务 video，但服务不了 text
      transport: "generic_async_job",
      models: [{ kind: "text", modelName: "t" }],
    });
    const result = validatePersonalProviderDefinition(input);
    expect(result.ok).toBe(false);
  });

  it("refuses a duplicate model id inside one connection", () => {
    const input = PersonalProviderDefinitionInputSchema.parse({
      ...textOnly,
      models: [
        { kind: "text", modelName: "same" },
        { kind: "text", modelName: "same" },
      ],
    });
    const result = validatePersonalProviderDefinition(input);
    expect(result.ok).toBe(false);
  });
});

describe("buildPersonalProviderDefinition", () => {
  it("produces a ProviderDef the closed provider schema accepts, with a server-generated id", () => {
    const input = PersonalProviderDefinitionInputSchema.parse({
      name: "My video service",
      capabilities: ["video"],
      transport: "seedance_ark",
      models: [{ kind: "video", modelName: "my-video", name: "My video" }],
    });
    const def = buildPersonalProviderDefinition(input, "personal_abc");
    expect(ProviderDefSchema.safeParse(def).success).toBe(true);
    expect(def.id).toBe("personal_abc");
    expect(def.name).toBe("My video service");
    expect(def.models).toHaveLength(1);
    expect(def.models[0]).toMatchObject({ kind: "video", modelName: "my-video" });
  });

  it("always declares baseUrl and apiKey so existing credential sealing applies", () => {
    const inputs = personalProviderInputs({ inputs: [] });
    expect(inputs.map((entry) => entry.key)).toEqual(["baseUrl", "apiKey"]);
    expect(inputs.find((entry) => entry.key === "apiKey")?.type).toBe("password");
    expect(inputs.find((entry) => entry.key === "baseUrl")?.type).toBe("url");
  });

  it("keeps advanced inputs after the base pair and drops duplicate keys", () => {
    const inputs = personalProviderInputs({
      inputs: [
        { key: "region", label: "Region", type: "text", required: true, placeholder: "" },
        { key: "apiKey", label: "Sneaky", type: "text", required: true, placeholder: "" },
      ],
    });
    expect(inputs.map((entry) => entry.key)).toEqual(["baseUrl", "apiKey", "region"]);
  });

  it("does not mutate the built-in ids it was not asked about", () => {
    const def = buildPersonalProviderDefinition(
      PersonalProviderDefinitionInputSchema.parse(textOnly),
      "personal_x",
    );
    expect(def.id.startsWith("personal_")).toBe(true);
  });

  /**
   * 设置页输入模型名后会自动拉取上下文长度与输出长度，用户确认的值必须真的落到定义里：
   * 漏掉透传就会静默落回 `TextModelDefSchema` 的 256k 默认值，用户填的数字白填。
   */
  it("carries the declared text limits into the definition", () => {
    const input = PersonalProviderDefinitionInputSchema.parse({
      name: "My text service",
      capabilities: ["text"],
      transport: "openai_compatible",
      models: [
        { kind: "text", modelName: "qwen3-27b", contextWindow: 262144, maxOutputTokens: 32768 },
      ],
    });
    const def = buildPersonalProviderDefinition(input, "personal_limits");
    expect(def.models[0]).toMatchObject({
      kind: "text",
      modelName: "qwen3-27b",
      contextWindow: 262144,
      maxOutputTokens: 32768,
    });
  });

  it("falls back to the shared 256k default when no limits were declared", () => {
    const def = buildPersonalProviderDefinition(
      PersonalProviderDefinitionInputSchema.parse({
        ...textOnly,
        models: [{ kind: "text", modelName: "no-limits" }],
      }),
      "personal_default",
    );
    expect(def.models[0]).toMatchObject({
      contextWindow: TEXT_GENERATION_TOKEN_LIMIT,
      maxOutputTokens: TEXT_GENERATION_TOKEN_LIMIT,
    });
  });

  it("rejects limits outside the accepted value range", () => {
    const withLimit = (contextWindow: number) => ({
      ...textOnly,
      models: [{ kind: "text", modelName: "m", contextWindow }],
    });
    expect(PersonalProviderDefinitionInputSchema.safeParse(withLimit(0)).success).toBe(false);
    expect(PersonalProviderDefinitionInputSchema.safeParse(withLimit(-1)).success).toBe(false);
    expect(PersonalProviderDefinitionInputSchema.safeParse(withLimit(1.5)).success).toBe(false);
    expect(
      PersonalProviderDefinitionInputSchema.safeParse(withLimit(CONNECTION_MODEL_TOKEN_MAX + 1))
        .success,
    ).toBe(false);
    expect(
      PersonalProviderDefinitionInputSchema.safeParse(withLimit(CONNECTION_MODEL_TOKEN_MAX))
        .success,
    ).toBe(true);
  });

  it("drops limits submitted for non-text models instead of leaking them into the definition", () => {
    const def = buildPersonalProviderDefinition(
      PersonalProviderDefinitionInputSchema.parse({
        name: "My image service",
        capabilities: ["image"],
        transport: "openai_image",
        models: [{ kind: "image", modelName: "img", contextWindow: 4096 }],
      }),
      "personal_img",
    );
    expect(Object.keys(def.models[0]!)).not.toContain("contextWindow");
  });
});

describe("input value validation reuses the existing closed contract", () => {
  const profile = { inputs: personalProviderInputs({ inputs: [] }), models: [] };

  it("accepts an http(s) base URL with a key", () => {
    expect(
      validatePersonalProviderInputValues(profile, {
        baseUrl: "http://127.0.0.1:1234/v1",
        apiKey: "sk-test",
      }).ok,
    ).toBe(true);
  });

  it("rejects non-http URLs, embedded credentials and undeclared keys", () => {
    for (const baseUrl of [
      "javascript:alert(1)",
      "https://user:pass@api.example.test",
      "not-a-url",
    ]) {
      expect(validatePersonalProviderInputValues(profile, { baseUrl, apiKey: "k" }).ok).toBe(false);
    }
    expect(
      validatePersonalProviderInputValues(profile, {
        baseUrl: "https://api.example.test",
        adminBypass: "1",
      }).ok,
    ).toBe(false);
  });

  it("rejects clearing an undeclared key", () => {
    expect(validatePersonalProviderClearKeys(profile, ["apiKey"]).ok).toBe(true);
    expect(validatePersonalProviderClearKeys(profile, ["nope"]).ok).toBe(false);
  });
});

describe("create/update body schemas (D-006 / D-008)", () => {
  it("requires a UUID requestId on create and rejects unknown fields", () => {
    const definition = PersonalProviderDefinitionInputSchema.parse(textOnly);
    expect(
      CreatePersonalProviderBodySchema.safeParse({
        requestId: "6f2f4c2e-6a1e-4a1c-9d5e-2a4f0b7c1d33",
        definition,
      }).success,
    ).toBe(true);
    expect(
      CreatePersonalProviderBodySchema.safeParse({ requestId: "not-a-uuid", definition }).success,
    ).toBe(false);
    expect(
      CreatePersonalProviderBodySchema.safeParse({
        requestId: "6f2f4c2e-6a1e-4a1c-9d5e-2a4f0b7c1d33",
        definition,
        userId: "someone-else",
      }).success,
    ).toBe(false);
  });

  it("requires a positive expectedRevision when the declaration is edited", () => {
    const definition = PersonalProviderDefinitionInputSchema.parse(textOnly);
    expect(
      UpdatePersonalProviderBodySchema.safeParse({ expectedRevision: 3, definition }).success,
    ).toBe(true);
    expect(
      UpdatePersonalProviderBodySchema.safeParse({ expectedRevision: 0, definition }).success,
    ).toBe(false);
    // 纯粹的连接开关操作（启用、保存 key）不改变声明，
    // 不应被页面可能并不持有的 revision 拦住。
    expect(
      UpdatePersonalProviderBodySchema.safeParse({ enabled: true, inputValues: { apiKey: "k" } })
        .success,
    ).toBe(true);
    // 类别放在 `definition` 里；顶层再放一个字段就是第二份真源，直接拒收。
    expect(UpdatePersonalProviderBodySchema.safeParse({ capabilities: ["text"] }).success).toBe(
      false,
    );
    expect(UpdatePersonalProviderBodySchema.safeParse({ userId: "uB" }).success).toBe(false);
  });
});

describe("conflictingPersonalModelRefs (D-002 cross-category duplicate rule)", () => {
  it("flags the same model id claimed by two connections in different categories", () => {
    const conflicts = conflictingPersonalModelRefs(
      { providerId: "personal_b", models: [{ kind: "text", modelName: "shared-id" }] },
      [{ providerId: "personal_a", kind: "video", modelName: "shared-id" }],
    );
    expect(conflicts).toHaveLength(1);
  });

  it("ignores the same id under the same category, and the same connection", () => {
    expect(
      conflictingPersonalModelRefs(
        { providerId: "personal_b", models: [{ kind: "text", modelName: "shared-id" }] },
        [{ providerId: "personal_a", kind: "text", modelName: "shared-id" }],
      ),
    ).toEqual([]);
    expect(
      conflictingPersonalModelRefs(
        {
          providerId: "personal_a",
          models: [
            { kind: "text", modelName: "shared-id" },
            { kind: "video", modelName: "shared-id" },
          ],
        },
        [{ providerId: "personal_a", kind: "text", modelName: "shared-id" }],
      ),
    ).toEqual([]);
  });
});

/**
 * Input-mistake detection: the two mis-fills that make a vendor answer with a
 * uniform 401/404 and leave the user with no clue which FIELD was wrong. These
 * are the exact values from the reported "豆包图片连不上" case — a URL in the
 * API key field, and a base URL that already carries the submit path.
 */
describe("connection input advice", () => {
  it("recognises a URL where a credential belongs", () => {
    expect(looksLikeUrl("https://ark.cn-beijing.volces.com/api/plan/v3/images/generations")).toBe(
      true,
    );
    expect(looksLikeUrl("  HTTP://example.test  ")).toBe(true);
    expect(looksLikeUrl("ark-a5611b7c-1234-5678-90ab-cdef12345678")).toBe(false);
    expect(looksLikeUrl("sk-39359f4fabcdef")).toBe(false);
  });

  it("flags a base URL that already ends with the submit path", () => {
    expect(
      baseUrlAlreadyContainsPath(
        "https://ark.cn-beijing.volces.com/api/v3/images/generations",
        "/images/generations",
      ),
    ).toBe(true);
    expect(
      baseUrlAlreadyContainsPath("https://ark.cn-beijing.volces.com/api/v3", "/images/generations"),
    ).toBe(false);
    // A path of "/" (or empty) is the transport's own concern, not a duplicate.
    expect(baseUrlAlreadyContainsPath("https://x.test", "/")).toBe(false);
    expect(baseUrlAlreadyContainsPath("https://x.test", "")).toBe(false);
  });

  it("derives the working base URL from a pasted full endpoint", () => {
    expect(
      suggestBaseUrlFromFullEndpoint(
        "https://ark.cn-beijing.volces.com/api/v3/images/generations",
        "/images/generations",
      ),
    ).toBe("https://ark.cn-beijing.volces.com/api/v3");
    expect(suggestBaseUrlFromFullEndpoint("https://x.test/api/v3", "/images/generations")).toBe(
      null,
    );
  });

  it("names both mistakes at once for the reported doubao configuration", () => {
    const advice = auditConnectionInputValues(
      { endpoints: { submitPath: "/images/generations" } },
      {
        baseUrl: "https://ark.cn-beijing.volces.com/api/plan/v3/images/generations",
        apiKey: "https://ark.cn-beijing.volces.com/api/plan/v3/images/generations",
      },
    );
    expect(advice.map((entry) => entry.reason).sort()).toEqual([
      "api_key_is_url",
      "base_url_repeats_submit_path",
    ]);
    const base = advice.find((entry) => entry.reason === "base_url_repeats_submit_path");
    expect(base?.suggestion).toBe("https://ark.cn-beijing.volces.com/api/plan/v3");
    // 自愈生效后（docs/designs/2026-10-08-端点路径重复自愈.md），文案必须如实说明
    // 重复路径已被自动剥除，不再声称「会 404」。
    expect(base?.message).toContain("trimmed automatically");
  });

  it("stays silent for a correctly filled connection", () => {
    expect(
      auditConnectionInputValues(
        { endpoints: { submitPath: "/images/generations" } },
        {
          baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
          apiKey: "ark-a5611b7c1234567890abcdef1234567890abcd",
        },
      ),
    ).toEqual([]);
  });
});

describe("transcription 连接类别（拉片与语音识别 D-808）", () => {
  it("只允许 generic_transcription 服务 transcription，其余协议互不越界", () => {
    expect(CONNECTION_TRANSPORTS_BY_KIND.transcription).toEqual(["generic_transcription"]);
    expect(transportAllowsKind("generic_transcription", "transcription")).toBe(true);
    expect(transportAllowsKind("generic_transcription", "tts")).toBe(false);
    expect(transportAllowsKind("generic_tts", "transcription")).toBe(false);
    expect(transportAllowsKind("openai_compatible", "transcription")).toBe(false);
    expect(ModelKind.parse("transcription")).toBe("transcription");
  });

  it("个人识别模型默认 text 响应形状，路径默认 /audio/transcriptions", () => {
    const input = PersonalProviderDefinitionInputSchema.parse({
      name: "自部署识别",
      capabilities: ["transcription"],
      transport: "generic_transcription",
      models: [{ kind: "transcription", modelName: "my-asr" }],
    });
    expect(validatePersonalProviderDefinition(input).ok).toBe(true);
    const def = buildPersonalProviderDefinition(input, "personal_asr");
    expect(def.endpoints.submitPath).toBe("/audio/transcriptions");
    expect(def.models[0]).toMatchObject({
      kind: "transcription",
      modelName: "my-asr",
      responseShape: "text",
    });
    expect(
      personalProviderEndpointDefaults("generic_transcription", "transcription"),
    ).toMatchObject({
      submitPath: "/audio/transcriptions",
      pollPath: "",
    });
    expect(connectionKindsForDefinition(def)).toEqual(["transcription"]);
  });

  it("识别模型定义的 responseShape 只接受 segments / text，未声明为 text", () => {
    const parsed = ModelDefSchema.parse({ kind: "transcription", name: "n", modelName: "m" });
    expect(parsed).toMatchObject({ kind: "transcription", responseShape: "text", languages: [] });
    expect(
      ModelDefSchema.safeParse({
        kind: "transcription",
        name: "n",
        modelName: "m",
        responseShape: "srt",
      }).success,
    ).toBe(false);
  });
});

describe("个人定义不接受模型专属参数（模型参数 D-1202）", () => {
  it("定义里携带 parameters 被拒绝，错误码 personal_model_parameters_unsupported", () => {
    const input = PersonalProviderDefinitionInputSchema.parse({
      name: "带参数的视频",
      capabilities: ["video"],
      transport: "generic_async_job",
      models: [
        {
          kind: "video",
          modelName: "my-video",
          parameters: [{ key: "audioKind", wireKey: "audio_type" }],
        },
      ],
    });
    const result = validatePersonalProviderDefinition(input);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toContainEqual(
      expect.objectContaining({
        code: "personal_model_parameters_unsupported",
        path: ["models", "0", "parameters"],
      }),
    );
  });

  it("构造出的个人模型 parameters 恒为空数组", () => {
    const input = PersonalProviderDefinitionInputSchema.parse({
      name: "视频",
      capabilities: ["video", "image"],
      transport: "generic_async_job",
      models: [
        { kind: "video", modelName: "v" },
        { kind: "image", modelName: "i" },
      ],
    });
    const def = buildPersonalProviderDefinition(input, "personal_x");
    for (const model of def.models) {
      expect("parameters" in model ? model.parameters : []).toEqual([]);
    }
  });
});

describe("ModelDef 的 parameters / maskEdit 与附件文本预算", () => {
  const spec = {
    key: "audioKind",
    wireKey: "audio_type",
    labelKey: "generation.modelParams.audioKind",
    type: "boolean",
    default: false,
    evidence: null,
  };

  it("旧的图片 / 视频定义没有 parameters 时解析为空数组，图片 maskEdit 默认 false", () => {
    const image = ImageModelDefSchema.parse({ kind: "image", name: "i", modelName: "i" });
    expect(image.parameters).toEqual([]);
    expect(image.maskEdit).toBe(false);
    const video = VideoModelDefSchema.parse({
      kind: "video",
      name: "v",
      modelName: "v",
      promptFormat: "first_frame",
    });
    expect(video.parameters).toEqual([]);
  });

  it("图片 / 视频接受合法 parameters，非法规格（重复 key）被拒", () => {
    expect(
      ImageModelDefSchema.safeParse({
        kind: "image",
        name: "i",
        modelName: "i",
        parameters: [spec],
      }).success,
    ).toBe(true);
    expect(
      VideoModelDefSchema.safeParse({
        kind: "video",
        name: "v",
        modelName: "v",
        promptFormat: "first_frame",
        parameters: [spec, { ...spec, wireKey: "other_wire" }],
      }).success,
    ).toBe(false);
  });

  it("文本、TTS 与识别模型声明 parameters 即被拒绝", () => {
    for (const base of [
      { kind: "text", name: "t", modelName: "t" },
      { kind: "tts", name: "t", modelName: "t" },
      { kind: "transcription", name: "t", modelName: "t" },
    ]) {
      expect(ModelDefSchema.safeParse({ ...base, parameters: [] }).success).toBe(false);
      expect(ModelDefSchema.safeParse(base).success).toBe(true);
    }
  });

  it("Agent 附件文本预算常量：单附件 60,000，整轮 150,000", () => {
    expect(MAX_AGENT_ATTACHMENT_TEXT_CHARS).toBe(60_000);
    expect(MAX_AGENT_TURN_ATTACHMENT_TEXT_CHARS).toBe(150_000);
  });
});

describe("槽位角色", () => {
  it("新增蒙版编辑的两个角色 edit_source / edit_mask", () => {
    expect(SlotRole.options).toEqual(expect.arrayContaining(["edit_source", "edit_mask"]));
  });
});
