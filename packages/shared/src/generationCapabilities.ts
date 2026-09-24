import { z } from "zod";
import {
  type CreationGenerationMode,
  GenerationInputRoleSchema,
  type GenerationRecipe,
  GenerationRecipeSchema,
} from "./generationRecipe.js";

const NonEmptyTextSchema = z.string().trim().min(1);

export const GenerationAudioOutputPolicySchema = z.enum(["none", "optional", "always"]);
export type GenerationAudioOutputPolicy = z.infer<typeof GenerationAudioOutputPolicySchema>;

export const GenerationAspectPolicySchema = z
  .object({
    // "adaptive_or_fixed" expresses the D-018 reference-mode contract: the
    // official endpoint accepts either 'adaptive' or one of `values`.
    kind: z.enum(["fixed", "adaptive", "input_derived", "adaptive_or_fixed"]),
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

export const GenerationInputRoleCapabilitySchema = z
  .object({
    role: GenerationInputRoleSchema,
    min: z.number().int().nonnegative().default(0),
    max: z.number().int().nonnegative(),
    maxDurationSec: z.number().positive().optional(),
  })
  .strict()
  .refine((capability) => capability.min <= capability.max, {
    path: ["max"],
    message: "input_role_min_exceeds_max",
  });

export const GenerationResolutionDurationSchema = z
  .object({
    resolution: NonEmptyTextSchema.max(32),
    durationsSec: z.array(z.number().int().positive()).min(1),
  })
  .strict();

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
    endpoint: NonEmptyTextSchema.max(256),
    inputs: z.array(GenerationInputRoleCapabilitySchema),
    maxMixedInputs: z.number().int().nonnegative(),
    maxVideoInputDurationSec: z.number().positive().optional(),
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
export type GenerationCapabilityProfile = z.infer<typeof GenerationCapabilityProfileSchema>;

export const GenerationInputFactSchema = z
  .object({
    mediaVersionId: NonEmptyTextSchema.max(128),
    durationSec: z.number().nonnegative().optional(),
  })
  .strict();
export type GenerationInputFact = z.infer<typeof GenerationInputFactSchema>;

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
  "duration_unsupported",
  "audio_output_unsupported",
  "frame_rate_unsupported",
  "economy_mode_unsupported",
]);
export type GenerationCapabilityConflictCode = z.infer<
  typeof GenerationCapabilityConflictCodeSchema
>;

export type GenerationCapabilityConflict = {
  code: GenerationCapabilityConflictCode;
  path: readonly (string | number)[];
  messageKey: string;
  actual?: string | number;
  allowed?: readonly (string | number)[];
};

function conflict(
  code: GenerationCapabilityConflictCode,
  path: readonly (string | number)[],
  details: Pick<GenerationCapabilityConflict, "actual" | "allowed"> = {},
): GenerationCapabilityConflict {
  return { code, path, messageKey: `generation.capability.${code}`, ...details };
}

export function findGenerationModeCapability(
  profile: GenerationCapabilityProfile,
  mode: CreationGenerationMode,
) {
  return profile.modes.find((capability) => capability.mode === mode) ?? null;
}

export function validateGenerationRecipeCapability(input: {
  recipe: GenerationRecipe;
  profile: GenerationCapabilityProfile;
  inputFacts?: readonly GenerationInputFact[];
}): GenerationCapabilityConflict[] {
  const recipe = GenerationRecipeSchema.parse(input.recipe);
  const profile = GenerationCapabilityProfileSchema.parse(input.profile);
  if (recipe.modality !== profile.modality) {
    return [
      conflict("modality_unsupported", ["modality"], {
        actual: recipe.modality,
        allowed: [profile.modality],
      }),
    ];
  }
  const mode = findGenerationModeCapability(profile, recipe.mode);
  if (!mode) {
    return [
      conflict("mode_unsupported", ["mode"], {
        actual: recipe.mode,
        allowed: profile.modes.map((entry) => entry.mode),
      }),
    ];
  }

  const conflicts: GenerationCapabilityConflict[] = [];
  const counts = new Map<string, number>();
  for (const recipeInput of recipe.inputs) {
    counts.set(recipeInput.role, (counts.get(recipeInput.role) ?? 0) + 1);
    if (!mode.inputs.some((entry) => entry.role === recipeInput.role)) {
      conflicts.push(
        conflict("input_role_unsupported", ["inputs", recipeInput.ordinal, "role"], {
          actual: recipeInput.role,
          allowed: mode.inputs.map((entry) => entry.role),
        }),
      );
    }
  }
  for (const role of mode.inputs) {
    const count = counts.get(role.role) ?? 0;
    if (count < role.min) {
      conflicts.push(
        conflict("input_role_below_min", ["inputs"], { actual: count, allowed: [role.min] }),
      );
    }
    if (count > role.max) {
      conflicts.push(
        conflict("input_role_above_max", ["inputs"], { actual: count, allowed: [role.max] }),
      );
    }
  }
  if (recipe.inputs.length > mode.maxMixedInputs) {
    conflicts.push(
      conflict("mixed_input_limit_exceeded", ["inputs"], {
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
      conflict("video_input_duration_exceeded", ["inputs"], {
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
      conflict("audio_input_duration_exceeded", ["inputs"], {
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
        conflict("aspect_unsupported", ["output", "video", "aspect"], {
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
        conflict("resolution_unsupported", ["output", "video", "resolution"], {
          actual: output.resolution,
          allowed: mode.resolutionDurations.map((entry) => entry.resolution),
        }),
      );
    } else if (!resolution.durationsSec.includes(output.durationSec)) {
      conflicts.push(
        conflict("duration_unsupported", ["output", "video", "durationSec"], {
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
        conflict("audio_output_unsupported", ["output", "video", "audioIntent"], {
          actual: output.audioIntent,
          allowed:
            mode.audioOutput === "none"
              ? ["silent"]
              : mode.audioOutput === "always"
                ? ["native"]
                : [],
        }),
      );
    }
    if (!mode.frameRatePolicies.includes(output.frameRatePolicy)) {
      conflicts.push(
        conflict("frame_rate_unsupported", ["output", "video", "frameRatePolicy"], {
          actual: output.frameRatePolicy,
          allowed: mode.frameRatePolicies,
        }),
      );
    }
  }
  if (recipe.modality === "image") {
    // Image profiles declare their aspect/resolution tiers like video does;
    // a legacy profile that still uses the adaptive/"auto" placeholder keeps
    // accepting any value (it never constrained image output).
    const output = recipe.output.image;
    if (
      (mode.aspect.kind === "fixed" && !mode.aspect.values.includes(output.aspect)) ||
      (mode.aspect.kind === "adaptive_or_fixed" &&
        output.aspect !== "adaptive" &&
        !mode.aspect.values.includes(output.aspect))
    ) {
      conflicts.push(
        conflict("aspect_unsupported", ["output", "image", "aspect"], {
          actual: output.aspect,
          allowed:
            mode.aspect.kind === "fixed" ? mode.aspect.values : ["adaptive", ...mode.aspect.values],
        }),
      );
    }
    const resolutions = mode.resolutionDurations.map((entry) => entry.resolution);
    if (!resolutions.includes("auto") && !resolutions.includes(output.resolution)) {
      conflicts.push(
        conflict("resolution_unsupported", ["output", "image", "resolution"], {
          actual: output.resolution,
          allowed: resolutions,
        }),
      );
    }
  }
  if (recipe.controls.economyMode && !mode.economyMode) {
    conflicts.push(conflict("economy_mode_unsupported", ["controls", "economyMode"]));
  }
  return conflicts;
}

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
