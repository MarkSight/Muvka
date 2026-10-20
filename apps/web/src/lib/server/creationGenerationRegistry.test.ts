import { readFileSync } from "node:fs";
import {
  BUILTIN_PROVIDERS,
  COMFYUI_LOCAL_GENERATION_PROFILES,
  COMFYUI_LOCAL_WORKFLOW_FILES,
  COMFYUI_LOCAL_WORKFLOW_IDS,
} from "@muvka/providers";
import { describe, expect, it } from "vitest";
import {
  CREATION_GENERATION_PROFILE_REGISTRY,
  conformLegacyCreationOutput,
} from "./creationGenerationRegistry";
import { comfyWorkflowStableId } from "./dataObjects/systemConfigCommands";

function imageRecipe(aspect: string, resolution: string) {
  return {
    modality: "image",
    mode: "text",
    prompt: { text: "雨夜街角的少女" },
    inputs: [],
    controls: { promptEnhancement: false },
    selection: { policy: "auto" },
    output: { image: { count: 1, aspect, resolution, format: "png" } },
  };
}

function videoRecipe(resolution: string, durationSec: number) {
  return {
    modality: "video",
    mode: "text",
    prompt: { text: "镜头缓慢推进" },
    inputs: [],
    controls: { promptEnhancement: false },
    selection: { policy: "auto" },
    output: {
      video: {
        durationSec,
        aspect: "16:9",
        resolution,
        frameRatePolicy: "provider_native",
        audioIntent: "native",
        format: "mp4",
      },
    },
  };
}

describe("canonical ComfyUI workflows", () => {
  it("each committed workflow file hashes to exactly the id the profiles pin", () => {
    for (const workflow of COMFYUI_LOCAL_WORKFLOW_FILES) {
      const json = readFileSync(
        new URL(
          `../../../../../packages/providers/comfy-workflows/${workflow.file}`,
          import.meta.url,
        ),
        "utf8",
      );
      expect(comfyWorkflowStableId(workflow.kind, workflow.name, json)).toBe(
        COMFYUI_LOCAL_WORKFLOW_IDS[workflow.key],
      );
    }
  });
});

describe("Qwen-Image 合成档位（D-201）", () => {
  it("modelName 绑定钉住的工作流 id，且与 ref 档位分开登记", () => {
    const byModel = new Map(
      COMFYUI_LOCAL_GENERATION_PROFILES.map((profile) => [profile.modelName, profile]),
    );
    const compose1 = byModel.get(
      `comfyui-studio-image-compose1:${COMFYUI_LOCAL_WORKFLOW_IDS.studioImageCompose1}`,
    );
    const compose2 = byModel.get(
      `comfyui-studio-image-compose2:${COMFYUI_LOCAL_WORKFLOW_IDS.studioImageCompose2}`,
    );
    expect(compose1?.modes[0]?.inputs).toEqual([{ role: "reference_image", min: 1, max: 1 }]);
    expect(compose2?.modes[0]?.inputs).toEqual([{ role: "reference_image", min: 1, max: 2 }]);
    expect(compose1?.profileVersion).toBe("2026-10-comfyui-studio-image-compose1");
    expect(compose2?.profileVersion).toBe("2026-10-comfyui-studio-image-compose2");
  });
});

describe("creation generation registry", () => {
  it("connects the local ComfyUI profiles plus the cloud extensions (20260926 Seedream, 20261003 MiniMax Hailuo + Kling)", () => {
    expect(new Set(CREATION_GENERATION_PROFILE_REGISTRY.map((p) => p.providerId))).toEqual(
      new Set(["comfyui", "doubao-seedream", "hailuo-minimax", "kling"]),
    );
  });

  it("registers the MiniMax Hailuo cloud video profiles with the official tiers", () => {
    const hailuo = CREATION_GENERATION_PROFILE_REGISTRY.filter(
      (p) => p.providerId === "hailuo-minimax",
    );
    expect(hailuo.map((p) => p.modelName)).toEqual(["MiniMax-H3", "MiniMax-H3-Max"]);
    const expectedTiers: Record<string, { resolutions: string[]; durationsSec: number[] }> = {
      "MiniMax-H3": {
        resolutions: ["768P", "2K"],
        durationsSec: Array.from({ length: 12 }, (_, index) => index + 4), // 4..15
      },
      "MiniMax-H3-Max": {
        resolutions: ["480P", "768P"],
        durationsSec: Array.from({ length: 11 }, (_, index) => index + 5), // 5..15
      },
    };
    for (const profile of hailuo) {
      const expected = expectedTiers[profile.modelName];
      if (!expected) throw new Error(`unexpected Hailuo profile ${profile.modelName}`);
      // H3 声明 Ref2VA 参考模式；H3-Max 明确不支持多模态参考，两者不得混用。
      const expectedModes =
        profile.modelName === "MiniMax-H3"
          ? ["text", "first", "last", "first_last", "reference"]
          : ["text", "first", "last", "first_last"];
      expect(profile.modes.map((mode) => mode.mode)).toEqual(expectedModes);
      for (const mode of profile.modes) {
        expect(mode.resolutionDurations.map((entry) => entry.resolution)).toEqual(
          expected.resolutions,
        );
        for (const entry of mode.resolutionDurations) {
          expect(entry.durationsSec).toEqual(expected.durationsSec);
        }
        // 文本模式必须给固定画幅（D-018）；帧/参考模式接受 adaptive 或固定档。
        expect(mode.aspect.kind).toBe(mode.mode === "text" ? "fixed" : "adaptive_or_fixed");
      }
    }
  });

  it("registers one Kling video profile per declared builtin wire id with the official tiers", () => {
    const kling = CREATION_GENERATION_PROFILE_REGISTRY.filter((p) => p.providerId === "kling");
    expect(kling.map((p) => p.modelName)).toEqual([
      "kling-3.0",
      "kling-3.0-turbo",
      "kling-2.6",
      "kling-2.5-turbo",
    ]);
    const expectedTiers: Record<string, { resolutions: string[]; durationsSec: number[] }> = {
      "kling-3.0": {
        resolutions: ["720p", "1080p", "4k"],
        durationsSec: Array.from({ length: 13 }, (_, index) => index + 3),
      },
      "kling-3.0-turbo": {
        resolutions: ["720p", "1080p"],
        durationsSec: Array.from({ length: 13 }, (_, index) => index + 3),
      },
      "kling-2.6": { resolutions: ["720p", "1080p"], durationsSec: [5, 10] },
      "kling-2.5-turbo": { resolutions: ["720p", "1080p"], durationsSec: [5, 10] },
    };
    for (const profile of kling) {
      const expected = expectedTiers[profile.modelName];
      if (!expected) throw new Error(`unexpected Kling profile ${profile.modelName}`);
      expect(profile.modes.map((mode) => mode.mode)).toEqual(["text", "first", "first_last"]);
      for (const mode of profile.modes) {
        expect(mode.resolutionDurations.map((entry) => entry.resolution)).toEqual(
          expected.resolutions,
        );
        for (const entry of mode.resolutionDurations) {
          expect(entry.durationsSec).toEqual(expected.durationsSec);
        }
        // 图生端点官方没有 aspect_ratio 参数：first/first_last 必须声明为输入派生。
        const expectedAspectKind = mode.mode === "text" ? "fixed" : "input_derived";
        expect(mode.aspect.kind).toBe(expectedAspectKind);
        if (mode.mode === "text") {
          expect(mode.aspect.values).toEqual(["16:9", "9:16", "1:1"]);
        }
      }
    }
  });

  it("registers one Seedream image profile per declared builtin model", () => {
    const seedream = CREATION_GENERATION_PROFILE_REGISTRY.filter(
      (p) => p.providerId === "doubao-seedream",
    );
    expect(seedream.map((p) => p.modelName)).toEqual([
      "doubao-seedream-5-0-pro-260628",
      "doubao-seedream-5-0-260128",
      "doubao-seedream-5-0-flash-260915",
      "doubao-seedream-4-5-251128",
      "doubao-seedream-4-0-250828",
    ]);
    // Pro 与 Flash 上限均为 2K；其他模型维持已有目录契约。
    for (const profile of seedream) {
      const textMode = profile.modes.find((mode) => mode.mode === "text");
      expect(textMode).toBeDefined();
      const tiers = (textMode?.resolutionDurations ?? []).map((entry) => entry.resolution);
      const expected = [
        "doubao-seedream-5-0-pro-260628",
        "doubao-seedream-5-0-flash-260915",
      ].includes(profile.modelName)
        ? ["1K", "2K"]
        : ["1K", "2K", "4K"];
      expect(tiers).toEqual(expected);
      const declared = BUILTIN_PROVIDERS.find(
        (provider) => provider.id === profile.providerId,
      )?.models.find((model) => model.modelName === profile.modelName);
      expect(declared?.kind === "image" ? declared.aspectRatios : []).toEqual(expected);
      for (const mode of profile.modes) {
        expect(mode.resolutionDurations.map((entry) => entry.resolution)).toEqual(expected);
      }
      expect(profile.modes.map((mode) => mode.mode)).toEqual(["text", "first", "reference"]);
    }
  });

  it("keeps a recipe that is already legal untouched", () => {
    const recipe = imageRecipe("9:16", "2K");
    expect(conformLegacyCreationOutput(recipe)).toBe(recipe);
  });

  it("moves legacy image specs onto the declared K tiers (what the old compile rendered)", () => {
    // `adaptive` became a legal image aspect (adaptive_or_fixed, 20260926);
    // the legacy 1024x1024 tier snaps to the nearest K tier, 1.5K (1080).
    const upgraded = conformLegacyCreationOutput(
      imageRecipe("adaptive", "1024x1024"),
    ) as ReturnType<typeof imageRecipe>;
    expect(upgraded.output.image).toMatchObject({ aspect: "adaptive", resolution: "1.5K" });
    // 2048x2048 (short edge 2048) is nearest to 4K (2160).
    const large = conformLegacyCreationOutput(imageRecipe("1:1", "2048x2048")) as ReturnType<
      typeof imageRecipe
    >;
    expect(large.output.image).toMatchObject({ aspect: "1:1", resolution: "4K" });
    // The retired 768P native tier snaps to 1.5K (short edge 768 → 1080).
    const legacy = conformLegacyCreationOutput(imageRecipe("9:16", "768P")) as ReturnType<
      typeof imageRecipe
    >;
    expect(legacy.output.image).toMatchObject({ aspect: "9:16", resolution: "1.5K" });
  });

  it("snaps an undeclared legacy tier to the nearest local tier and clamps the duration", () => {
    const upgraded = conformLegacyCreationOutput(videoRecipe("4K", 20)) as ReturnType<
      typeof videoRecipe
    >;
    expect(upgraded.output.video).toMatchObject({ resolution: "2K", durationSec: 15 });
    const small = conformLegacyCreationOutput(videoRecipe("512P", 6)) as ReturnType<
      typeof videoRecipe
    >;
    expect(small.output.video).toMatchObject({ resolution: "480P", durationSec: 6 });
  });
});
