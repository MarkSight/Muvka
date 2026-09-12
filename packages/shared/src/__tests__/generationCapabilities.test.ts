import { describe, expect, it } from "vitest";
import {
  type GenerationCapabilityProfile,
  GenerationCapabilityProfileSchema,
  projectGenerationCapabilityForUi,
  validateGenerationRecipeCapability,
} from "../generationCapabilities.js";
import type { GenerationRecipe } from "../generationRecipe.js";

const durations4to15 = Array.from({ length: 12 }, (_, index) => index + 4);

type VideoRecipe = Extract<GenerationRecipe, { modality: "video" }>;

function h3Profile(): GenerationCapabilityProfile {
  return GenerationCapabilityProfileSchema.parse({
    providerId: "minimax",
    modelName: "MiniMax-H3",
    profileVersion: "2026-09-12",
    modality: "video",
    channel: "cloud-v2",
    responseContract: "minimax-video-v2",
    modes: [
      {
        mode: "first_last",
        endpoint: "/v2/video_generation",
        inputs: [
          { role: "first_frame", min: 1, max: 1 },
          { role: "last_frame", min: 0, max: 1 },
        ],
        maxMixedInputs: 2,
        aspect: { kind: "adaptive" },
        resolutionDurations: [
          { resolution: "768p", durationsSec: durations4to15 },
          { resolution: "2k", durationsSec: durations4to15 },
        ],
        audioOutput: "always",
        frameRatePolicies: ["24fps"],
        economyMode: false,
      },
      {
        mode: "reference",
        endpoint: "/v2/video_generation",
        inputs: [
          { role: "reference_image", min: 0, max: 9 },
          { role: "reference_video", min: 0, max: 3 },
          { role: "reference_audio", min: 0, max: 3 },
        ],
        maxMixedInputs: 12,
        maxVideoInputDurationSec: 30,
        maxAudioInputDurationSec: 30,
        aspect: { kind: "fixed", values: ["16:9", "9:16", "1:1"] },
        resolutionDurations: [{ resolution: "768p", durationsSec: durations4to15 }],
        audioOutput: "always",
        frameRatePolicies: ["24fps"],
        economyMode: false,
      },
    ],
  });
}

function referenceRecipe(overrides: Partial<VideoRecipe> = {}): VideoRecipe {
  return {
    modality: "video",
    mode: "reference",
    prompt: { text: "Use the reference cast" },
    inputs: [
      {
        mediaVersionId: "image_1",
        role: "reference_image",
        ordinal: 0,
        frozenHash: "sha256_image_1",
      },
    ],
    output: {
      video: {
        durationSec: 8,
        aspect: "16:9",
        resolution: "768p",
        frameRatePolicy: "24fps",
        audioIntent: "native",
        format: "mp4",
      },
    },
    controls: { promptEnhancement: true },
    selection: { policy: "auto" },
    ...overrides,
  } as VideoRecipe;
}

describe("GenerationCapabilityProfileSchema", () => {
  it("accepts mode-specific H3 contracts", () => {
    expect(h3Profile().modes).toHaveLength(2);
  });

  it.each([
    { kind: "fixed", values: [] },
    { kind: "adaptive", values: ["16:9"] },
    { kind: "input_derived", values: ["adaptive"] },
  ])("rejects an inconsistent aspect policy: %#", (aspect) => {
    const raw = structuredClone(h3Profile());
    raw.modes[0] = { ...raw.modes[0]!, aspect } as (typeof raw.modes)[number];
    expect(GenerationCapabilityProfileSchema.safeParse(raw).success).toBe(false);
  });

  it("rejects duplicate modes, roles and resolutions", () => {
    const duplicateMode = structuredClone(h3Profile());
    duplicateMode.modes.push(duplicateMode.modes[0]!);
    expect(GenerationCapabilityProfileSchema.safeParse(duplicateMode).success).toBe(false);

    const duplicateRole = structuredClone(h3Profile());
    duplicateRole.modes[0]!.inputs.push(duplicateRole.modes[0]!.inputs[0]!);
    expect(GenerationCapabilityProfileSchema.safeParse(duplicateRole).success).toBe(false);

    const duplicateResolution = structuredClone(h3Profile());
    duplicateResolution.modes[0]!.resolutionDurations.push(
      duplicateResolution.modes[0]!.resolutionDurations[0]!,
    );
    expect(GenerationCapabilityProfileSchema.safeParse(duplicateResolution).success).toBe(false);
  });
});

describe("validateGenerationRecipeCapability", () => {
  it("accepts a legal H3 reference request", () => {
    expect(
      validateGenerationRecipeCapability({ recipe: referenceRecipe(), profile: h3Profile() }),
    ).toEqual([]);
  });

  it("enforces H3 native audio, 24fps and duration-resolution pairing", () => {
    const recipe = referenceRecipe({
      output: {
        video: {
          durationSec: 16,
          aspect: "16:9",
          resolution: "768p",
          frameRatePolicy: "provider_native",
          audioIntent: "silent",
          format: "mp4",
        },
      },
    });
    expect(
      validateGenerationRecipeCapability({ recipe, profile: h3Profile() }).map((x) => x.code),
    ).toEqual(["duration_unsupported", "audio_output_unsupported", "frame_rate_unsupported"]);
  });

  it("enforces each role, the mixed limit and cumulative reference duration", () => {
    const profile = h3Profile();
    profile.modes[1]!.inputs[0]!.max = 1;
    profile.modes[1]!.maxMixedInputs = 2;
    const recipe = referenceRecipe({
      inputs: [
        { ...referenceRecipe().inputs[0]!, ordinal: 0, mediaVersionId: "image_1" },
        { ...referenceRecipe().inputs[0]!, ordinal: 1, mediaVersionId: "image_2" },
        {
          mediaVersionId: "video_1",
          role: "reference_video",
          ordinal: 2,
          frozenHash: "sha256_video_1",
        },
      ],
    });
    const conflicts = validateGenerationRecipeCapability({
      recipe,
      profile,
      inputFacts: [{ mediaVersionId: "video_1", durationSec: 31 }],
    });
    expect(conflicts.map((entry) => entry.code)).toEqual([
      "input_role_above_max",
      "mixed_input_limit_exceeded",
      "video_input_duration_exceeded",
    ]);
  });

  it("keeps Vidu off-peak and Seedance version duration as profile-level differences", () => {
    const vidu = h3Profile();
    vidu.providerId = "vidu";
    vidu.modelName = "viduq3-pro";
    vidu.modes[1]!.economyMode = true;
    const seedance20 = h3Profile();
    seedance20.providerId = "seedance";
    seedance20.modelName = "seedance-2.0";
    seedance20.modes[1]!.resolutionDurations[0]!.durationsSec = durations4to15;
    const seedance25 = structuredClone(seedance20);
    seedance25.modelName = "seedance-2.5";
    seedance25.modes[1]!.resolutionDurations[0]!.durationsSec = Array.from(
      { length: 27 },
      (_, index) => index + 4,
    );

    const economy = referenceRecipe({ controls: { promptEnhancement: true, economyMode: true } });
    expect(
      validateGenerationRecipeCapability({ recipe: economy, profile: h3Profile() })[0]?.code,
    ).toBe("economy_mode_unsupported");
    expect(validateGenerationRecipeCapability({ recipe: economy, profile: vidu })).toEqual([]);

    const duration30 = referenceRecipe({
      output: { video: { ...referenceRecipe().output.video, durationSec: 30 } },
    });
    expect(
      validateGenerationRecipeCapability({ recipe: duration30, profile: seedance20 })[0]?.code,
    ).toBe("duration_unsupported");
    expect(validateGenerationRecipeCapability({ recipe: duration30, profile: seedance25 })).toEqual(
      [],
    );
  });

  it("projects only UI-safe combination data", () => {
    expect(projectGenerationCapabilityForUi(h3Profile())).toMatchObject({
      profileRef: "minimax:MiniMax-H3:2026-09-12",
      modality: "video",
      modes: [{ mode: "first_last", audioOutput: "always" }, { mode: "reference" }],
    });
  });
});
