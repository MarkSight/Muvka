import type { Dict } from "../../lib/i18n/dictionaries";

const PROVIDER_DESCRIPTION_KEYS: Record<string, keyof Dict> = {
  "openai-compatible": "providerDesc_openai_compatible",
  anthropic: "providerDesc_anthropic",
  minimax: "providerDesc_minimax",
  deepseek: "providerDesc_deepseek",
  kimi: "providerDesc_kimi",
  openrouter: "providerDesc_openrouter",
  lmstudio: "providerDesc_lmstudio",
  comfyui: "providerDesc_comfyui",
  "generic-image": "providerDesc_generic_image",
  "generic-video": "providerDesc_generic_video",
  "generic-tts": "providerDesc_generic_tts",
  "seedance-volcengine": "providerDesc_seedance_volcengine",
  "hailuo-minimax": "providerDesc_hailuo_minimax",
  vidu: "providerDesc_vidu",
  "wan-dashscope": "providerDesc_wan_dashscope",
};

const MODEL_NAME_KEYS: Record<string, keyof Dict> = {
  custom: "modelLabel_custom",
  "local-model": "modelLabel_local",
  "comfyui-image": "modelLabel_comfy_image",
  "comfyui-video": "modelLabel_comfy_video",
  default: "modelLabel_default_image",
  "first-frame-default": "modelLabel_first_frame_video",
  "seedance-2-0": "modelLabel_seedance_compatible",
  "wan-2-6-i2v": "modelLabel_wan_single_image",
  "default-tts": "modelLabel_default_tts",
  // H3 native audio+video modes (T-E06-F01-038)
  h3_fl2va: "h3ModeFl2va",
  h3_ref2va: "h3ModeRef2va",
  // Seedance 2.5 modes (T-E06-F01-038)
  seedance_text: "seedanceModeText",
  seedance_reference: "seedanceModeReference",
  seedance_edit: "seedanceModeEdit",
  seedance_extend: "seedanceModeExtend",
};

const MODEL_KIND_KEYS: Record<string, keyof Dict> = {
  text: "modelKindText",
  image: "modelKindImage",
  video: "modelKindVideo",
  tts: "modelKindTts",
  native_av: "modelKindNativeAv",
};

export function providerDescription(providerId: string, fallback: string, t: Dict): string {
  const key = PROVIDER_DESCRIPTION_KEYS[providerId];
  return key ? t[key] : fallback;
}

export function providerInputLabel(inputKey: string, fallback: string, t: Dict): string {
  if (inputKey === "apiKey") return t.inputApiKey;
  if (inputKey === "baseUrl") return t.inputBaseUrl;
  return fallback;
}

export function providerInputPlaceholder(
  inputKey: string,
  fallback: string,
  isSet: boolean,
  t: Dict,
): string {
  const label = providerInputLabel(inputKey, fallback, t);
  return isSet ? `${label}${t.inputSetSuffix}` : label;
}

export function modelKindLabel(kind: string, t: Dict): string {
  const key = MODEL_KIND_KEYS[kind];
  return key ? t[key] : kind;
}

export function modelDisplayName(modelName: string, fallback: string, t: Dict): string {
  const key = MODEL_NAME_KEYS[modelName];
  return key ? t[key] : fallback;
}
