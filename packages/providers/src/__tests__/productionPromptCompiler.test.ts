/**
 * 生产提示词编译器与请求快照的守护（`compileGenerationRequest` / `compileProductionRequest`）。
 *
 * 守护的契约：同一输入编译两次结果完全相同，plan 措辞原样进提示词、参考素材按
 * (order, materialId) 排序；`promptStage` 决定段落结构（H3 云走 creative_instruction、
 * 本地 `h3_rewrite` 走官方六段）；carrier plan 给出的选择必须被消费（含
 * `optionalReductions` 与 `preservedConstraints`），没有 plan 时不得猜出 profile 未声明的
 * mode；locked 的手工提示词与缺 PlanSlice 的 port 请求都按 `invalid_input` 拒绝，不编造文本。
 *
 * 为何有一处读文件而不是纯运行时断言：那条测试要确认技能库（`packages/skills/library/**`）
 * 里的 SKILL.md 与 references 仍写着编译器依赖的段落名与工具名——这些是给模型看的文本契约，
 * 只能读文件比对，跑编译器看不出文档被改坏。
 * fixture 的 materialId、`sha-*` 哈希与 storyboardId 都是固定字面量，无随机数与时钟依赖。
 * @see docs/designs/2026-09-21-小说到连续剧视觉一致性闭环.md（D-008、D-009）
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  type CapabilityProfile,
  CapabilityProfileSchema,
  type MaterialManifest,
  type MaterialRef,
  type PlanSlice,
  computeSnapshotCanonicalHash,
} from "@muvka/shared";
import { describe, expect, it } from "vitest";
import {
  type ContinuityCarrierPlan,
  type ContinuityKeyframeCandidate,
  planContinuityCarriers,
} from "../continuityCarrierPlanner.js";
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

/** 一条显式声明角色的语义图像素材（D-008 的 MaterialManifest 角色表）。 */
function semantic(
  materialId: string,
  order: number,
  semanticRole: MaterialRef["semanticRole"],
  subjectId: string,
  required = true,
): MaterialRef {
  return {
    materialId,
    modality: "image",
    semanticRole,
    subjectIds: [subjectId],
    required,
    order,
    contentHash: `sha-${materialId}`,
  };
}

/** 仿 Vidu / H3-Max 的仅帧部署：完全不声明参考图载体。 */
function frameOnlyProfile(overrides: Record<string, unknown> = {}): CapabilityProfile {
  return profile({
    profileId: "minimax_h3_v2:MiniMax-H3-Max",
    modelId: "MiniMax-H3-Max",
    modes: ["text", "first", "last", "first_last"],
    exclusiveModePairs: [],
    ...overrides,
  });
}

function keyframe(
  overrides: Partial<ContinuityKeyframeCandidate> = {},
): ContinuityKeyframeCandidate {
  return {
    storyboardId: "sb-shot-1",
    contentHash: "sha-keyframe-1",
    subjectIds: ["lin"],
    gatePassed: true,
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

  it("referenceBindings=omit 不把 materialId 清单写进模型文本，素材仍随请求发出", () => {
    const input = {
      planSlice: slice,
      manifest: manifest([image("lin-front", 2), image("rooftop", 1, { semanticRole: "scene" })]),
      profile: profile(),
      planRef: { planId: "plan-1", revision: 3 },
      groupId: "group-1",
      targetDurationMs: 8000,
      resolution: "768P",
      aspectRatio: "16:9",
    };
    const listed = compileGenerationRequest(input);
    const omitted = compileGenerationRequest({ ...input, referenceBindings: "omit" });
    expect(listed.ok && omitted.ok).toBe(true);
    if (!listed.ok || !omitted.ok) return;
    // 默认保持原行为：清单在，供需要它的云厂商 provider 使用。
    expect(listed.value.prompt).toContain("Reference bindings:");
    // ComfyUI 不认识 mat_ id，只会把它们念出来或画出来。
    expect(omitted.value.prompt).not.toContain("Reference bindings");
    expect(omitted.value.prompt).not.toContain("lin-front");
    expect(omitted.value.prompt).toBe(`${slice.goal}

Context: ${slice.contextNotes}`);
    expect(omitted.value.references.map((reference) => reference.materialId)).toEqual([
      "rooftop",
      "lin-front",
    ]);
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
    const seedance = skillResource("generation-prompting/seedance-prompting/SKILL.md");
    const kling = skillResource("generation-prompting/kling-prompting/SKILL.md");
    const vidu = skillResource("generation-prompting/vidu-q3-prompting/SKILL.md");
    const wan = skillResource("generation-prompting/wan-video-prompting/SKILL.md");
    const seedream = skillResource("generation-prompting/seedream-image-prompting/SKILL.md");
    const qwenImage = skillResource("generation-prompting/qwen-image-prompting/SKILL.md");
    const universal = skillResource("generation-prompting/video-gen-prompting/SKILL.md");
    const h3 = skillResource("generation-prompting/minimax-h3/SKILL.md");
    const base = skillResource("generation-prompting/minimax-h3/references/base-prompt.md");
    const reference = skillResource(
      "generation-prompting/minimax-h3/references/reference-prompt.md",
    );

    for (const skill of [seedance, kling, vidu, wan, seedream, qwenImage, universal, h3]) {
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

  // ── D-009 载体消费：mode 与选材以 plan 决定结果的形式传入 ─────────────────────────────────

  describe("carrier plan consumption", () => {
    it("consumes a planner-decided reference plan and keeps identity/scene/prop/style roles", () => {
      const declared = manifest([
        semantic("mat-noir", 1, "style", "style-noir", false),
        semantic("mat-rooftop", 2, "scene", "scene-rooftop"),
        image("mat-lin", 3, { subjectIds: ["char-lin"], required: true }),
        semantic("mat-compass", 4, "prop", "prop-compass"),
      ]);
      const planned = planContinuityCarriers({ manifest: declared, profile: profile() });
      expect(planned.ok).toBe(true);
      if (!planned.ok) return;
      const result = compileGenerationRequest({
        planSlice: slice,
        manifest: declared,
        profile: profile(),
        carrierPlan: planned.value,
        targetDurationMs: 5000,
        resolution: "768P",
        aspectRatio: "16:9",
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.mode).toBe("reference");
      expect(result.value.continuity.source).toBe("carrier_plan");
      expect(result.value.continuity.keyframeCarrierUsed).toBe(false);
      expect(
        result.value.references.map((reference) => [
          reference.materialId,
          reference.semanticRole,
          reference.providerRole,
        ]),
      ).toEqual([
        ["mat-noir", "style", "reference_image"],
        ["mat-rooftop", "scene", "reference_image"],
        ["mat-lin", "identity", "reference_image"],
        ["mat-compass", "prop", "reference_image"],
      ]);
      expect(result.value.continuity.coverage["prop-compass"]).toEqual({
        subjectId: "prop-compass",
        kind: "material",
        materialId: "mat-compass",
      });
      expect(result.value.continuity.requiredSubjects).toEqual([
        "char-lin",
        "prop-compass",
        "scene-rooftop",
      ]);
      expect(result.value.preservedConstraints).toEqual(
        expect.arrayContaining([
          "carrier mode reference and material selection came from the D-009 carrier plan, never from scanning the manifest for media",
          "required subject prop-compass is carried by material mat-compass",
        ]),
      );
      expect(result.value.snapshot.references).toEqual(result.value.references);
    });

    it("sends a validated keyframe as one carrier instead of fabricating per-subject references", () => {
      const result = compileGenerationRequest({
        planSlice: slice,
        manifest: manifest([
          image("mat-lin", 1, { subjectIds: ["char-lin"], required: true }),
          semantic("mat-rooftop", 2, "scene", "scene-rooftop"),
          semantic("mat-compass", 3, "prop", "prop-compass"),
        ]),
        profile: frameOnlyProfile(),
        carrierPlanner: {
          keyframe: keyframe({ subjectIds: ["char-lin", "scene-rooftop", "prop-compass"] }),
        },
        targetDurationMs: 5000,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.mode).toBe("first");
      expect(result.value.references).toEqual([
        {
          materialId: "sb-shot-1",
          contentHash: "sha-keyframe-1",
          semanticRole: "first_frame",
          providerRole: "first_frame",
          subjectIds: ["char-lin", "prop-compass", "scene-rooftop"],
          order: 0,
        },
      ]);
      expect(result.value.continuity.keyframeCarrierUsed).toBe(true);
      expect(result.value.continuity.coverage["char-lin"]).toEqual({
        subjectId: "char-lin",
        kind: "keyframe",
        keyframeId: "sb-shot-1",
      });
      expect(result.value.snapshot.continuity).toMatchObject({
        requiredSubjects: ["char-lin", "prop-compass", "scene-rooftop"],
        dischargedByKeyframe: ["mat-compass", "mat-lin", "mat-rooftop"],
        coverage: expect.arrayContaining([
          { subjectId: "char-lin", kind: "keyframe", keyframeId: "sb-shot-1" },
          { subjectId: "prop-compass", kind: "keyframe", keyframeId: "sb-shot-1" },
          { subjectId: "scene-rooftop", kind: "keyframe", keyframeId: "sb-shot-1" },
        ]),
        keyframeCarrier: {
          storyboardId: "sb-shot-1",
          role: "first_frame",
          contentHash: "sha-keyframe-1",
          subjectIds: ["char-lin", "prop-compass", "scene-rooftop"],
        },
      });
      expect(result.value.snapshot.canonicalHash).toBe(
        computeSnapshotCanonicalHash(result.value.snapshot),
      );
      expect(result.value.continuity.dischargedByKeyframe).toEqual([
        "mat-lin",
        "mat-rooftop",
        "mat-compass",
      ]);
      expect(result.value.preservedConstraints).toContain(
        "required subject char-lin is carried by validated keyframe sb-shot-1",
      );
      expect(result.value.body.content).toEqual([
        expect.objectContaining({ type: "text" }),
        expect.objectContaining({
          type: "image_url",
          material_id: "sb-shot-1",
          role: "first_frame",
        }),
      ]);
    });

    it("carries a previous shot's last frame next to the keyframe as first_last", () => {
      const result = compileGenerationRequest({
        planSlice: slice,
        manifest: manifest([
          image("mat-lin", 1, { subjectIds: ["char-lin"], required: true }),
          image("mat-prev-last", 2, { semanticRole: "last_frame", subjectIds: [], required: true }),
        ]),
        profile: frameOnlyProfile(),
        carrierPlanner: { keyframe: keyframe({ subjectIds: ["char-lin"] }) },
        targetDurationMs: 5000,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.mode).toBe("first_last");
      expect(result.value.references.map((reference) => reference.providerRole)).toEqual([
        "first_frame",
        "last_frame",
      ]);
      expect(result.value.references.map((reference) => reference.materialId)).toEqual([
        "sb-shot-1",
        "mat-prev-last",
      ]);
    });

    it("takes the mode from the planner instead of inferring one from present media", () => {
      const declared = manifest([semantic("mat-noir", 1, "style", "style-noir", false)]);
      const planned = compileGenerationRequest({
        planSlice: slice,
        manifest: declared,
        profile: frameOnlyProfile(),
        carrierPlanner: {},
        targetDurationMs: 5000,
      });
      expect(planned.ok).toBe(true);
      if (!planned.ok) return;
      expect(planned.value.mode).toBe("text");
      expect(planned.value.references).toEqual([]);
      expect(planned.value.continuity.source).toBe("carrier_plan");
      expect(planned.value.optionalReductions).toEqual([
        {
          materialId: "mat-noir",
          reason: "text_mode_carries_no_media",
          message: "text mode carries no media references",
          source: "carrier_plan",
        },
      ]);
      expect(planned.value.preservedConstraints).toContain(
        "optional material reduced with a stated reason: mat-noir (text_mode_carries_no_media)",
      );
      // 同一份 manifest 没有 plan 时走旧的媒体扫描，会猜成 `reference`——
      // 而该 profile 并没有声明这个 mode，于是报 invalid_input。
      const legacy = compileGenerationRequest({
        planSlice: slice,
        manifest: declared,
        profile: frameOnlyProfile(),
        targetDurationMs: 5000,
      });
      expect(legacy).toMatchObject({ ok: false, code: "invalid_input" });
    });

    it("compiles a Seedance-style multi-reference plan with roles and order intact", () => {
      const result = compileGenerationRequest({
        planSlice: slice,
        manifest: manifest([
          semantic("mat-noir", 1, "style", "style-noir", false),
          semantic("mat-rooftop", 2, "scene", "scene-rooftop"),
          image("mat-lin", 3, { subjectIds: ["char-lin"], required: true }),
          semantic("mat-compass", 4, "prop", "prop-compass"),
        ]),
        profile: profile({
          profileId: "volcengine_ark:doubao-seedance-2-5-260628",
          provider: "volcengine",
          service: "volcengine_ark",
          modelId: "doubao-seedance-2-5-260628",
          modes: ["text", "first", "last", "first_last", "reference", "edit", "extend"],
          exclusiveModePairs: [],
          constraints: {
            minDurationMs: 4000,
            maxDurationMs: 30000,
            maxImages: 30,
            maxVideos: 10,
            maxAudios: 10,
            maxTotalReferences: 50,
            audio: "optional",
            resolutions: ["480p", "720p", "1080p"],
            aspectRatios: ["16:9", "9:16"],
          },
        }),
        carrierPlanner: {},
        targetDurationMs: 8000,
        resolution: "720p",
        aspectRatio: "16:9",
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.mode).toBe("reference");
      expect(result.value.body).toMatchObject({ omni_reference_task_type: "reference" });
      expect(result.value.body.content).toEqual([
        expect.objectContaining({ type: "text" }),
        expect.objectContaining({ type: "image_url", material_id: "mat-noir" }),
        expect.objectContaining({ type: "image_url", material_id: "mat-rooftop" }),
        expect.objectContaining({ type: "image_url", material_id: "mat-lin" }),
        expect.objectContaining({ type: "image_url", material_id: "mat-compass" }),
      ]);
    });

    it("fails with the planner's stable code when no carrier can hold the required closure", () => {
      const result = compileGenerationRequest({
        planSlice: slice,
        manifest: manifest([
          image("mat-lin", 1, { subjectIds: ["char-lin"], required: true }),
          semantic("mat-rooftop", 2, "scene", "scene-rooftop"),
        ]),
        profile: frameOnlyProfile({
          profileId: "vidu_ent_v2:viduq3-pro",
          provider: "vidu",
          service: "vidu_ent_v2",
          modelId: "viduq3-pro",
        }),
        carrierPlanner: { keyframe: keyframe({ subjectIds: ["char-lin"] }) },
        targetDurationMs: 5000,
      });
      expect(result).toMatchObject({
        ok: false,
        code: "reference_unavailable",
        recoverable: false,
      });
      if (result.ok) return;
      expect(result.details.carrierPlanCode).toBe("reference_capacity_insufficient");
      expect(result.details.requiredSubjects).toEqual(["char-lin", "scene-rooftop"]);
      expect(result.details.frameRejection).toBe("keyframe_does_not_cover_required_subjects");
    });

    it("rejects a carrier plan that leaves a required material without a carrier", () => {
      const handMade: ContinuityCarrierPlan = {
        mode: "reference",
        keyframeCarrierUsed: false,
        keyframeCarrier: null,
        selectedMaterialIds: ["mat-lin"],
        coverage: {
          "char-lin": { subjectId: "char-lin", kind: "material", materialId: "mat-lin" },
        },
        optionalReductions: [],
        dischargedByKeyframe: [],
        preservedConstraints: ["hand-authored plan"],
      };
      const result = compileGenerationRequest({
        planSlice: slice,
        manifest: manifest([
          image("mat-lin", 1, { subjectIds: ["char-lin"], required: true }),
          semantic("mat-rooftop", 2, "scene", "scene-rooftop"),
        ]),
        profile: profile(),
        carrierPlan: handMade,
        targetDurationMs: 5000,
      });
      expect(result).toMatchObject({
        ok: false,
        code: "reference_unavailable",
        recoverable: false,
      });
      if (result.ok) return;
      expect(result.details.materialIds).toEqual(["mat-rooftop"]);
      expect(result.details.carrierPlanVerdict).toBe("required_material_not_carried");
    });

    it("rejects a declared mode that contradicts the plan and a plan passed twice over", () => {
      const declared = manifest([
        image("mat-lin", 1, { subjectIds: ["char-lin"], required: true }),
      ]);
      const contradiction = compileGenerationRequest({
        planSlice: slice,
        manifest: declared,
        profile: profile(),
        carrierPlanner: {},
        mode: "first_last",
        targetDurationMs: 5000,
      });
      expect(contradiction).toMatchObject({ ok: false, code: "invalid_input" });
      if (contradiction.ok) return;
      expect(contradiction.details).toMatchObject({
        declaredMode: "first_last",
        planMode: "reference",
      });

      const planned = planContinuityCarriers({ manifest: declared, profile: profile() });
      expect(planned.ok).toBe(true);
      if (!planned.ok) return;
      const both = compileGenerationRequest({
        planSlice: slice,
        manifest: declared,
        profile: profile(),
        carrierPlan: planned.value,
        carrierPlanner: {},
        targetDurationMs: 5000,
      });
      expect(both).toMatchObject({ ok: false, code: "invalid_input" });
    });

    it("keeps the frozen hash stable and free of keyframe locations (D-013)", () => {
      const build = (imagePath?: string) =>
        compileGenerationRequest({
          planSlice: slice,
          manifest: manifest([image("mat-lin", 1, { subjectIds: ["char-lin"], required: true })]),
          profile: frameOnlyProfile(),
          carrierPlanner: {
            keyframe: keyframe({
              subjectIds: ["char-lin"],
              ...(imagePath === undefined ? {} : { imagePath }),
            }),
          },
          targetDurationMs: 5000,
        });
      const local = build("C:\\data-root\\storyboards\\shot-1.png");
      const signed = build("https://cdn.example.com/keyframe.png?token=secret-value");
      expect(local.ok && signed.ok).toBe(true);
      if (!local.ok || !signed.ok) return;
      expect(local.value.references).toEqual(signed.value.references);
      expect(local.value.snapshot.canonicalHash).toBe(signed.value.snapshot.canonicalHash);
      expect(local.value.continuity.keyframeCarrier?.imagePath).toBe(
        "C:\\data-root\\storyboards\\shot-1.png",
      );
      expect(JSON.stringify(local.value.snapshot)).not.toContain("data-root");
      expect(computeSnapshotCanonicalHash(local.value.snapshot)).toBe(
        local.value.snapshot.canonicalHash,
      );
      const repeated = build("C:\\data-root\\storyboards\\shot-1.png");
      if (!repeated.ok) return;
      expect(repeated.value.snapshot.canonicalHash).toBe(local.value.snapshot.canonicalHash);
    });

    it("returns the declared H3 deployment binding modes ref2va and fl2va", () => {
      const declared = manifest([
        image("mat-lin", 1, { subjectIds: ["char-lin"], required: true }),
      ]);
      const ref2va = compileGenerationRequest({
        planSlice: slice,
        manifest: declared,
        profile: profile({ modes: ["ref2va"], exclusiveModePairs: [], promptStage: "h3_rewrite" }),
        carrierPlanner: {},
        targetDurationMs: 5000,
        resolution: "768P",
        aspectRatio: "16:9",
      });
      expect(ref2va.ok).toBe(true);
      if (!ref2va.ok) return;
      expect(ref2va.value.mode).toBe("ref2va");
      expect(ref2va.value.prompt).toContain("subject_definitions:");
      expect(ref2va.value.references).toEqual([
        {
          materialId: "mat-lin",
          contentHash: "sha-mat-lin",
          semanticRole: "identity",
          providerRole: "reference_image",
          subjectIds: ["char-lin"],
          order: 1,
        },
      ]);

      const fl2va = compileGenerationRequest({
        planSlice: slice,
        manifest: declared,
        profile: profile({ modes: ["fl2va"], exclusiveModePairs: [], promptStage: "h3_rewrite" }),
        carrierPlanner: { keyframe: keyframe({ subjectIds: ["char-lin"] }) },
        targetDurationMs: 5000,
        resolution: "768P",
        aspectRatio: "16:9",
      });
      expect(fl2va.ok).toBe(true);
      if (!fl2va.ok) return;
      expect(fl2va.value.mode).toBe("fl2va");
      expect(fl2va.value.continuity.keyframeCarrierUsed).toBe(true);
      expect(fl2va.value.prompt).toContain("integrated_multimodal_description:");
      expect(fl2va.value.prompt).not.toContain("subject_definitions:");
    });

    it("marks the legacy path's carrier provenance when no plan is supplied", () => {
      const result = compileProductionRequest({
        planRef: { planId: "plan-1", revision: 3 },
        groupId: "group-1",
        slice,
        manifest: manifest([image("mat-lin", 1, { subjectIds: ["char-lin"], required: true })]),
        profile: profile(),
        targetDurationMs: 5000,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.mode).toBe("reference");
      expect(result.value.continuity).toMatchObject({
        source: "compiler_legacy",
        mode: "reference",
        keyframeCarrierUsed: false,
        keyframeCarrier: null,
        dischargedByKeyframe: [],
      });
      expect(result.value.continuity.coverage["char-lin"]).toEqual({
        subjectId: "char-lin",
        kind: "material",
        materialId: "mat-lin",
      });
      expect(result.value.preservedConstraints).toContain(
        "required subject char-lin is carried by material mat-lin",
      );
    });

    it("accepts a decided plan and planner inputs through the port-shaped entry", () => {
      const declared = manifest([
        image("mat-lin", 1, { subjectIds: ["char-lin"], required: true }),
      ]);
      const planned = planContinuityCarriers({
        manifest: declared,
        profile: frameOnlyProfile(),
        keyframe: keyframe({ subjectIds: ["char-lin"] }),
      });
      expect(planned.ok).toBe(true);
      if (!planned.ok) return;
      const result = compileProductionRequest({
        planRef: { planId: "plan-1", revision: 3 },
        groupId: "group-1",
        slice,
        manifest: declared,
        profile: frameOnlyProfile(),
        carrierPlan: planned.value,
        targetDurationMs: 5000,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.mode).toBe("first");
      expect(result.value.references.map((reference) => reference.providerRole)).toEqual([
        "first_frame",
      ]);
      expect(result.value.continuity.source).toBe("carrier_plan");
    });
  });
});
