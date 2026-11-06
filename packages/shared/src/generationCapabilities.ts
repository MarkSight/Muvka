/** 声明模型可执行的生成模式，并校验配方是否符合其能力边界。 */
import { z } from "zod";
import {
  type CreationGenerationMode,
  GenerationInputRoleSchema,
  type GenerationRecipe,
  GenerationRecipeSchema,
} from "./generationRecipe.js";

const NonEmptyTextSchema = z.string().trim().min(1);

/** 模型对原生音频输出的承诺；optional 与 none 的区别用于拒绝无声配置。 */
const GenerationAudioOutputPolicySchema = z.enum(["none", "optional", "always"]);
/** 模型声明的音频输出策略。 */
export type GenerationAudioOutputPolicy = z.infer<typeof GenerationAudioOutputPolicySchema>;

/** 模型接受的画幅边界，区分固定值、自适应和从输入推导。 */
export const GenerationAspectPolicySchema = z
  .object({
    /** 画幅策略类型；values 只用于固定画幅和自适应或固定二选一。 */
    // 参考模式允许自适应画幅或 values 中的固定画幅，需保留该双态契约。
    kind: z.enum(["fixed", "adaptive", "input_derived", "adaptive_or_fixed"]),
    /** 允许的固定画幅；adaptive 和 input_derived 必须为空。 */
    values: z.array(NonEmptyTextSchema.max(32)).default([]),
  })
  .strict()
  .superRefine((policy, context) => {
    if (policy.kind === "fixed" && policy.values.length === 0) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["values"],
        message: "fixed_aspect_empty",
      });
    }
    if (
      (policy.kind === "adaptive" || policy.kind === "input_derived") &&
      policy.values.length > 0
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["values"],
        message: "non_fixed_aspect_has_values",
      });
    }
  });

/** 单种素材角色的数量与时长限制；min 和 max 共同描述必需性及容量。 */
const GenerationInputRoleCapabilitySchema = z
  .object({
    role: GenerationInputRoleSchema,
    /** 至少需要的素材数；默认 0 表示该角色可以省略。 */
    min: z.number().int().nonnegative().default(0),
    /** endpoint 接受的该角色素材数上限。 */
    max: z.number().int().nonnegative(),
    /** 该角色可接受的单项时长上限，单位为秒。 */
    maxDurationSec: z.number().positive().optional(),
  })
  .strict()
  .refine((capability) => capability.min <= capability.max, {
    path: ["max"],
    message: "input_role_min_exceeds_max",
  });

const GenerationResolutionDurationSchema = z
  .object({
    resolution: NonEmptyTextSchema.max(32),
    /** 此分辨率允许的整数时长，单位为秒；请求须命中其中一项。 */
    durationsSec: z.array(z.number().int().positive()).min(1),
  })
  .strict();

/** 一个生成模式可用的 endpoint、输入和输出限制。 */
export const GenerationModeCapabilitySchema = z
  .object({
    mode: z.enum([
      "text",
      "first",
      "last",
      "first_last",
      "reference",
      "edit",
      "extend",
      "regenerate",
    ]),
    /** provider 用于执行该模式的 endpoint 标识。 */
    endpoint: NonEmptyTextSchema.max(256),
    /** 每个输入角色各自的数量和时长约束。 */
    inputs: z.array(GenerationInputRoleCapabilitySchema),
    /** 一次请求中所有角色输入合计的数量上限。 */
    maxMixedInputs: z.number().int().nonnegative(),
    /** reference_video 与 edit_target 的累计时长上限，单位为秒。 */
    maxVideoInputDurationSec: z.number().positive().optional(),
    /** reference_audio 的累计时长上限，单位为秒。 */
    maxAudioInputDurationSec: z.number().positive().optional(),
    aspect: GenerationAspectPolicySchema,
    resolutionDurations: z.array(GenerationResolutionDurationSchema).min(1),
    audioOutput: GenerationAudioOutputPolicySchema,
    frameRatePolicies: z.array(z.enum(["provider_native", "24fps"])).min(1),
    economyMode: z.boolean(),
  })
  .strict()
  .superRefine((capability, context) => {
    const roles = new Set<string>();
    for (const [index, input] of capability.inputs.entries()) {
      if (roles.has(input.role)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["inputs", index, "role"],
          message: "input_role_capability_duplicate",
        });
      }
      roles.add(input.role);
    }
    if (capability.inputs.reduce((sum, input) => sum + input.min, 0) > capability.maxMixedInputs) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["maxMixedInputs"],
        message: "required_inputs_exceed_mixed_limit",
      });
    }
    const resolutions = new Set<string>();
    for (const [index, entry] of capability.resolutionDurations.entries()) {
      if (resolutions.has(entry.resolution)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["resolutionDurations", index, "resolution"],
          message: "resolution_capability_duplicate",
        });
      }
      resolutions.add(entry.resolution);
    }
  });

/** 单个 provider 模型版本在指定通道上的完整能力快照。 */
export const GenerationCapabilityProfileSchema = z
  .object({
    providerId: NonEmptyTextSchema.max(128),
    modelName: NonEmptyTextSchema.max(256),
    profileVersion: NonEmptyTextSchema.max(128),
    modality: z.enum(["image", "video"]),
    channel: NonEmptyTextSchema.max(128),
    modes: z.array(GenerationModeCapabilitySchema).min(1),
    responseContract: NonEmptyTextSchema.max(128),
  })
  .strict()
  .superRefine((profile, context) => {
    const modes = new Set<string>();
    for (const [index, mode] of profile.modes.entries()) {
      if (modes.has(mode.mode)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["modes", index, "mode"],
          message: "generation_mode_capability_duplicate",
        });
      }
      modes.add(mode.mode);
    }
  });
/** 传入 profile resolver 与校验器的能力配置类型。 */
export type GenerationCapabilityProfile = z.infer<typeof GenerationCapabilityProfileSchema>;

/** 输入素材的已知时长；缺少时长时校验器不会臆测并拒绝输入。 */
const GenerationInputFactSchema = z
  .object({
    mediaVersionId: NonEmptyTextSchema.max(128),
    durationSec: z.number().nonnegative().optional(),
  })
  .strict();
/** 按媒体版本关联时长元数据；它不负责解析或验证媒体文件。 */
type GenerationInputFact = z.infer<typeof GenerationInputFactSchema>;

/** 能力校验返回的稳定冲突码，供界面翻译并定位到字段。 */
export const GenerationCapabilityConflictCodeSchema = z.enum([
  "modality_unsupported",
  "mode_unsupported",
  "input_role_unsupported",
  "input_role_below_min",
  "input_role_above_max",
  "mixed_input_limit_exceeded",
  "video_input_duration_exceeded",
  "audio_input_duration_exceeded",
  "aspect_unsupported",
  "resolution_unsupported",
  "output_count_exceeded",
  "duration_unsupported",
  "audio_output_unsupported",
  "frame_rate_unsupported",
  "economy_mode_unsupported",
  "model_parameter_unknown",
  "model_parameter_mode_unsupported",
  "model_parameter_invalid_value",
  "model_parameter_condition_unmet",
]);
/** 创作首页每次请求最多生成的输出数量；旧冻结配方仍由 recipe schema 读取。 */
export const CREATION_GENERATION_OUTPUT_COUNT_MAX = 4;
/** validator 返回并由界面翻译的冲突码联合。 */
type GenerationCapabilityConflictCode = z.infer<typeof GenerationCapabilityConflictCodeSchema>;

/** 一条能力冲突及其输入路径和实际/允许值，保持可序列化供 UI 展示。 */
export type GenerationCapabilityConflict = {
  code: GenerationCapabilityConflictCode;
  path: readonly (string | number)[];
  messageKey: string;
  actual?: string | number;
  allowed?: readonly (string | number)[];
};

/** 统一构造可定位、可翻译的能力冲突结果。 */
export function generationCapabilityConflict(
  code: GenerationCapabilityConflictCode,
  path: readonly (string | number)[],
  details: Pick<GenerationCapabilityConflict, "actual" | "allowed"> = {},
): GenerationCapabilityConflict {
  return { code, path, messageKey: `generation.capability.${code}`, ...details };
}

/** 按模式查找能力声明；未声明表示不支持，不作默认推断。 */
function findGenerationModeCapability(
  profile: GenerationCapabilityProfile,
  mode: CreationGenerationMode,
) {
  return profile.modes.find((capability) => capability.mode === mode) ?? null;
}

/** 对照模型能力校验配方；一次收集所有冲突，供调用方完整呈现。 */
export function validateGenerationRecipeCapability(input: {
  recipe: GenerationRecipe;
  profile: GenerationCapabilityProfile;
  inputFacts?: readonly GenerationInputFact[];
}): GenerationCapabilityConflict[] {
  const recipe = GenerationRecipeSchema.parse(input.recipe);
  const profile = GenerationCapabilityProfileSchema.parse(input.profile);
  if (recipe.modality !== profile.modality) {
    return [
      generationCapabilityConflict("modality_unsupported", ["modality"], {
        actual: recipe.modality,
        allowed: [profile.modality],
      }),
    ];
  }
  const mode = findGenerationModeCapability(profile, recipe.mode);
  if (!mode) {
    return [
      generationCapabilityConflict("mode_unsupported", ["mode"], {
        actual: recipe.mode,
        allowed: profile.modes.map((entry) => entry.mode),
      }),
    ];
  }

  const conflicts: GenerationCapabilityConflict[] = [];
  const outputCount =
    recipe.modality === "image" ? recipe.output.image.count : (recipe.output.video.count ?? 1);
  if (outputCount > CREATION_GENERATION_OUTPUT_COUNT_MAX) {
    conflicts.push(
      generationCapabilityConflict("output_count_exceeded", ["output", recipe.modality, "count"], {
        actual: outputCount,
        allowed: [CREATION_GENERATION_OUTPUT_COUNT_MAX],
      }),
    );
  }
  const counts = new Map<string, number>();
  for (const recipeInput of recipe.inputs) {
    counts.set(recipeInput.role, (counts.get(recipeInput.role) ?? 0) + 1);
    if (!mode.inputs.some((entry) => entry.role === recipeInput.role)) {
      conflicts.push(
        generationCapabilityConflict(
          "input_role_unsupported",
          ["inputs", recipeInput.ordinal, "role"],
          {
            actual: recipeInput.role,
            allowed: mode.inputs.map((entry) => entry.role),
          },
        ),
      );
    }
  }
  for (const role of mode.inputs) {
    const count = counts.get(role.role) ?? 0;
    if (count < role.min) {
      conflicts.push(
        generationCapabilityConflict("input_role_below_min", ["inputs"], {
          actual: count,
          allowed: [role.min],
        }),
      );
    }
    if (count > role.max) {
      conflicts.push(
        generationCapabilityConflict("input_role_above_max", ["inputs"], {
          actual: count,
          allowed: [role.max],
        }),
      );
    }
  }
  if (recipe.inputs.length > mode.maxMixedInputs) {
    conflicts.push(
      generationCapabilityConflict("mixed_input_limit_exceeded", ["inputs"], {
        actual: recipe.inputs.length,
        allowed: [mode.maxMixedInputs],
      }),
    );
  }

  const factByVersion = new Map(
    (input.inputFacts ?? []).map((fact) => [
      fact.mediaVersionId,
      GenerationInputFactSchema.parse(fact),
    ]),
  );
  const durationForRoles = (roles: readonly string[]) =>
    recipe.inputs
      .filter((entry) => roles.includes(entry.role))
      .reduce((sum, entry) => sum + (factByVersion.get(entry.mediaVersionId)?.durationSec ?? 0), 0);
  const videoInputDuration = durationForRoles(["reference_video", "edit_target"]);
  if (
    mode.maxVideoInputDurationSec !== undefined &&
    videoInputDuration > mode.maxVideoInputDurationSec
  ) {
    conflicts.push(
      generationCapabilityConflict("video_input_duration_exceeded", ["inputs"], {
        actual: videoInputDuration,
        allowed: [mode.maxVideoInputDurationSec],
      }),
    );
  }
  const audioInputDuration = durationForRoles(["reference_audio"]);
  if (
    mode.maxAudioInputDurationSec !== undefined &&
    audioInputDuration > mode.maxAudioInputDurationSec
  ) {
    conflicts.push(
      generationCapabilityConflict("audio_input_duration_exceeded", ["inputs"], {
        actual: audioInputDuration,
        allowed: [mode.maxAudioInputDurationSec],
      }),
    );
  }

  if (recipe.modality === "video") {
    const output = recipe.output.video;
    if (
      (mode.aspect.kind === "fixed" && !mode.aspect.values.includes(output.aspect)) ||
      (mode.aspect.kind === "adaptive" && output.aspect !== "adaptive") ||
      (mode.aspect.kind === "input_derived" && output.aspect !== "adaptive") ||
      (mode.aspect.kind === "adaptive_or_fixed" &&
        output.aspect !== "adaptive" &&
        !mode.aspect.values.includes(output.aspect))
    ) {
      conflicts.push(
        generationCapabilityConflict("aspect_unsupported", ["output", "video", "aspect"], {
          actual: output.aspect,
          allowed:
            mode.aspect.kind === "fixed"
              ? mode.aspect.values
              : mode.aspect.kind === "adaptive_or_fixed"
                ? ["adaptive", ...mode.aspect.values]
                : ["adaptive"],
        }),
      );
    }
    const resolution = mode.resolutionDurations.find(
      (entry) => entry.resolution === output.resolution,
    );
    if (!resolution) {
      conflicts.push(
        generationCapabilityConflict("resolution_unsupported", ["output", "video", "resolution"], {
          actual: output.resolution,
          allowed: mode.resolutionDurations.map((entry) => entry.resolution),
        }),
      );
    } else if (!resolution.durationsSec.includes(output.durationSec)) {
      conflicts.push(
        generationCapabilityConflict("duration_unsupported", ["output", "video", "durationSec"], {
          actual: output.durationSec,
          allowed: resolution.durationsSec,
        }),
      );
    }
    if (
      (mode.audioOutput === "none" && output.audioIntent !== "silent") ||
      (mode.audioOutput === "always" && output.audioIntent !== "native")
    ) {
      conflicts.push(
        generationCapabilityConflict(
          "audio_output_unsupported",
          ["output", "video", "audioIntent"],
          {
            actual: output.audioIntent,
            allowed:
              mode.audioOutput === "none"
                ? ["silent"]
                : mode.audioOutput === "always"
                  ? ["native"]
                  : [],
          },
        ),
      );
    }
    if (!mode.frameRatePolicies.includes(output.frameRatePolicy)) {
      conflicts.push(
        generationCapabilityConflict(
          "frame_rate_unsupported",
          ["output", "video", "frameRatePolicy"],
          {
            actual: output.frameRatePolicy,
            allowed: mode.frameRatePolicies,
          },
        ),
      );
    }
  }
  if (recipe.modality === "image") {
    // 新图像档案按视频档案限制画幅和分辨率；旧档案的 adaptive/auto 占位值不限制输出。
    const output = recipe.output.image;
    if (
      (mode.aspect.kind === "fixed" && !mode.aspect.values.includes(output.aspect)) ||
      (mode.aspect.kind === "adaptive_or_fixed" &&
        output.aspect !== "adaptive" &&
        !mode.aspect.values.includes(output.aspect))
    ) {
      conflicts.push(
        generationCapabilityConflict("aspect_unsupported", ["output", "image", "aspect"], {
          actual: output.aspect,
          allowed:
            mode.aspect.kind === "fixed" ? mode.aspect.values : ["adaptive", ...mode.aspect.values],
        }),
      );
    }
    const resolutions = mode.resolutionDurations.map((entry) => entry.resolution);
    if (!resolutions.includes("auto") && !resolutions.includes(output.resolution)) {
      conflicts.push(
        generationCapabilityConflict("resolution_unsupported", ["output", "image", "resolution"], {
          actual: output.resolution,
          allowed: resolutions,
        }),
      );
    }
  }
  if (recipe.controls.economyMode && !mode.economyMode) {
    conflicts.push(
      generationCapabilityConflict("economy_mode_unsupported", ["controls", "economyMode"]),
    );
  }
  return conflicts;
}

/** 投影 UI 所需能力字段，避免泄漏 endpoint 等执行细节。 */
export function projectGenerationCapabilityForUi(profile: GenerationCapabilityProfile) {
  const parsed = GenerationCapabilityProfileSchema.parse(profile);
  return {
    profileRef: `${parsed.providerId}:${parsed.modelName}:${parsed.profileVersion}`,
    providerId: parsed.providerId,
    modelName: parsed.modelName,
    modality: parsed.modality,
    modes: parsed.modes.map((mode) => ({
      mode: mode.mode,
      inputRoles: mode.inputs.map(({ role, min, max }) => ({ role, min, max })),
      maxMixedInputs: mode.maxMixedInputs,
      aspect: mode.aspect,
      resolutionDurations: mode.resolutionDurations,
      audioOutput: mode.audioOutput,
      frameRatePolicies: mode.frameRatePolicies,
      economyMode: mode.economyMode,
    })),
  };
}
