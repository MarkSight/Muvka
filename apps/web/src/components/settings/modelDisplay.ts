/**
 * provider、模型、模型类别与输入项的展示名映射：把稳定的 id 翻成当前语言的词条，查不到就用
 * 调用方给的兜底值（通常是远端或定义里的显示名）。
 *
 * 数据通道：`lib/i18n/dictionaries` 的词条 → 本模块 → 设置面板、模型选择器、连接卡片。
 * 边界：只做 id → 词条 key 的映射与本地化，不含业务判断；id 不在表里时一律回退到调用方传入的
 * fallback，不猜文案、也不做模糊匹配。
 * 不变量：映射表的键是稳定的 id（providerId、modelName、kind、输入 key），不是显示名；新增
 * provider 或模型时要补表，并按需同步三语言词条——`dictionaries.test.ts` 会比对键集合。
 */
import type { Dict } from "../../lib/i18n/dictionaries";

/** providerId → 描述词条；未知 provider 由调用方决定回退到什么。 */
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
  "generic-transcription": "providerDesc_generic_transcription",
  "seedance-volcengine": "providerDesc_seedance_volcengine",
  "hailuo-minimax": "providerDesc_hailuo_minimax",
  vidu: "providerDesc_vidu",
  kling: "providerDesc_kling",
  "wan-dashscope": "providerDesc_wan_dashscope",
};

/** modelName → 展示名词条；键是模型 id，不是名字。 */
const MODEL_NAME_KEYS: Record<string, keyof Dict> = {
  custom: "modelLabel_custom",
  "local-model": "modelLabel_local",
  "comfyui-image": "modelLabel_comfy_image",
  "comfyui-video": "modelLabel_comfy_video",
  // ComfyUI 图片「模型族」选项的裸族名（族选档 D-004）；不是 provider 定义里的模型 id。
  "comfyui-studio-image": "modelLabel_comfy_studio_image",
  default: "modelLabel_default_image",
  "first-frame-default": "modelLabel_first_frame_video",
  "seedance-2-0": "modelLabel_seedance_compatible",
  "wan-2-6-i2v": "modelLabel_wan_single_image",
  "default-tts": "modelLabel_default_tts",
  // H3 的原生音视频模式（FL2VA / Ref2VA）。
  h3_fl2va: "h3ModeFl2va",
  h3_ref2va: "h3ModeRef2va",
  // Seedance 2.5 的四种模式。
  seedance_text: "seedanceModeText",
  seedance_reference: "seedanceModeReference",
  seedance_edit: "seedanceModeEdit",
  seedance_extend: "seedanceModeExtend",
};

/** 模型类别 → 标签词条；未知类别原样回显 kind。 */
const MODEL_KIND_KEYS: Record<string, keyof Dict> = {
  text: "modelKindText",
  image: "modelKindImage",
  video: "modelKindVideo",
  tts: "modelKindTts",
  transcription: "modelKindTranscription",
  native_av: "modelKindNativeAv",
};

/** provider 描述；不在表里就返回 `fallback`（一般是定义里的描述）。 */
export function providerDescription(providerId: string, fallback: string, t: Dict): string {
  const key = PROVIDER_DESCRIPTION_KEYS[providerId];
  return key ? t[key] : fallback;
}

/** 输入项标签：baseUrl / apiKey 有固定词条，其余用定义给的 `fallback`。 */
export function providerInputLabel(inputKey: string, fallback: string, t: Dict): string {
  if (inputKey === "apiKey") return t.inputApiKey;
  if (inputKey === "baseUrl") return t.inputBaseUrl;
  return fallback;
}

/** 输入项占位符：已存值加「已设置」后缀，其余用标签本身。 */
export function providerInputPlaceholder(
  inputKey: string,
  fallback: string,
  isSet: boolean,
  t: Dict,
): string {
  const label = providerInputLabel(inputKey, fallback, t);
  return isSet ? `${label}${t.inputSetSuffix}` : label;
}

/** 类别标签；未知类别原样返回 kind，便于发现漏配的映射。 */
export function modelKindLabel(kind: string, t: Dict): string {
  const key = MODEL_KIND_KEYS[kind];
  return key ? t[key] : kind;
}

/**
 * 模型展示名；不在表里就返回 `fallback`（一般是接口给的显示名或模型 id）。
 *
 * 识别模型的 id 也叫 `default`，与图片默认模型同名，所以识别类别必须带上 `kind` 才能取到自己的词条。
 */
export function modelDisplayName(
  modelName: string,
  fallback: string,
  t: Dict,
  kind?: string,
): string {
  if (kind === "transcription" && modelName === "default")
    return t.modelLabel_default_transcription;
  const key = MODEL_NAME_KEYS[modelName];
  return key ? t[key] : fallback;
}
