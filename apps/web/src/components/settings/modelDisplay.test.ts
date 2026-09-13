import { describe, expect, it } from "vitest";
import { DICTIONARIES } from "../../lib/i18n/dictionaries";
import {
  modelDisplayName,
  modelKindLabel,
  providerDescription,
  providerInputLabel,
  providerInputPlaceholder,
} from "./modelDisplay";

describe("settings model display i18n", () => {
  it("localizes provider descriptions and generic provider inputs", () => {
    const t = DICTIONARIES.zh;

    expect(providerDescription("comfyui", "", t)).toContain("ComfyUI");
    expect(providerDescription("minimax", "", t)).toContain("MiniMax");
    expect(providerInputLabel("apiKey", "API Key", t)).toBe("API 密钥");
    expect(providerInputPlaceholder("apiKey", "API Key", true, t)).toBe("API 密钥（已设置）");
  });

  it("localizes model kind chips and generic model names", () => {
    const t = DICTIONARIES.ja;

    expect(modelKindLabel("image", t)).toBe("画像");
    expect(modelDisplayName("custom", "Custom model", t)).toBe("カスタムモデル");
    expect(modelDisplayName("claude-sonnet-4-6", "Claude Sonnet 4.6", t)).toBe("Claude Sonnet 4.6");
  });
});
