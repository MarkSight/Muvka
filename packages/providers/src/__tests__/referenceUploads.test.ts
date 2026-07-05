import { describe, expect, it } from "vitest";
import { BUILTIN_PROVIDERS } from "../builtin.js";
import {
  providerReferenceCapabilities,
  resolveProviderReferenceUploadApis,
} from "../referenceUploads.js";

describe("provider reference upload capabilities", () => {
  it("declares Anthropic text models as the first provider-reference upload path", () => {
    const anthropic = BUILTIN_PROVIDERS.find((provider) => provider.id === "anthropic");
    expect(anthropic).toBeTruthy();

    const capabilities = providerReferenceCapabilities(anthropic!, "claude-sonnet-4-6");

    expect(capabilities).toEqual({ fileUpload: true, skillUpload: true });
  });

  it("keeps OpenAI-compatible providers on the unsupported fallback path", () => {
    const compatible = BUILTIN_PROVIDERS.find((provider) => provider.id === "openai-compatible");
    expect(compatible).toBeTruthy();

    const capabilities = providerReferenceCapabilities(compatible!, "custom");
    const apis = resolveProviderReferenceUploadApis(
      compatible!,
      {
        id: "cfg",
        providerId: "openai-compatible",
        enabled: true,
        inputValues: { baseUrl: "https://api.example.test/v1", apiKey: "secret" },
        enabledModels: [],
        concurrency: null,
        rateLimitPerMin: null,
        lastTestAt: null,
        lastTestOk: null,
      },
      "custom",
    );

    expect(capabilities).toEqual({ fileUpload: false, skillUpload: false });
    expect(apis).toEqual({});
  });
});
