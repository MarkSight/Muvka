import { describe, expect, it } from "vitest";
import { providerInputAttributes } from "./providerInputState";

describe("providerInputAttributes", () => {
  it("marks LM Studio base URL as a non-login field", () => {
    expect(providerInputAttributes("lmstudio", { key: "baseUrl" })).toMatchObject({
      name: "lmstudio-baseUrl",
      autoComplete: "off",
      autoCorrect: "off",
      spellCheck: false,
    });
  });

  it("marks optional provider API keys as new passwords", () => {
    expect(providerInputAttributes("lmstudio", { key: "apiKey" })).toMatchObject({
      name: "lmstudio-apiKey",
      autoComplete: "new-password",
    });
  });
});
