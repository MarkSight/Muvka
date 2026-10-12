import type { ProviderDef } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { ttsVoiceModesFor } from "./catalogVoiceModes";

const def = {
  models: [
    { kind: "tts", modelName: "base", voiceModes: ["reference_clone"] },
    { kind: "tts", modelName: "custom", voiceModes: ["preset"] },
    { kind: "text", modelName: "chat" },
  ],
} as unknown as ProviderDef;

describe("ttsVoiceModesFor", () => {
  it("返回 TTS 模型声明的音色获取方式", () => {
    expect(ttsVoiceModesFor(def, "tts", "base")).toEqual(["reference_clone"]);
    expect(ttsVoiceModesFor(def, "tts", "custom")).toEqual(["preset"]);
  });
  it("非 TTS 或定义里没有的模型不带该字段", () => {
    expect(ttsVoiceModesFor(def, "text", "chat")).toBeUndefined();
    expect(ttsVoiceModesFor(def, "tts", "unknown")).toBeUndefined();
  });
});
