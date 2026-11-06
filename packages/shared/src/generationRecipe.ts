/** 固定一次生成的输入版本、执行控制和输出规格，供提交与重试复用。 */
import { z } from "zod";
import { canonicalJsonStringify } from "./canonicalJson.js";
import { ModelParameterValuesSchema } from "./modelParameters.js";
import { defaultStableHash } from "./productionMedia.js";

const NonEmptyTextSchema = z.string().trim().min(1);
const MediaVersionIdSchema = NonEmptyTextSchema.max(128);

/** 配方输出的模态；由该字段选择互斥的 image/video 输出结构。 */
export const GenerationModalitySchema = z.enum(["image", "video"]);
/** 控制解析器选择互斥图像或视频输出字段的联合类型。 */
export type GenerationModality = z.infer<typeof GenerationModalitySchema>;

/** 创建入口支持的生成模式；与 provider 专属子模式分开表达。 */
export const CreationGenerationModeSchema = z.enum([
  "text",
  "first",
  "last",
  "first_last",
  "reference",
  "edit",
  "extend",
  "regenerate",
]);
/** 提交接口接受的请求模式类型，不含部署专用子模式。 */
export type CreationGenerationMode = z.infer<typeof CreationGenerationModeSchema>;

/** 素材在配方中的语义用途，用于能力校验而非文件格式判断。 */
export const GenerationInputRoleSchema = z.enum([
  "first_frame",
  "last_frame",
  "reference_image",
  "reference_video",
  "reference_audio",
  "edit_target",
]);
/** 能力配置据此匹配各输入项的角色类型。 */
export type GenerationInputRole = z.infer<typeof GenerationInputRoleSchema>;

const GenerationRecipeInputSchema = z
  .object({
    mediaVersionId: MediaVersionIdSchema,
    role: GenerationInputRoleSchema,
    /** 输入的稳定顺序号；配方内不允许重复。 */
    ordinal: z.number().int().nonnegative(),
    /** 面向人的素材说明，不参与素材身份判重。 */
    label: z.string().trim().min(1).max(160).optional(),
    /** 提交时冻结的素材指纹，防止重试时悄悄换用新版本内容。 */
    frozenHash: NonEmptyTextSchema.max(128),
    /** 限制素材可见范围的来源作用域，供执行层做授权校验。 */
    sourceScopeId: NonEmptyTextSchema.max(128).optional(),
  })
  .strict();
/** 已固定媒体版本及其角色、顺序和内容指纹的输入项。 */
export type GenerationRecipeInput = z.infer<typeof GenerationRecipeInputSchema>;

const ImageGenerationOutputSchema = z
  .object({
    /** 单次请求生成的图片张数。 */
    count: z.number().int().min(1).max(8),
    aspect: NonEmptyTextSchema.max(32),
    resolution: NonEmptyTextSchema.max(32),
    format: z.enum(["png", "jpeg", "webp"]),
  })
  .strict();

/** 视频输出帧率策略；provider_native 保留模型原生帧率。 */
const VideoFrameRatePolicySchema = z.enum(["provider_native", "24fps"]);
/** 视频是否要求模型原生输出音轨。 */
const VideoAudioIntentSchema = z.enum(["silent", "native"]);

export const VideoGenerationOutputSchema = z
  .object({
    /** 请求目标视频时长，单位为整数秒。 */
    durationSec: z.number().int().min(1).max(300),
    aspect: z.union([NonEmptyTextSchema.max(32), z.literal("adaptive")]),
    resolution: NonEmptyTextSchema.max(32),
    frameRatePolicy: VideoFrameRatePolicySchema,
    audioIntent: VideoAudioIntentSchema,
    format: z.enum(["mp4", "webm", "mov"]),
    /**
     * 一次请求生成的视频条数（对应规格弹层的「选择生成数量」）。可选：旧配方没有该字段，按 1 条解释；
     * 每条视频是独立派发的远端作业，落库为同 attempt 下的多个输出槽位。
     */
    count: z.number().int().min(1).max(4).optional(),
  })
  .strict();

const GenerationRecipeControlsSchema = z
  .object({
    /** 冻结的采样种子；省略时由提交方决定是否生成并保存。 */
    seed: z.number().int().min(0).max(4_294_967_295).optional(),
    /** 是否允许 provider 改写或扩展提示词。 */
    promptEnhancement: z.boolean(),
    /** 是否要求 provider 加水印。 */
    watermark: z.boolean().optional(),
    /** 是否允许成本优先的生成路径。 */
    economyMode: z.boolean().optional(),
    /** 视频多帧参考把图片按 ordinal 顺序作为连续画面；缺省沿用通用全能参考。 */
    videoReferenceStrategy: z.literal("smart_multi_frame").optional(),
  })
  .strict();

/** 目标选择策略；pinned 必须明确 provider 和模型，auto 交给排序器选择。 */
const GenerationRecipeSelectionSchema = z.discriminatedUnion("policy", [
  z
    .object({
      policy: z.literal("auto"),
    })
    .strict(),
  z
    .object({
      policy: z.literal("pinned"),
      providerId: NonEmptyTextSchema.max(128),
      modelName: NonEmptyTextSchema.max(256),
    })
    .strict(),
]);

const RecipeCommonShape = {
  mode: CreationGenerationModeSchema,
  prompt: z
    .object({
      text: z.string().trim().max(20_000),
      negative: z.string().trim().max(10_000).optional(),
    })
    .strict(),
  inputs: z.array(GenerationRecipeInputSchema).max(32),
  controls: GenerationRecipeControlsSchema,
  selection: GenerationRecipeSelectionSchema,
  /** 用户显式设置的模型专属参数；只存被改动的键，未设置的由 provider 用自己的默认。 */
  // 延迟取值：`modelParameters.ts` 反向引用本文件的模式枚举，直接引用会在加载顺序下得到 undefined。
  modelParameters: z.lazy(() => ModelParameterValuesSchema).optional(),
};

const ImageGenerationRecipeSchema = z
  .object({
    modality: z.literal("image"),
    ...RecipeCommonShape,
    output: z.object({ image: ImageGenerationOutputSchema }).strict(),
  })
  .strict();

const VideoGenerationRecipeSchema = z
  .object({
    modality: z.literal("video"),
    ...RecipeCommonShape,
    output: z.object({ video: VideoGenerationOutputSchema }).strict(),
  })
  .strict();

const StructurallyValidGenerationRecipeSchema = z.discriminatedUnion("modality", [
  ImageGenerationRecipeSchema,
  VideoGenerationRecipeSchema,
]);

/** 校验配方结构及输入角色与模式、模态之间的约束。 */
export const GenerationRecipeSchema = StructurallyValidGenerationRecipeSchema.superRefine(
  (recipe, context) => {
    const ordinals = new Set<number>();
    const identities = new Set<string>();
    for (const [index, input] of recipe.inputs.entries()) {
      if (ordinals.has(input.ordinal)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["inputs", index, "ordinal"],
          message: "generation_input_ordinal_duplicate",
        });
      }
      ordinals.add(input.ordinal);
      const identity = `${input.mediaVersionId}:${input.role}`;
      if (identities.has(identity)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["inputs", index],
          message: "generation_input_role_duplicate",
        });
      }
      identities.add(identity);
      if (
        recipe.modality === "image" &&
        ["first_frame", "last_frame", "reference_video", "reference_audio"].includes(input.role)
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["inputs", index, "role"],
          message: "generation_input_role_modality_mismatch",
        });
      }
    }

    const roles = new Set(recipe.inputs.map((input) => input.role));
    const requireRole = (role: GenerationInputRole, message: string) => {
      if (!roles.has(role)) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ["inputs"], message });
      }
    };
    if (recipe.mode === "first") requireRole("first_frame", "generation_first_frame_required");
    if (recipe.mode === "last") requireRole("last_frame", "generation_last_frame_required");
    if (recipe.mode === "first_last") {
      requireRole("first_frame", "generation_first_frame_required");
      requireRole("last_frame", "generation_last_frame_required");
    }
    if (
      recipe.mode === "reference" &&
      !recipe.inputs.some((input) => input.role.startsWith("reference_"))
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["inputs"],
        message: "generation_reference_required",
      });
    }
    if (recipe.controls.videoReferenceStrategy === "smart_multi_frame") {
      if (recipe.modality !== "video" || recipe.mode !== "reference") {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["controls", "videoReferenceStrategy"],
          message: "generation_smart_multi_frame_route_mismatch",
        });
      }
      const imageReferences = recipe.inputs.filter((input) => input.role === "reference_image");
      for (const [index, input] of recipe.inputs.entries()) {
        if (input.role !== "reference_image") {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["inputs", index, "role"],
            message: "generation_smart_multi_frame_requires_images",
          });
        }
      }
      if (imageReferences.length < 2) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["controls", "videoReferenceStrategy"],
          message: "generation_smart_multi_frame_requires_two_images",
        });
      }
    }
    if (["edit", "regenerate"].includes(recipe.mode)) {
      requireRole("edit_target", "generation_edit_target_required");
    }
    if (recipe.mode === "extend" && !roles.has("edit_target") && !roles.has("reference_video")) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["inputs"],
        message: "generation_extend_source_required",
      });
    }
    // 自动选择时目标模型未定，参数无从解释；空对象由规范化删除，不在这里拒绝。
    if (
      recipe.modelParameters &&
      Object.keys(recipe.modelParameters).length > 0 &&
      recipe.selection.policy !== "pinned"
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["modelParameters"],
        message: "model_parameters_require_pinned_model",
      });
    }
    if (recipe.prompt.text.length === 0 && recipe.inputs.length === 0) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["prompt", "text"],
        message: "generation_prompt_or_input_required",
      });
    }
  },
);
/** 可重放的一次生成定义，包含固定输入、执行控制和目标输出。 */
export type GenerationRecipe = z.infer<typeof GenerationRecipeSchema>;

/** 校验并规范输入顺序；保留声明的 ordinal，确保同一配方可稳定序列化。 */
export function normalizeGenerationRecipe(input: unknown): GenerationRecipe {
  const { modelParameters, ...recipe } = GenerationRecipeSchema.parse(input);
  return {
    ...recipe,
    // 空对象与「未设置」等价：删掉键，旧配方与冻结请求的指纹不变。
    ...(modelParameters && Object.keys(modelParameters).length > 0 ? { modelParameters } : {}),
    inputs: [...recipe.inputs].sort(
      (left, right) =>
        left.ordinal - right.ordinal ||
        left.role.localeCompare(right.role) ||
        left.mediaVersionId.localeCompare(right.mediaVersionId),
    ),
  };
}

/** 生成与输入排列无关的规范 JSON，供指纹计算和变更比较使用。 */
export function canonicalGenerationRecipe(input: unknown): string {
  return canonicalJsonStringify(normalizeGenerationRecipe(input));
}

/** 计算进程内确定性指纹；持久化层可注入 SHA-256 实现。 */
export function generationRecipeFingerprint(
  input: unknown,
  hash: (canonical: string) => string = defaultStableHash,
): string {
  return hash(canonicalGenerationRecipe(input));
}
