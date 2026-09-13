import type { GenerationRecipe } from "@markartland/shared";
import type { GenerationProviderAvailabilityInput } from "../../profileResolver.js";
import type { VideoJobParams } from "../../vendorVideo.js";

/*
 * T-E07-F02-041 共享契约 fixtures（D-018/D-019/D-020/D-021/D-025）。
 *
 * 统一矩阵的 recipe / availability / golden wire body 工厂：generationContractMatrix
 * 的每一行都从本文件取料，保证「同一 fixture 下合法与非法组合互为镜像」——
 * 正反断言之间唯一的差异就是被测的那一个维度。
 */

export const PROMPT = "黄昏时分的城市天际线延时摄影";

export const HAILUO_PROVIDER_ID = "hailuo-minimax";
export const VIDU_PROVIDER_ID = "vidu";
export const SEEDANCE_PROVIDER_ID = "seedance-volcengine";

export const H3_MODEL = "MiniMax-H3";
export const H3_MAX_MODEL = "MiniMax-H3-Max";
export const VIDU_Q3_PRO_MODEL = "viduq3-pro";
export const SEEDANCE_2_0_MODEL = "doubao-seedance-2-0-260128";
export const SEEDANCE_2_5_MODEL = "doubao-seedance-2-5-260628";

// ---------------------------------------------------------------------------
// availability 工厂（分数显式给定，排序确定性不依赖 localeCompare 兜底）
// ---------------------------------------------------------------------------

export function connected(providerId: string): GenerationProviderAvailabilityInput {
  return { providerId, state: "connected" as const };
}

export function unavailable(providerId: string): GenerationProviderAvailabilityInput {
  return { providerId, state: "unavailable" as const };
}

/** 三 provider 全连接：MiniMax 分数最高（H3 优先），Seedance 次之，Vidu 最低。 */
export function allConnectedAvailability(): GenerationProviderAvailabilityInput[] {
  return [
    { providerId: HAILUO_PROVIDER_ID, state: "connected", qualityScore: 0.9 },
    { providerId: SEEDANCE_PROVIDER_ID, state: "connected", qualityScore: 0.7 },
    { providerId: VIDU_PROVIDER_ID, state: "connected", qualityScore: 0.5 },
  ];
}

// ---------------------------------------------------------------------------
// GenerationRecipe 工厂（resolveGenerationProfile 的固定 fixture）
// ---------------------------------------------------------------------------

export type RecipeInputRole =
  | "first_frame"
  | "last_frame"
  | "reference_image"
  | "reference_video"
  | "reference_audio";

export interface RecipeInputSpec {
  role: RecipeInputRole;
  ordinal: number;
}

export function recipeInputs(specs: RecipeInputSpec[]) {
  return specs.map((spec) => ({
    mediaVersionId: `mdv_${spec.role}_${spec.ordinal}`,
    role: spec.role,
    ordinal: spec.ordinal,
    frozenHash: `frozen-${spec.role}-${spec.ordinal}`,
  }));
}

export interface VideoRecipeOverrides {
  durationSec?: number;
  resolution?: string;
  aspect?: string;
  audioIntent?: "silent" | "native";
  prompt?: string;
  inputs?: ReturnType<typeof recipeInputs>;
  pinnedProviderId?: string;
  pinnedModelName?: string;
}

export function videoRecipe(overrides: VideoRecipeOverrides = {}): GenerationRecipe {
  const selection =
    overrides.pinnedProviderId && overrides.pinnedModelName
      ? {
          policy: "pinned" as const,
          providerId: overrides.pinnedProviderId,
          modelName: overrides.pinnedModelName,
        }
      : { policy: "auto" as const };
  return {
    modality: "video",
    mode: modeForInputs(overrides.inputs ?? []),
    prompt: { text: overrides.prompt ?? PROMPT },
    inputs: overrides.inputs ?? [],
    output: {
      video: {
        durationSec: overrides.durationSec ?? 8,
        aspect: overrides.aspect ?? "16:9",
        resolution: overrides.resolution ?? "768P",
        frameRatePolicy: "provider_native",
        audioIntent: overrides.audioIntent ?? "native",
        format: "mp4",
      },
    },
    controls: { promptEnhancement: false },
    selection,
  };
}

function modeForInputs(inputs: ReturnType<typeof recipeInputs>): GenerationRecipe["mode"] {
  const roles = new Set(inputs.map((input) => input.role));
  if (roles.has("first_frame") && roles.has("last_frame")) return "first_last";
  if (roles.has("first_frame")) return "first";
  if (roles.has("last_frame")) return "last";
  if ([...roles].some((role) => role.startsWith("reference_"))) return "reference";
  return "text";
}

/** Ref2VA 组合：i 张图 + v 段视频 + a 段音频，ordinals 连续（用于 12/13 边界）。 */
export function ref2vaInputs(images: number, videos: number, audios: number) {
  const specs: RecipeInputSpec[] = [];
  let ordinal = 0;
  for (let index = 0; index < images; index++) {
    specs.push({ role: "reference_image", ordinal: ordinal++ });
  }
  for (let index = 0; index < videos; index++) {
    specs.push({ role: "reference_video", ordinal: ordinal++ });
  }
  for (let index = 0; index < audios; index++) {
    specs.push({ role: "reference_audio", ordinal: ordinal++ });
  }
  return recipeInputs(specs);
}

/** FL2VA 帧 + Ref2VA 参考的混合（结构性互斥的反例）。 */
export function fl2vaRef2vaMixedInputs() {
  return recipeInputs([
    { role: "first_frame", ordinal: 0 },
    { role: "last_frame", ordinal: 1 },
    { role: "reference_image", ordinal: 2 },
  ]);
}

// ---------------------------------------------------------------------------
// VideoJobParams 基座（wire 层 golden 的输入侧）
// ---------------------------------------------------------------------------

export const MEDIA_REFS = {
  subjectImage: "https://media.test/subject.png",
  styleImage: "https://media.test/style.png",
  motionVideo: "https://media.test/motion.mp4",
  voiceAudio: "https://media.test/voice.wav",
  firstFrame: "https://media.test/first.png",
  lastFrame: "https://media.test/last.png",
} as const;

export function hailuoParams(overrides: Partial<VideoJobParams> = {}): VideoJobParams {
  return {
    modelName: H3_MODEL,
    prompt: PROMPT,
    durationSec: 4,
    resolution: "768P",
    aspect: "16:9",
    generateAudio: true, // H3 输出音频恒开：body 永不含 generate_audio 字段
    requestKey: "req-h3-matrix",
    ...overrides,
  };
}

export function viduParams(overrides: Partial<VideoJobParams> = {}): VideoJobParams {
  return {
    modelName: VIDU_Q3_PRO_MODEL,
    prompt: PROMPT,
    durationSec: 8,
    resolution: "720p",
    aspect: "16:9",
    generateAudio: false,
    requestKey: "req-vidu-matrix",
    ...overrides,
  };
}

export function seedanceParams(overrides: Partial<VideoJobParams> = {}): VideoJobParams {
  return {
    modelName: SEEDANCE_2_5_MODEL,
    prompt: PROMPT,
    durationSec: 8,
    resolution: "720p",
    aspect: "16:9",
    generateAudio: true,
    requestKey: "req-seedance-matrix",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// golden wire bodies（与 build*Body 输出逐字段对齐）
// ---------------------------------------------------------------------------

/** MiniMax V2 text golden：content[] 只有 text，无 generate_audio 字段（D-018）。 */
export function goldenHailuoV2TextBody(): Record<string, unknown> {
  return {
    model: H3_MODEL,
    content: [{ type: "text", text: PROMPT }],
    duration: 4,
    resolution: "768P",
    ratio: "16:9",
  };
}

/** MiniMax V2 Ref2VA golden：text → image_url(×2) → video_url → audio_url 顺序。 */
export function goldenHailuoV2ReferenceBody(): Record<string, unknown> {
  return {
    model: H3_MODEL,
    content: [
      { type: "text", text: PROMPT },
      { type: "image_url", image_url: { url: MEDIA_REFS.subjectImage }, role: "subject" },
      { type: "image_url", image_url: { url: MEDIA_REFS.styleImage }, role: "style" },
      { type: "video_url", video_url: { url: MEDIA_REFS.motionVideo }, role: "motion" },
      { type: "audio_url", audio_url: { url: MEDIA_REFS.voiceAudio }, role: "dialogue" },
    ],
    duration: 8,
    resolution: "768P",
    ratio: "16:9",
  };
}

/** Seedance reference golden：omni_reference_task_type + 三种 role + generate_audio。 */
export function goldenSeedanceReferenceBody(): Record<string, unknown> {
  return {
    model: SEEDANCE_2_5_MODEL,
    content: [
      { type: "text", text: PROMPT },
      { type: "image_url", image_url: { url: MEDIA_REFS.subjectImage }, role: "subject" },
      { type: "video_url", video_url: { url: MEDIA_REFS.motionVideo }, role: "motion" },
      { type: "audio_url", audio_url: { url: MEDIA_REFS.voiceAudio }, role: "dialogue" },
    ],
    omni_reference_task_type: "reference",
    ratio: "16:9",
    duration: 8,
    resolution: "720p",
    generate_audio: true,
    output_format: "mp4",
  };
}

/** Vidu 四端点 golden：mode → path，text golden body 其余端点断言关键字段。 */
export function viduEndpointGolden(): Array<{ mode: string; path: string; extra: string[] }> {
  return [
    { mode: "text", path: "/text2video", extra: [] },
    { mode: "first", path: "/img2video", extra: ["images"] },
    { mode: "first_last", path: "/start-end2video", extra: ["images"] },
    { mode: "reference", path: "/reference2video", extra: ["references"] },
  ];
}

/** Vidu text 端点 golden body（无 seed/audio/off_peak 直通字段）。 */
export function goldenViduTextBody(): Record<string, unknown> {
  return {
    model: VIDU_Q3_PRO_MODEL,
    prompt: PROMPT,
    duration: 8,
    resolution: "720p",
    aspect_ratio: "16:9",
  };
}

/** Vidu reference 端点 golden：references 携带 role，images 键绝不出现。 */
export function goldenViduReferenceBody(): Record<string, unknown> {
  return {
    model: VIDU_Q3_PRO_MODEL,
    prompt: PROMPT,
    duration: 8,
    resolution: "720p",
    aspect_ratio: "16:9",
    references: [
      { url: MEDIA_REFS.subjectImage, role: "identity" },
      { url: MEDIA_REFS.styleImage, role: "style" },
    ],
  };
}
