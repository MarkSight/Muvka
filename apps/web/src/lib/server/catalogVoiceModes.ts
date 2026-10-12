/**
 * 模型目录的音色模式：TTS 模型声明的 `voiceModes`，让音色对话框只列出支持设计 / 克隆的模型。
 * 只读定义，不做能力推断；非 TTS 或定义里查不到的模型返回 undefined（不编造默认值）。
 */
import type { ModelKind, ProviderDef } from "@markartland/shared";

export function ttsVoiceModesFor(def: ProviderDef, kind: ModelKind, modelName: string) {
  if (kind !== "tts") return undefined;
  const model = def.models.find((m) => m.kind === "tts" && m.modelName === modelName);
  return model && model.kind === "tts" ? model.voiceModes : undefined;
}
