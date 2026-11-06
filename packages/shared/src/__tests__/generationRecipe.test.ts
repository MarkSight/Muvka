import { describe, expect, it } from "vitest";
import {
  GenerationCapabilityConflictCodeSchema,
  generationCapabilityConflict,
} from "../generationCapabilities.js";
import {
  GenerationRecipeSchema,
  canonicalGenerationRecipe,
  generationRecipeFingerprint,
  normalizeGenerationRecipe,
} from "../generationRecipe.js";

function input(role: string, ordinal = 0, id = `media_${ordinal}`) {
  return { mediaVersionId: id, role, ordinal, frozenHash: `sha256_${id}` };
}

function video(overrides: Record<string, unknown> = {}) {
  return {
    modality: "video",
    mode: "text",
    prompt: { text: "A quiet dolly shot" },
    inputs: [],
    output: {
      video: {
        durationSec: 8,
        aspect: "16:9",
        resolution: "1080p",
        frameRatePolicy: "provider_native",
        audioIntent: "native",
        format: "mp4",
      },
    },
    controls: { promptEnhancement: true },
    selection: { policy: "auto" },
    ...overrides,
  };
}

function image(overrides: Record<string, unknown> = {}) {
  return {
    modality: "image",
    mode: "text",
    prompt: { text: "Ceramic bird, studio light" },
    inputs: [],
    output: { image: { count: 2, aspect: "1:1", resolution: "2k", format: "png" } },
    controls: { promptEnhancement: false, seed: 7 },
    selection: { policy: "pinned", providerId: "provider_1", modelName: "image-v1" },
    ...overrides,
  };
}

describe("GenerationRecipeSchema", () => {
  it("accepts normalized image and native-audio video requests", () => {
    expect(GenerationRecipeSchema.parse(image()).modality).toBe("image");
    expect(GenerationRecipeSchema.parse(video()).output).toEqual(video().output);
  });

  it.each([
    ["first", [input("first_frame")]],
    ["last", [input("last_frame")]],
    ["first_last", [input("last_frame", 1), input("first_frame", 0)]],
    ["reference", [input("reference_image")]],
    ["reference", [input("reference_video")]],
    ["reference", [input("reference_audio")]],
    ["edit", [input("edit_target")]],
    ["extend", [input("reference_video")]],
    ["regenerate", [input("edit_target")]],
  ])("accepts video mode %s with its required input", (mode, inputs) => {
    expect(GenerationRecipeSchema.safeParse(video({ mode, inputs })).success).toBe(true);
  });

  it.each([
    video({ mode: "first" }),
    video({ mode: "last" }),
    video({ mode: "first_last", inputs: [input("first_frame")] }),
    video({ mode: "reference" }),
    video({ mode: "edit" }),
    video({ mode: "extend" }),
    video({ mode: "regenerate" }),
  ])("rejects a mode with missing material: %#", (recipe) => {
    expect(GenerationRecipeSchema.safeParse(recipe).success).toBe(false);
  });

  it("rejects image recipes carrying video/audio/frame-only roles", () => {
    for (const role of ["first_frame", "last_frame", "reference_video", "reference_audio"]) {
      expect(
        GenerationRecipeSchema.safeParse(image({ mode: "reference", inputs: [input(role)] }))
          .success,
      ).toBe(false);
    }
  });

  it("rejects duplicate ordinals and duplicate version-role pairs", () => {
    expect(
      GenerationRecipeSchema.safeParse(
        video({ mode: "reference", inputs: [input("reference_image"), input("reference_video")] }),
      ).success,
    ).toBe(false);
    expect(
      GenerationRecipeSchema.safeParse(
        video({
          mode: "reference",
          inputs: [input("reference_image", 0, "same"), input("reference_image", 1, "same")],
        }),
      ).success,
    ).toBe(false);
  });

  it.each([
    video({ output: { image: image().output } }),
    image({ output: { video: video().output } }),
    video({ selection: { policy: "auto", providerId: "forged" } }),
    video({ selection: { policy: "pinned", providerId: "provider_1" } }),
    video({ controls: { promptEnhancement: true, seed: -1 } }),
    video({ prompt: { text: "" }, inputs: [] }),
  ])("rejects cross-modality, authority-like and invalid scalar shapes: %#", (recipe) => {
    expect(GenerationRecipeSchema.safeParse(recipe).success).toBe(false);
  });
});

describe("generation recipe canonical identity", () => {
  it("sorts inputs by ordinal while preserving frozen identity", () => {
    const normalized = normalizeGenerationRecipe(
      video({
        mode: "first_last",
        inputs: [input("last_frame", 1, "last"), input("first_frame", 0, "first")],
      }),
    );
    expect(normalized.inputs.map((entry) => entry.mediaVersionId)).toEqual(["first", "last"]);
    expect(normalized.inputs.map((entry) => entry.frozenHash)).toEqual([
      "sha256_first",
      "sha256_last",
    ]);
  });

  it("is stable across object key order and injectable as SHA-256 at persistence", () => {
    const recipe = video();
    const reordered = {
      selection: recipe.selection,
      controls: recipe.controls,
      output: recipe.output,
      inputs: recipe.inputs,
      prompt: recipe.prompt,
      mode: recipe.mode,
      modality: recipe.modality,
    };
    expect(canonicalGenerationRecipe(recipe)).toBe(canonicalGenerationRecipe(reordered));
    expect(generationRecipeFingerprint(recipe)).toBe(generationRecipeFingerprint(reordered));
    expect(generationRecipeFingerprint(recipe, () => "sha256_test")).toBe("sha256_test");
  });
});

describe("generation recipe modelParameters", () => {
  const pinnedVideo = (overrides: Record<string, unknown> = {}) =>
    video({
      selection: { policy: "pinned", providerId: "provider_1", modelName: "video-v1" },
      ...overrides,
    });

  it("自动选择 + 非空 modelParameters 被拒，钉住模型时允许", () => {
    const rejected = GenerationRecipeSchema.safeParse(
      video({ modelParameters: { quality: "hd" } }),
    );
    expect(rejected.success).toBe(false);
    if (!rejected.success) {
      expect(rejected.error.issues).toContainEqual(
        expect.objectContaining({
          path: ["modelParameters"],
          message: "model_parameters_require_pinned_model",
        }),
      );
    }
    expect(
      GenerationRecipeSchema.safeParse(pinnedVideo({ modelParameters: { quality: "hd" } })).success,
    ).toBe(true);
  });

  it("空对象被规范化删除，指纹等于无字段配方", () => {
    const withEmpty = normalizeGenerationRecipe(pinnedVideo({ modelParameters: {} }));
    expect("modelParameters" in withEmpty).toBe(false);
    expect(generationRecipeFingerprint(pinnedVideo({ modelParameters: {} }))).toBe(
      generationRecipeFingerprint(pinnedVideo()),
    );
    // 自动选择时空对象也被规范化删除，而不是被拒。
    expect(GenerationRecipeSchema.safeParse(video({ modelParameters: {} })).success).toBe(true);
  });

  it("键序不同指纹相同，值不同指纹不同", () => {
    const a = pinnedVideo({ modelParameters: { quality: "hd", steps: 20 } });
    const b = pinnedVideo({ modelParameters: { steps: 20, quality: "hd" } });
    const c = pinnedVideo({ modelParameters: { quality: "hd", steps: 21 } });
    expect(generationRecipeFingerprint(a)).toBe(generationRecipeFingerprint(b));
    expect(generationRecipeFingerprint(a)).not.toBe(generationRecipeFingerprint(c));
    expect(generationRecipeFingerprint(a)).not.toBe(generationRecipeFingerprint(pinnedVideo()));
  });

  it("存量冻结配方样本的指纹不变", () => {
    // 2026-11-05 在改动前的实现上对下列两个样本实测；改规范化或字段顺序会让它们变化。
    expect(generationRecipeFingerprint(video())).toBe("stable_54d6070505e7178b");
    expect(generationRecipeFingerprint(image())).toBe("stable_e56a946c0a543c9b");
  });
});

describe("model parameter capability conflict codes", () => {
  it("冲突码 schema 含四个 model_parameter_* 码，构造函数带 path 与 messageKey", () => {
    for (const code of [
      "model_parameter_unknown",
      "model_parameter_mode_unsupported",
      "model_parameter_invalid_value",
      "model_parameter_condition_unmet",
    ] as const) {
      expect(GenerationCapabilityConflictCodeSchema.safeParse(code).success).toBe(true);
    }
    expect(
      generationCapabilityConflict("model_parameter_invalid_value", ["modelParameters", "steps"], {
        actual: 99,
        allowed: [1, 50],
      }),
    ).toEqual({
      code: "model_parameter_invalid_value",
      path: ["modelParameters", "steps"],
      messageKey: "generation.capability.model_parameter_invalid_value",
      actual: 99,
      allowed: [1, 50],
    });
  });
});
