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
  it("connects the local ComfyUI profiles this round (cloud stays an extension point)", () => {
    expect(new Set(CREATION_GENERATION_PROFILE_REGISTRY.map((p) => p.providerId))).toEqual(
      new Set(["comfyui"]),
    );
  });

  it("keeps a recipe that is already legal untouched", () => {
    const recipe = imageRecipe("9:16", "768P");
    expect(conformLegacyCreationOutput(recipe)).toBe(recipe);
  });

  it("moves legacy image specs onto the declared tiers (what the old compile rendered)", () => {
    const upgraded = conformLegacyCreationOutput(
      imageRecipe("adaptive", "1024x1024"),
    ) as ReturnType<typeof imageRecipe>;
    expect(upgraded.output.image).toMatchObject({ aspect: "9:16", resolution: "768P" });
    const large = conformLegacyCreationOutput(imageRecipe("1:1", "2048x2048")) as ReturnType<
      typeof imageRecipe
    >;
    expect(large.output.image).toMatchObject({ aspect: "1:1", resolution: "768P" });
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
