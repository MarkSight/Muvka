import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  type CapabilityProfile,
  CapabilityProfileSchema,
  type MaterialManifest,
  type PlanSlice,
} from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { compileGenerationRequest, compileProductionRequest } from "../productionPromptCompiler.js";

function skillResource(relativePath: string): string {
  return readFileSync(
    fileURLToPath(new URL(`../../../skills/library/${relativePath}`, import.meta.url)),
    "utf8",
  );
}

const slice: PlanSlice = {
  goal: 'Lin says exactly: "You came." Then she turns toward the door.',
  shotIds: ["shot-1"],
  groupIds: ["group-1"],
  anchorIds: ["anchor-1"],
  factIds: [],
  contextNotes: "Keep the silver coat and the rooftop rain continuity.",
};

function profile(overrides: Record<string, unknown> = {}): CapabilityProfile {
  return CapabilityProfileSchema.parse({
    profileId: "minimax_h3_v2:MiniMax-H3",
    profileVersion: 1,
    provider: "minimax",
    service: "minimax_h3_v2",
    modelId: "MiniMax-H3",
    modes: ["text", "first", "last", "first_last", "reference"],
    promptStage: "creative_instruction",
    constraints: {
      minDurationMs: 4000,
      maxDurationMs: 15000,
      maxImages: 9,
      maxVideos: 0,
      maxAudios: 0,
      maxTotalReferences: 9,
      audio: "optional",
      resolutions: ["768P", "2K"],
      aspectRatios: ["16:9", "9:16"],
    },
    exclusiveModePairs: [["first_last", "reference"]],
    accountEnabled: true,
    health: { status: "healthy", checkedAtMs: 1 },
    ...overrides,
  });
}

function manifest(materials: MaterialManifest["materials"]): MaterialManifest {
  return { manifestId: "manifest-1", planId: "plan-1", planRevision: 3, materials };
}

function image(materialId: string, order: number, overrides: Record<string, unknown> = {}) {
  return {
    materialId,
    modality: "image" as const,
    semanticRole: "identity" as const,
    subjectIds: ["lin"],
    required: false,
    order,
    contentHash: `sha-${materialId}`,
    ...overrides,
  };
}

describe("production prompt compiler", () => {
  it("is deterministic and preserves exact plan wording and ordered bindings", () => {
    const input = {
      planSlice: slice,
      manifest: manifest([image("lin-front", 2), image("rooftop", 1, { semanticRole: "scene" })]),
      profile: profile(),
      planRef: { planId: "plan-1", revision: 3 },
      groupId: "group-1",
      targetDurationMs: 8000,
      resolution: "768P",
      aspectRatio: "16:9",
      generateAudio: true,
    };
    const first = compileGenerationRequest(input);
    const second = compileGenerationRequest(input);
    expect(first).toEqual(second);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.prompt).toContain(slice.goal);
    expect(first.value.references.map((reference) => reference.materialId)).toEqual([
      "rooftop",
      "lin-front",
    ]);
    expect(first.value.body).toMatchObject({
      model: "MiniMax-H3",
      duration: 8,
      resolution: "768P",
      ratio: "16:9",
    });
    expect(first.value.body).not.toHaveProperty("negative_prompt");
    expect(first.value.snapshot.canonicalHash).toMatch(/^stable_/);
  });

  it("uses H3 rewrite sections only for a local h3_rewrite profile", () => {
    const result = compileGenerationRequest({
      planSlice: slice,
      manifest: manifest([image("lin", 1, { required: true })]),
      profile: profile({
        profileId: "comfyui_local:comfyui-minimax-h3-ref2va",
        provider: "comfyui",
        service: "comfyui_local",
        modelId: "comfyui-minimax-h3-ref2va",
        promptStage: "h3_rewrite",
        workflow: { workflowId: "wf", workflowHash: "wf-sha", nodeMappingVersion: "nodes-1" },
      }),
      mode: "reference",
      targetDurationMs: 5000,
      resolution: "768P",
      aspectRatio: "16:9",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    for (const heading of [
      "subject_definitions:",
      "summary:",
      "retention_analysis:",
      "detailed_description:",
      "overall_soundscape:",
      "non_diegetic_music:",
    ]) {
      expect(result.value.prompt).toContain(heading);
    }
    expect(result.value.snapshot.prompt.stage).toBe("h3_rewrite");
    expect(result.value.snapshot.workflowHash).toBe("wf-sha");
  });

  it("uses the local H3 Base three-section shape for text and frame modes", () => {
    const result = compileGenerationRequest({
      planSlice: slice,
      manifest: manifest([]),
      profile: profile({
        profileId: "comfyui_local:comfyui-minimax-h3-fl2va",
        provider: "comfyui",
        service: "comfyui_local",
        modelId: "comfyui-minimax-h3-fl2va",
        promptStage: "h3_rewrite",
        workflow: { workflowId: "wf", workflowHash: "wf-sha", nodeMappingVersion: "nodes-1" },
      }),
      mode: "text",
      targetDurationMs: 5000,
      resolution: "768P",
      aspectRatio: "16:9",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.prompt).toContain("integrated_multimodal_description:");
    expect(result.value.prompt).toContain("overall_soundscape:");
    expect(result.value.prompt).toContain("non_diegetic_music:");
    expect(result.value.prompt).not.toContain("subject_definitions:");
    expect(result.value.preservedConstraints).toContain(
      "H3 Base three-section structure is selected once from profile.promptStage and mode",
    );
  });

  it("returns replan when a required reference exceeds the model capacity", () => {
    const result = compileGenerationRequest({
      planSlice: slice,
      manifest: manifest([
        image("required-1", 1, { required: true }),
        image("required-2", 2, { required: true }),
      ]),
      profile: profile({
        constraints: {
          minDurationMs: 4000,
          maxDurationMs: 15000,
          maxImages: 1,
          maxVideos: 0,
          maxAudios: 0,
          maxTotalReferences: 1,
          audio: "optional",
          resolutions: ["768P"],
          aspectRatios: ["16:9"],
        },
      }),
      targetDurationMs: 5000,
    });
    expect(result).toMatchObject({ ok: false, code: "reference_unavailable" });
    if (result.ok) return;
    expect(result.details).toMatchObject({ materialIds: ["required-2"] });
  });

  it("gives required material capacity before earlier optional material", () => {
    const result = compileProductionRequest({
      planRef: { planId: "plan-1", revision: 3 },
      groupId: "group-1",
      slice,
      manifest: manifest([
        image("optional-first", 1),
        image("required-later", 2, { required: true }),
      ]),
      profile: profile({
        constraints: {
          minDurationMs: 4000,
          maxDurationMs: 15000,
          maxImages: 1,
          maxVideos: 0,
          maxAudios: 0,
          maxTotalReferences: 1,
          audio: "optional",
          resolutions: ["768P"],
          aspectRatios: ["16:9"],
        },
      }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.references.map((reference) => reference.materialId)).toEqual([
      "required-later",
    ]);
    expect(result.value.optionalReductions).toContainEqual(
      expect.objectContaining({ materialId: "optional-first" }),
    );
  });

  it("keeps a native audio reference in manifest order when the Ark profile admits it", () => {
    const result = compileGenerationRequest({
      planSlice: slice,
      manifest: manifest([
        image("lin", 1, { required: true }),
        {
          materialId: "rain-audio",
          modality: "audio",
          semanticRole: "audio_follow",
          subjectIds: [],
          required: true,
          order: 2,
          contentHash: "sha-rain-audio",
        },
      ]),
      profile: profile({
        profileId: "volcengine_ark:doubao-seedance-2-5-260628",
        provider: "volcengine",
        service: "volcengine_ark",
        modelId: "doubao-seedance-2-5-260628",
        modes: ["text", "first", "last", "first_last", "reference", "edit", "extend"],
        constraints: {
          minDurationMs: 4000,
          maxDurationMs: 30000,
          maxImages: 30,
          maxVideos: 10,
          maxAudios: 10,
          maxTotalReferences: 50,
          audio: "optional",
          resolutions: ["480p", "720p", "1080p"],
          aspectRatios: ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
        },
      }),
      mode: "reference",
      targetDurationMs: 8000,
      resolution: "720p",
      aspectRatio: "16:9",
      generateAudio: true,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.references.map((reference) => reference.materialId)).toEqual([
      "lin",
      "rain-audio",
    ]);
    expect(result.value.body.content).toEqual([
      expect.objectContaining({ type: "text" }),
      expect.objectContaining({ type: "image_url", material_id: "lin" }),
      expect.objectContaining({ type: "audio_url", material_id: "rain-audio" }),
    ]);
  });

  it("validates a locked manual prompt without replacing the compiled body", () => {
    const result = compileGenerationRequest({
      planSlice: slice,
      manifest: manifest([]),
      profile: profile(),
      targetDurationMs: 5000,
      manualPrompt: { locked: true, text: "manual divergent text" },
    });
    expect(result).toMatchObject({ ok: false, code: "invalid_input" });
  });

  it("rejects a port request without the plan-bound slice instead of inventing prompt text", () => {
    const result = compileProductionRequest({
      planRef: { planId: "plan-1", revision: 3 },
      groupId: "group-1",
      manifest: manifest([]),
      profile: profile(),
    });
    expect(result).toMatchObject({ ok: false, code: "invalid_input" });
    if (result.ok) return;
    expect(result.message).toContain("requires a bound PlanSlice");
  });

  it("keeps the active model skills and resources as compiler-facing fixtures", () => {
    const seedance = skillResource("creative-techniques/seedance-prompting/SKILL.md");
    const universal = skillResource("creative-techniques/video-gen-prompting/SKILL.md");
    const h3 = skillResource("media-knowledge/minimax-h3/SKILL.md");
    const seedanceAlias = skillResource("media-knowledge/seedance-2-0/SKILL.md");
    const base = skillResource("media-knowledge/minimax-h3/references/base-prompt.md");
    const reference = skillResource("media-knowledge/minimax-h3/references/reference-prompt.md");

    for (const skill of [seedance, universal, h3, seedanceAlias]) {
      expect(skill).toContain("productionPromptCompiler");
      expect(skill).toContain("## Runtime Tool Use");
      expect(skill).toContain("read_project_state({");
      expect(skill).toContain("read_skill_resource({");
    }
    expect(h3).toContain("promptStage");
    expect(base).toContain("integrated_multimodal_description");
    expect(reference).toContain("subject_definitions");
    expect(reference).toContain("non_diegetic_music");
  });
});
