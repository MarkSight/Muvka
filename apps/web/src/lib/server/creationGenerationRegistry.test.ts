import { readFileSync } from "node:fs";
import { COMFYUI_LOCAL_WORKFLOW_FILES, COMFYUI_LOCAL_WORKFLOW_IDS } from "@markartland/providers";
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

describe("creation generation registry", () => {
  it("connects the local ComfyUI profiles plus the cloud image extension (20260926 Seedream)", () => {
    expect(new Set(CREATION_GENERATION_PROFILE_REGISTRY.map((p) => p.providerId))).toEqual(
      new Set(["comfyui", "doubao-seedream"]),
    );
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
    // Flash declares 1K/2K only; the rest carry the full K ladder.
    for (const profile of seedream) {
      const textMode = profile.modes.find((mode) => mode.mode === "text");
      expect(textMode).toBeDefined();
      const tiers = (textMode?.resolutionDurations ?? []).map((entry) => entry.resolution);
      const expected =
        profile.modelName === "doubao-seedream-5-0-flash-260915"
          ? ["1K", "2K"]
          : ["1K", "2K", "4K"];
      expect(tiers).toEqual(expected);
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
