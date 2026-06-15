import { describe, expect, it } from "vitest";
import { providerInputValuesSchema } from "../provider.js";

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
});
