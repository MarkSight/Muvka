import { type GenerationRecipe, normalizeGenerationRecipe } from "@markartland/shared";
import {
  type GenerationCapabilityProfile,
  validateGenerationRecipeCapability,
} from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { BUILTIN_PROVIDERS } from "../builtin.js";
import {
  VIDU_IMG2VIDEO_ENDPOINT,
  VIDU_Q3_GENERATION_PROFILES,
  VIDU_Q3_PRO_GENERATION_PROFILE,
  VIDU_Q3_PRO_MODEL,
  VIDU_Q3_TURBO_GENERATION_PROFILE,
  VIDU_Q3_TURBO_MODEL,
  VIDU_REFERENCE2VIDEO_ENDPOINT,
  VIDU_START_END2VIDEO_ENDPOINT,
  VIDU_TEXT2VIDEO_ENDPOINT,
} from "../productionProfiles.js";

function videoRecipe(input: {
  mode: GenerationRecipe["mode"];
  resolution: string;
  durationSec: number;
  aspect: string;
  audioIntent?: "silent" | "native";
  economyMode?: boolean;
  inputs?: GenerationRecipe["inputs"];
}): GenerationRecipe {
  return normalizeGenerationRecipe({
    modality: "video",
    mode: input.mode,
    prompt: { text: "A lantern-lit alley in the rain" },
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
    controls: { promptEnhancement: false, economyMode: input.economyMode },
    selection: { policy: "auto" },
  });
}

function frameInput(role: "first_frame" | "last_frame", ordinal = 0) {
  return { mediaVersionId: `mv-${role}-${ordinal}`, role, ordinal, frozenHash: `hash-${ordinal}` };
}

function referenceImageInput(ordinal = 0) {
  return {
    mediaVersionId: `mv-reference_image-${ordinal}`,
    role: "reference_image" as const,
    ordinal,
    frozenHash: `hash-${ordinal}`,
  };
}

const PROFILES: readonly GenerationCapabilityProfile[] = [
  VIDU_Q3_TURBO_GENERATION_PROFILE,
  VIDU_Q3_PRO_GENERATION_PROFILE,
];

const EXPECTED_ENDPOINTS: Record<string, string> = {
  text: VIDU_TEXT2VIDEO_ENDPOINT,
  first: VIDU_IMG2VIDEO_ENDPOINT,
  first_last: VIDU_START_END2VIDEO_ENDPOINT,
  reference: VIDU_REFERENCE2VIDEO_ENDPOINT,
};

describe("Vidu Q3 wire ids (D-019)", () => {
  it("corrects the builtin wire ids to the official lowercase form and keeps labels", () => {
    const vidu = BUILTIN_PROVIDERS.find((provider) => provider.id === "vidu");
    expect(vidu).toBeDefined();
    const models = vidu?.models.filter((model) => model.kind === "video") ?? [];
    expect(models.map((model) => [model.name, model.modelName])).toEqual([
      ["Vidu Q3 Turbo", VIDU_Q3_TURBO_MODEL],
      ["Vidu Q3 Pro", VIDU_Q3_PRO_MODEL],
    ]);
    // 官方 wire id 全小写：不得再出现混用大小写的 ViduQ3-* 形式。
    for (const model of models) {
      expect(model.modelName).toBe(model.modelName.toLowerCase());
    }
  });

  it("exposes both Q3 profiles to the resolver registry with the builtin wire ids", () => {
    expect(VIDU_Q3_GENERATION_PROFILES.map((profile) => profile.modelName)).toEqual([
      VIDU_Q3_TURBO_MODEL,
      VIDU_Q3_PRO_MODEL,
    ]);
    expect(VIDU_Q3_TURBO_GENERATION_PROFILE.providerId).toBe(
      BUILTIN_PROVIDERS.find((provider) => provider.id === "vidu")?.id,
    );
  });
});

describe("Vidu Q3 generation capability profile (D-019)", () => {
  it("maps the four modes onto the official /ent/v2 endpoints", () => {
    for (const profile of PROFILES) {
      expect(profile.modes.map((mode) => mode.mode)).toEqual([
        "text",
        "first",
        "first_last",
        "reference",
      ]);
      for (const mode of profile.modes) {
        expect(mode.endpoint).toBe(EXPECTED_ENDPOINTS[mode.mode]);
      }
    }
  });

  it("declares 540p/720p/1080p with 1–16s on text/img/start-end and a conservative 4–8s window on reference", () => {
    for (const profile of PROFILES) {
      for (const mode of profile.modes) {
        expect(mode.resolutionDurations.map((entry) => entry.resolution)).toEqual([
          "540p",
          "720p",
          "1080p",
        ]);
      }
      const generationDurations = profile.modes
        .filter((mode) => mode.mode !== "reference")
        .flatMap((mode) => mode.resolutionDurations.map((entry) => entry.durationsSec));
      for (const durationsSec of generationDurations) {
        expect(durationsSec[0]).toBe(1);
        expect(durationsSec.at(-1)).toBe(16);
        expect(new Set(durationsSec).size).toBe(durationsSec.length);
      }
      const reference = profile.modes.find((mode) => mode.mode === "reference");
      expect(reference).toBeDefined();
      for (const entry of reference?.resolutionDurations ?? []) {
        expect(entry.durationsSec).toEqual([4, 5, 6, 7, 8]);
      }
    }
  });

  it("declares optional audio on text/img/start-end, none on reference, and off_peak only where verified", () => {
    for (const profile of PROFILES) {
      const byMode = new Map(profile.modes.map((mode) => [mode.mode, mode]));
      for (const mode of ["text", "first", "first_last"] as const) {
        expect(byMode.get(mode)?.audioOutput).toBe("optional");
        expect(byMode.get(mode)?.economyMode).toBe(true);
      }
      expect(byMode.get("reference")?.audioOutput).toBe("none");
      expect(byMode.get("reference")?.economyMode).toBe(false);
      for (const mode of profile.modes) {
        expect(mode.frameRatePolicies).toEqual(["provider_native"]);
      }
    }
  });

  it("accepts the legal text-mode combination: 720p 8s native", () => {
    const recipe = videoRecipe({
      mode: "text",
      resolution: "720p",
      durationSec: 8,
      aspect: "16:9",
    });
    expect(
      validateGenerationRecipeCapability({ recipe, profile: VIDU_Q3_TURBO_GENERATION_PROFILE }),
    ).toEqual([]);
  });

  it("accepts the 1s and 16s duration boundaries and off_peak on verified modes", () => {
    for (const durationSec of [1, 16]) {
      const recipe = videoRecipe({
        mode: "text",
        resolution: "720p",
        durationSec,
        aspect: "9:16",
        economyMode: true,
      });
      expect(
        validateGenerationRecipeCapability({ recipe, profile: VIDU_Q3_TURBO_GENERATION_PROFILE }),
      ).toEqual([]);
    }
  });

  it("rejects out-of-range durations with duration_unsupported", () => {
    const tooLong = videoRecipe({
      mode: "text",
      resolution: "720p",
      durationSec: 17,
      aspect: "16:9",
    });
    expect(
      validateGenerationRecipeCapability({
        recipe: tooLong,
        profile: VIDU_Q3_TURBO_GENERATION_PROFILE,
      }).map((conflict) => conflict.code),
    ).toEqual(["duration_unsupported"]);

    const belowReferenceWindow = videoRecipe({
      mode: "reference",
      resolution: "720p",
      durationSec: 3,
      aspect: "adaptive",
      audioIntent: "silent",
      inputs: [referenceImageInput()],
    });
    expect(
      validateGenerationRecipeCapability({
        recipe: belowReferenceWindow,
        profile: VIDU_Q3_PRO_GENERATION_PROFILE,
      }).map((conflict) => conflict.code),
    ).toEqual(["duration_unsupported"]);
  });

  it("rejects economyMode on the reference mode with economy_mode_unsupported", () => {
    const recipe = videoRecipe({
      mode: "reference",
      resolution: "720p",
      durationSec: 4,
      aspect: "adaptive",
      audioIntent: "silent",
      economyMode: true,
      inputs: [referenceImageInput()],
    });
    expect(
      validateGenerationRecipeCapability({
        recipe,
        profile: VIDU_Q3_TURBO_GENERATION_PROFILE,
      }).map((conflict) => conflict.code),
    ).toEqual(["economy_mode_unsupported"]);
  });

  it("rejects native audio on the reference mode with audio_output_unsupported", () => {
    const recipe = videoRecipe({
      mode: "reference",
      resolution: "720p",
      durationSec: 4,
      aspect: "adaptive",
      audioIntent: "native",
      inputs: [referenceImageInput()],
    });
    expect(
      validateGenerationRecipeCapability({
        recipe,
        profile: VIDU_Q3_PRO_GENERATION_PROFILE,
      }).map((conflict) => conflict.code),
    ).toEqual(["audio_output_unsupported"]);
  });

  it("keeps frame modes on the img/start-end endpoints with single-frame inputs", () => {
    const firstRecipe = videoRecipe({
      mode: "first",
      resolution: "1080p",
      durationSec: 6,
      aspect: "adaptive",
      inputs: [frameInput("first_frame")],
    });
    expect(
      validateGenerationRecipeCapability({
        recipe: firstRecipe,
        profile: VIDU_Q3_TURBO_GENERATION_PROFILE,
      }),
    ).toEqual([]);

    const firstLastRecipe = videoRecipe({
      mode: "first_last",
      resolution: "540p",
      durationSec: 6,
      aspect: "adaptive",
      inputs: [frameInput("first_frame"), frameInput("last_frame", 1)],
    });
    expect(
      validateGenerationRecipeCapability({
        recipe: firstLastRecipe,
        profile: VIDU_Q3_PRO_GENERATION_PROFILE,
      }),
    ).toEqual([]);
  });
});
