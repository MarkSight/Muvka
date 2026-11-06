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

  it("labels the speech recognition kind, provider and its default model (same id as the image default)", () => {
    const t = DICTIONARIES.zh;

    expect(modelKindLabel("transcription", t)).toBe("语音识别");
    expect(providerDescription("generic-transcription", "", t)).toBe(
      t.providerDesc_generic_transcription,
    );
    // 识别默认模型与图片默认模型同名 default，必须靠类别区分，不能显示成「默认图片模型」。
    expect(modelDisplayName("default", "Default transcription", t, "transcription")).toBe(
      "默认语音识别",
    );
    expect(modelDisplayName("default", "Default image", t)).toBe("默认图片模型");
  });
});
