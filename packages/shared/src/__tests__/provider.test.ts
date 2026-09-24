import { describe, expect, it } from "vitest";
import {
  PROVIDER_INPUT_VALUE_MAX_LENGTH,
  TEXT_GENERATION_TOKEN_LIMIT,
  TextModelDefSchema,
  providerInputValuesSchema,
} from "../provider.js";
import { VideoModelDefSchema } from "../provider.js";

const providerDef = {
  inputs: [
    { key: "apiKey", label: "API Key", type: "password" as const, required: true },
    { key: "baseUrl", label: "Base URL", type: "url" as const, required: true },
  ],
};

describe("providerInputValuesSchema", () => {
  it("rejects malformed URL inputs declared by the provider", () => {
    const parsed = providerInputValuesSchema(providerDef).safeParse({
      apiKey: "sk-test",
      baseUrl: "not-a-url",
    });

    expect(parsed.success).toBe(false);
  });

  it("accepts HTTP URLs, including local API endpoints", () => {
    const parsed = providerInputValuesSchema(providerDef).safeParse({
      apiKey: "sk-test",
      baseUrl: "http://127.0.0.1:1234/v1",
    });

    expect(parsed.success).toBe(true);
  });

  it("treats a blank URL value as not provided, like an absent key", () => {
    // Forms submit every rendered field, so an untouched base URL arrives as
    // "" — that means "fall back to the definition's endpoint", not a 400.
    for (const values of [{ apiKey: "sk-test", baseUrl: "" }, { apiKey: "sk-test" }]) {
      const parsed = providerInputValuesSchema(providerDef).safeParse(values);
      expect(parsed.success).toBe(true);
    }
  });

  it("rejects undeclared input keys (D-003)", () => {
    const parsed = providerInputValuesSchema(providerDef).safeParse({
      apiKey: "sk-test",
      baseUrl: "https://api.example.test",
      adminBypass: "1",
    });

    expect(parsed.success).toBe(false);
  });

  it("rejects javascript: URLs and URLs with embedded credentials (D-003)", () => {
    for (const baseUrl of ["javascript:alert(1)", "https://user:pass@api.example.test"]) {
      const parsed = providerInputValuesSchema(providerDef).safeParse({
        apiKey: "sk-test",
        baseUrl,
      });
      expect(parsed.success).toBe(false);
    }
  });

  it("rejects oversized values (D-003)", () => {
    const parsed = providerInputValuesSchema(providerDef).safeParse({
      apiKey: "k".repeat(PROVIDER_INPUT_VALUE_MAX_LENGTH + 1),
      baseUrl: "https://api.example.test",
    });

    expect(parsed.success).toBe(false);
  });
});

describe("文本模型默认长度契约", () => {
  it("未声明能力时默认使用 256k 上下文和输出上限", () => {
    const model = TextModelDefSchema.parse({
      kind: "text",
      name: "Local text model",
      modelName: "local-text-model",
    });

    expect(model.contextWindow).toBe(TEXT_GENERATION_TOKEN_LIMIT);
    expect(model.maxOutputTokens).toBe(TEXT_GENERATION_TOKEN_LIMIT);
  });
});

describe("video model capabilities", () => {
  it("defaults new capabilities to false and accepts explicit support", () => {
    expect(
      VideoModelDefSchema.parse({
        kind: "video",
        name: "v",
        modelName: "m",
        promptFormat: "first_frame",
      }),
    ).toMatchObject({ supportsLipsync: false, supportsMultiKeyframe: false });
    expect(
      VideoModelDefSchema.parse({
        kind: "video",
        name: "v",
        modelName: "m",
        promptFormat: "first_frame",
        supportsLipsync: true,
        supportsMultiKeyframe: true,
      }),
    ).toMatchObject({ supportsLipsync: true, supportsMultiKeyframe: true });
  });
});
