import {
  type GenerationCapabilityProfile,
  type GenerationRecipe,
  normalizeGenerationRecipe,
  validateGenerationRecipeCapability,
} from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { BUILTIN_PROVIDERS } from "../builtin.js";
import {
  SEEDANCE_2_0_GENERATION_PROFILE,
  SEEDANCE_2_0_MODEL,
  SEEDANCE_2_5_GENERATION_PROFILE,
  SEEDANCE_2_5_MODEL,
  SEEDANCE_ARK_CHANNEL,
  SEEDANCE_GENERATION_PROFILES,
  SEEDANCE_GENERATION_PROVIDER_ID,
  SEEDANCE_RETURN_LAST_FRAME_SUPPORT,
} from "../productionProfiles.js";

function videoRecipe(input: {
  mode: GenerationRecipe["mode"];
  resolution: string;
  durationSec: number;
  aspect: string;
  audioIntent?: "silent" | "native";
  inputs?: GenerationRecipe["inputs"];
}): GenerationRecipe {
  return normalizeGenerationRecipe({
    modality: "video",
    mode: input.mode,
    prompt: { text: "Neon signage flickering over a wet skyline" },
    inputs: input.inputs ?? [],
    output: {
      video: {
        durationSec: input.durationSec,
        aspect: input.aspect,
        resolution: input.resolution,
        frameRatePolicy: "provider_native",
        audioIntent: input.audioIntent ?? "native",
        format: "mp4",
      },
    },
    controls: { promptEnhancement: false },
    selection: { policy: "auto" },
  });
}

function frameInput(role: "first_frame" | "last_frame", ordinal = 0) {
  return { mediaVersionId: `mv-${role}-${ordinal}`, role, ordinal, frozenHash: `hash-${ordinal}` };
}

function referenceInput(
  role: "reference_image" | "reference_video" | "reference_audio",
  ordinal: number,
) {
  return { mediaVersionId: `mv-${role}-${ordinal}`, role, ordinal, frozenHash: `hash-${ordinal}` };
}

function editTargetInput(ordinal = 0) {
  return {
    mediaVersionId: `mv-edit_target-${ordinal}`,
    role: "edit_target" as const,
    ordinal,
    frozenHash: `hash-${ordinal}`,
  };
}

function durationRange(profile: GenerationCapabilityProfile): number[] {
  const durations = profile.modes[0]?.resolutionDurations[0]?.durationsSec ?? [];
  return [...durations];
}

describe("Seedance generation capability profiles (D-020)", () => {
  it("keeps 2.0 and 2.5 independent with their own duration boundaries (4–15s vs 4–30s)", () => {
    expect(SEEDANCE_2_0_GENERATION_PROFILE.modelName).toBe(SEEDANCE_2_0_MODEL);
    expect(SEEDANCE_2_5_GENERATION_PROFILE.modelName).toBe(SEEDANCE_2_5_MODEL);
    expect(SEEDANCE_2_0_GENERATION_PROFILE.modes.map((mode) => mode.mode)).toEqual([
      "text",
      "first",
      "first_last",
      "reference",
    ]);
    expect(SEEDANCE_2_5_GENERATION_PROFILE.modes.map((mode) => mode.mode)).toEqual([
      "text",
      "first",
      "first_last",
      "reference",
      "edit",
      "extend",
    ]);
    expect(durationRange(SEEDANCE_2_0_GENERATION_PROFILE)).toEqual(
      Array.from({ length: 12 }, (_, index) => index + 4),
    );
    expect(durationRange(SEEDANCE_2_5_GENERATION_PROFILE)).toEqual(
      Array.from({ length: 27 }, (_, index) => index + 4),
    );
    for (const mode of SEEDANCE_2_0_GENERATION_PROFILE.modes) {
      for (const entry of mode.resolutionDurations) {
        expect(entry.durationsSec.at(-1)).toBe(15);
      }
    }
    for (const mode of SEEDANCE_2_5_GENERATION_PROFILE.modes) {
      for (const entry of mode.resolutionDurations) {
        expect(entry.durationsSec.at(-1)).toBe(30);
      }
    }
  });

  it("accepts 16s on 2.5 but rejects it on 2.0 (no shared wide cap)", () => {
    const at16 = videoRecipe({
      mode: "text",
      resolution: "720p",
      durationSec: 16,
      aspect: "16:9",
    });
    expect(
      validateGenerationRecipeCapability({
        recipe: at16,
        profile: SEEDANCE_2_5_GENERATION_PROFILE,
      }),
    ).toEqual([]);
    expect(
      validateGenerationRecipeCapability({
        recipe: at16,
        profile: SEEDANCE_2_0_GENERATION_PROFILE,
      }).map((conflict) => conflict.code),
    ).toEqual(["duration_unsupported"]);
  });

  it("rejects durations beyond each version's cap with duration_unsupported", () => {
    const below2_0 = videoRecipe({
      mode: "text",
      resolution: "480p",
      durationSec: 3,
      aspect: "16:9",
    });
    expect(
      validateGenerationRecipeCapability({
        recipe: below2_0,
        profile: SEEDANCE_2_0_GENERATION_PROFILE,
      }).map((conflict) => conflict.code),
    ).toEqual(["duration_unsupported"]);
    const beyond2_5 = videoRecipe({
      mode: "text",
      resolution: "480p",
      durationSec: 31,
      aspect: "16:9",
    });
    expect(
      validateGenerationRecipeCapability({
        recipe: beyond2_5,
        profile: SEEDANCE_2_5_GENERATION_PROFILE,
      }).map((conflict) => conflict.code),
    ).toEqual(["duration_unsupported"]);
  });

  it("declares no edit/extend on 2.0 until the 2.0 endpoints confirm them", () => {
    const editOn2_0 = videoRecipe({
      mode: "edit",
      resolution: "720p",
      durationSec: 8,
      aspect: "adaptive",
      inputs: [editTargetInput()],
    });
    expect(
      validateGenerationRecipeCapability({
        recipe: editOn2_0,
        profile: SEEDANCE_2_0_GENERATION_PROFILE,
      }).map((conflict) => conflict.code),
    ).toEqual(["mode_unsupported"]);
  });

  it("accepts a legal 2.5 multimodal reference combination with zero conflicts", () => {
    const recipe = videoRecipe({
      mode: "reference",
      resolution: "720p",
      durationSec: 12,
      aspect: "adaptive",
      audioIntent: "native",
      inputs: [
        referenceInput("reference_image", 0),
        referenceInput("reference_image", 1),
        referenceInput("reference_video", 2),
        referenceInput("reference_audio", 3),
      ],
    });
    expect(
      validateGenerationRecipeCapability({ recipe, profile: SEEDANCE_2_5_GENERATION_PROFILE }),
    ).toEqual([]);
  });

  it("allows generate_audio both ways: native and silent are both conflict-free", () => {
    for (const audioIntent of ["native", "silent"] as const) {
      const recipe = videoRecipe({
        mode: "text",
        resolution: "720p",
        durationSec: 10,
        aspect: "16:9",
        audioIntent,
      });
      expect(
        validateGenerationRecipeCapability({
          recipe,
          profile: SEEDANCE_2_5_GENERATION_PROFILE,
        }),
      ).toEqual([]);
    }
  });

  it("declares the conservative resolution combination: 1080p never on reference/edit/extend, never 4K", () => {
    for (const profile of SEEDANCE_GENERATION_PROFILES) {
      for (const mode of profile.modes) {
        const resolutions = mode.resolutionDurations.map((entry) => entry.resolution);
        expect(resolutions).toContain("480p");
        expect(resolutions).toContain("720p");
        if (["reference", "edit", "extend"].includes(mode.mode)) {
          expect(resolutions).not.toContain("1080p");
        } else {
          expect(resolutions).toContain("1080p");
        }
        for (const forbidden of ["4k", "4K"]) {
          expect(resolutions).not.toContain(forbidden);
        }
      }
    }

    const reference1080p = videoRecipe({
      mode: "reference",
      resolution: "1080p",
      durationSec: 8,
      aspect: "adaptive",
      inputs: [referenceInput("reference_image", 0)],
    });
    expect(
      validateGenerationRecipeCapability({
        recipe: reference1080p,
        profile: SEEDANCE_2_5_GENERATION_PROFILE,
      }).map((conflict) => conflict.code),
    ).toEqual(["resolution_unsupported"]);

    const text1080p = videoRecipe({
      mode: "text",
      resolution: "1080p",
      durationSec: 8,
      aspect: "21:9",
    });
    expect(
      validateGenerationRecipeCapability({
        recipe: text1080p,
        profile: SEEDANCE_2_0_GENERATION_PROFILE,
      }),
    ).toEqual([]);
  });

  it("uses the builtin seedance provider/channel and keeps wire ids identical to builtin", () => {
    const seedance = BUILTIN_PROVIDERS.find((provider) => provider.id === "seedance-volcengine");
    expect(seedance).toBeDefined();
    expect(SEEDANCE_GENERATION_PROVIDER_ID).toBe(seedance?.id);
    expect(SEEDANCE_ARK_CHANNEL).toBe("volcengine_ark");
    const builtinSeedanceIds = (seedance?.models ?? []).map((model) => model.modelName);
    expect(builtinSeedanceIds).toContain(SEEDANCE_2_0_MODEL);
    expect(builtinSeedanceIds).toContain(SEEDANCE_2_5_MODEL);
    for (const profile of SEEDANCE_GENERATION_PROFILES) {
      expect(builtinSeedanceIds).toContain(profile.modelName);
    }
  });

  it("locks the return_last_frame support map to the builtin seedance wire ids", () => {
    const seedance = BUILTIN_PROVIDERS.find((provider) => provider.id === "seedance-volcengine");
    const builtinSeedanceIds = (seedance?.models ?? []).map((model) => model.modelName);
    expect(Object.keys(SEEDANCE_RETURN_LAST_FRAME_SUPPORT)).toEqual([
      SEEDANCE_2_5_MODEL,
      SEEDANCE_2_0_MODEL,
      "doubao-seedance-1-5-pro-251215",
    ]);
    expect(Object.values(SEEDANCE_RETURN_LAST_FRAME_SUPPORT)).toEqual([true, true, false]);
    for (const key of Object.keys(SEEDANCE_RETURN_LAST_FRAME_SUPPORT)) {
      expect(builtinSeedanceIds).toContain(key);
    }
  });
});
