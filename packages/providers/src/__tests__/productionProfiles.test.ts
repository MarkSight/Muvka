/**
 * MiniMax H3 / H3-Max 生成能力 profile 的声明守护。
 *
 * 守护的契约：H3 声明 768P/2K、4..15 整秒（无重复时长）、原生音频恒开
 * （`audioOutput: "always"`，所以 `silent` 一律按 `audio_output_unsupported` 拒绝，
 * 也不提供音频开关）、帧输入与参考图结构互斥、参考组合按官方矩阵 9 图 + 3 视频 + 3 音频
 * 且混合总数不超过 12（用例用 9+3 通过、9+3+1 越界来卡这条边界）；
 * H3-Max 严格更弱：没有 reference mode、只有 480P/768P、5s 起。
 * 期望值来自官方 H3 v2 矩阵，已固化在 `packages/providers/src/productionProfiles.ts`，
 * 不是采样观测。
 * @see docs/designs/2026-09-11-首页会话式生成与项目选择.md（D-018 MiniMax H3 优先合同）
 */
import { type GenerationRecipe, normalizeGenerationRecipe } from "@markartland/shared";
import {
  type GenerationCapabilityProfile,
  validateGenerationRecipeCapability,
} from "@markartland/shared";
import { describe, expect, it } from "vitest";
import {
  MINIMAX_GENERATION_PROFILES,
  MINIMAX_H3_GENERATION_PROFILE,
  MINIMAX_H3_MAX_GENERATION_PROFILE,
  MINIMAX_H3_MAX_MODEL,
  MINIMAX_H3_MODEL,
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
    prompt: { text: "A quiet harbour at dawn" },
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

describe("MiniMax H3 generation capability profile (D-018)", () => {
  it("declares the official H3 matrix: 768P/2K, 4–15s, always-on native audio", () => {
    expect(MINIMAX_H3_GENERATION_PROFILE.modelName).toBe(MINIMAX_H3_MODEL);
    expect(MINIMAX_H3_GENERATION_PROFILE.modes.map((mode) => mode.mode)).toEqual([
      "text",
      "first",
      "last",
      "first_last",
      "reference",
    ]);
    for (const mode of MINIMAX_H3_GENERATION_PROFILE.modes) {
      expect(mode.audioOutput).toBe("always");
      expect(mode.economyMode).toBe(false);
      expect(mode.endpoint).toBe("/v2/video_generation");
      const resolutions = mode.resolutionDurations.map((entry) => entry.resolution);
      expect(resolutions).toEqual(["768P", "2K"]);
      for (const entry of mode.resolutionDurations) {
        expect(entry.durationsSec[0]).toBe(4);
        expect(entry.durationsSec.at(-1)).toBe(15);
        expect(new Set(entry.durationsSec).size).toBe(entry.durationsSec.length);
      }
    }
  });

  it("keeps H3-Max strictly weaker: no reference mode, 480P/768P, 5–15s", () => {
    expect(MINIMAX_H3_MAX_GENERATION_PROFILE.modelName).toBe(MINIMAX_H3_MAX_MODEL);
    expect(MINIMAX_H3_MAX_GENERATION_PROFILE.modes.some((mode) => mode.mode === "reference")).toBe(
      false,
    );
    for (const mode of MINIMAX_H3_MAX_GENERATION_PROFILE.modes) {
      expect(mode.resolutionDurations.map((entry) => entry.resolution)).toEqual(["480P", "768P"]);
      for (const entry of mode.resolutionDurations) {
        expect(entry.durationsSec[0]).toBe(5);
      }
    }
  });

  it("accepts the legal text-mode combination", () => {
    const recipe = videoRecipe({
      mode: "text",
      resolution: "768P",
      durationSec: 8,
      aspect: "16:9",
    });
    expect(
      validateGenerationRecipeCapability({ recipe, profile: MINIMAX_H3_GENERATION_PROFILE }),
    ).toEqual([]);
  });

  it("rejects fake silence on H3 instead of offering an audio switch", () => {
    const recipe = videoRecipe({
      mode: "text",
      resolution: "768P",
      durationSec: 8,
      aspect: "16:9",
      audioIntent: "silent",
    });
    const conflicts = validateGenerationRecipeCapability({
      recipe,
      profile: MINIMAX_H3_GENERATION_PROFILE,
    });
    expect(conflicts.map((conflict) => conflict.code)).toContain("audio_output_unsupported");
  });

  it("keeps FL2VA and Ref2VA structurally exclusive", () => {
    const recipe = videoRecipe({
      mode: "first",
      resolution: "768P",
      durationSec: 6,
      aspect: "adaptive",
      inputs: [frameInput("first_frame"), referenceInput("reference_image", 1)],
    });
    const conflicts = validateGenerationRecipeCapability({
      recipe,
      profile: MINIMAX_H3_GENERATION_PROFILE,
    });
    expect(conflicts.map((conflict) => conflict.code)).toContain("input_role_unsupported");
  });

  it("rejects Ref2VA over-limit matrices without a cartesian cap", () => {
    const tenImages = Array.from({ length: 10 }, (_, index) =>
      referenceInput("reference_image", index),
    );
    const overImages = videoRecipe({
      mode: "reference",
      resolution: "768P",
      durationSec: 6,
      aspect: "adaptive",
      inputs: tenImages,
    });
    expect(
      validateGenerationRecipeCapability({
        recipe: overImages,
        profile: MINIMAX_H3_GENERATION_PROFILE,
      }).map((conflict) => conflict.code),
    ).toContain("input_role_above_max");

    const nineImages = Array.from({ length: 9 }, (_, index) =>
      referenceInput("reference_image", index),
    );
    const overMixed = videoRecipe({
      mode: "reference",
      resolution: "768P",
      durationSec: 6,
      aspect: "adaptive",
      inputs: [
        ...nineImages,
        ...Array.from({ length: 3 }, (_, index) => referenceInput("reference_video", 100 + index)),
        referenceInput("reference_audio", 200),
      ],
    });
    expect(
      validateGenerationRecipeCapability({
        recipe: overMixed,
        profile: MINIMAX_H3_GENERATION_PROFILE,
      }).map((conflict) => conflict.code),
    ).toContain("mixed_input_limit_exceeded");

    // 官方上限的正好边界：9 图 + 3 视频 = 12，通过。
    const atBoundary = videoRecipe({
      mode: "reference",
      resolution: "768P",
      durationSec: 6,
      aspect: "adaptive",
      inputs: [
        ...nineImages,
        ...Array.from({ length: 3 }, (_, index) => referenceInput("reference_video", 100 + index)),
      ],
    });
    expect(
      validateGenerationRecipeCapability({
        recipe: atBoundary,
        profile: MINIMAX_H3_GENERATION_PROFILE,
      }),
    ).toEqual([]);
  });

  it("binds text mode to fixed ratios but allows adaptive on frame/reference modes", () => {
    const adaptiveText = videoRecipe({
      mode: "text",
      resolution: "768P",
      durationSec: 8,
      aspect: "adaptive",
    });
    expect(
      validateGenerationRecipeCapability({
        recipe: adaptiveText,
        profile: MINIMAX_H3_GENERATION_PROFILE,
      }).map((conflict) => conflict.code),
    ).toContain("aspect_unsupported");

    const adaptiveFirst = videoRecipe({
      mode: "first",
      resolution: "768P",
      durationSec: 8,
      aspect: "adaptive",
      inputs: [frameInput("first_frame")],
    });
    expect(
      validateGenerationRecipeCapability({
        recipe: adaptiveFirst,
        profile: MINIMAX_H3_GENERATION_PROFILE,
      }),
    ).toEqual([]);
  });

  it("rejects H3-Max reference requests and out-of-matrix resolution/duration", () => {
    const referenceOnMax = videoRecipe({
      mode: "reference",
      resolution: "768P",
      durationSec: 8,
      aspect: "adaptive",
      inputs: [referenceInput("reference_image", 0)],
    });
    expect(
      validateGenerationRecipeCapability({
        recipe: referenceOnMax,
        profile: MINIMAX_H3_MAX_GENERATION_PROFILE,
      }).map((conflict) => conflict.code),
    ).toEqual(["mode_unsupported"]);

    const twoKOnMax = videoRecipe({
      mode: "text",
      resolution: "2K",
      durationSec: 8,
      aspect: "16:9",
    });
    expect(
      validateGenerationRecipeCapability({
        recipe: twoKOnMax,
        profile: MINIMAX_H3_MAX_GENERATION_PROFILE,
      }).map((conflict) => conflict.code),
    ).toContain("resolution_unsupported");

    const tooShortOnMax = videoRecipe({
      mode: "text",
      resolution: "768P",
      durationSec: 4,
      aspect: "16:9",
    });
    expect(
      validateGenerationRecipeCapability({
        recipe: tooShortOnMax,
        profile: MINIMAX_H3_MAX_GENERATION_PROFILE,
      }).map((conflict) => conflict.code),
    ).toContain("duration_unsupported");
  });

  it("exposes both profiles to the resolver registry", () => {
    expect(
      MINIMAX_GENERATION_PROFILES.map((profile: GenerationCapabilityProfile) => profile.modelName),
    ).toEqual([MINIMAX_H3_MODEL, MINIMAX_H3_MAX_MODEL]);
  });
});
