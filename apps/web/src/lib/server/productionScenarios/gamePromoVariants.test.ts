/**
 * `gamePromoVariants` 场景模块的用例：主片 + 变体交付物的计划推导与质量要求。
 *
 * 夹具 `mainFilmWithVariants` 给一个主片交付物（`gvar_main`）和两个变体（`hook_b` 横版、
 * `portrait` 竖版），两个分组共用同一个身份锚点 `gvar_anc_hero`；变体分组用 `edit` 模式，
 * 所以计划要求里它必须继承主片的锚点与 facts。`emptySources` 表示素材目录为空。
 */

import type { CreativePlan, SourceCatalog } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { gamePromoVariantsModule } from "./gamePromoVariants";

function mainFilmWithVariants(overrides?: Record<string, unknown>): CreativePlan {
  return {
    format: "creative_plan_v1",
    schemaVersion: 1,
    projectId: "proj_game_var_1",
    planId: "plan_game_var_1",
    revision: 2,
    scenario: "game_promo",
    brief: {
      idea: "新英雄连招展示及其多版本变体",
      source: { kind: "idea" },
      goal: "主片 + 2个变体版本",
      contentLocale: "zh-CN",
    },
    facts: [
      {
        id: "gvar_fact_1",
        value: "三段位移无缝连招",
        source: "开发文档",
        status: "verified",
      },
    ],
    anchors: [
      {
        id: "gvar_anc_hero",
        kind: "identity",
        assetId: "asset_hero_7",
        revision: 1,
        contentHash: "sha256_hero_variant",
        immutableParts: ["armor_silhouette"],
        mutableParts: ["pose"],
      },
    ],
    story: {
      primaryGoal: "展示新英雄连招",
      sellingPoint: "三段位移",
      scenes: [
        {
          id: "gvar_scene_1",
          kind: "real_gameplay_proof",
          description: "实机连招完整展示",
          proofAssetId: "asset_capture_v1",
        },
        {
          id: "gvar_scene_2",
          kind: "concept",
          description: "概念镜头",
        },
      ],
      cta: { text: "立即体验" },
    },
    shots: [
      {
        id: "gvar_shot_1",
        sceneId: "gvar_scene_1",
        goal: "",
        action: "实机连招",
        lineIds: [],
        timing: { durationMs: 8000 },
      },
      {
        id: "gvar_shot_2",
        sceneId: "gvar_scene_2",
        goal: "",
        action: "概念展示",
        lineIds: [],
        timing: { durationMs: 3000 },
      },
      {
        id: "gvar_shot_3",
        sceneId: "gvar_scene_1",
        goal: "",
        action: "实机连招变体",
        lineIds: [],
        timing: { durationMs: 6000 },
      },
    ],
    groups: [
      {
        id: "gvar_grp_main",
        shotIds: ["gvar_shot_1", "gvar_shot_2"],
        mode: "reference",
        targetDurationMs: 11000,
        anchorIds: ["gvar_anc_hero"],
      },
      {
        id: "gvar_grp_var",
        shotIds: ["gvar_shot_3"],
        mode: "edit",
        targetDurationMs: 6000,
        anchorIds: ["gvar_anc_hero"],
      },
    ],
    deliverables: [
      {
        id: "gvar_main",
        kind: "main",
        order: 0,
        requiredShotIds: ["gvar_shot_1", "gvar_shot_2"],
        requiredLayers: ["cta_overlay"],
        audio: { music: true },
        spec: { widthPx: 1920, heightPx: 1080, container: "mp4" },
        required: true,
      },
      {
        id: "gvar_var_hook",
        kind: "variant",
        variant: "hook_b",
        order: 1,
        requiredShotIds: ["gvar_shot_3"],
        requiredLayers: ["cta_overlay"],
        audio: { music: true },
        spec: { widthPx: 1920, heightPx: 1080, container: "mp4" },
        required: true,
      },
      {
        id: "gvar_var_portrait",
        kind: "variant",
        variant: "portrait",
        order: 2,
        requiredShotIds: ["gvar_shot_3"],
        requiredLayers: ["cta_overlay"],
        audio: { music: true },
        spec: { widthPx: 1080, heightPx: 1920, container: "mp4" },
        required: true,
      },
    ],
    ...overrides,
  } as unknown as CreativePlan;
}

const emptySources: SourceCatalog = {
  trustedAssetIds: {},
  novelIds: [],
  verifiedFactIds: [],
  unknownFactIds: [],
};

describe("gamePromoVariants module (K-03)", () => {
  it("accepts a plan with main film and 2 variants", () => {
    const plan = mainFilmWithVariants();
    const validation = gamePromoVariantsModule.validate(plan, emptySources);
    expect(validation.ok).toBe(true);
    if (validation.ok) {
      expect(validation.value.valid).toBe(true);
      expect(validation.value.errors).toHaveLength(0);
    }
  });

  it("rejects variants without a main film deliverable", () => {
    const plan = mainFilmWithVariants({
      deliverables: [
        {
          id: "gvar_var_only",
          kind: "variant",
          variant: "hook_b",
          order: 0,
          requiredShotIds: ["gvar_shot_3"],
          spec: { widthPx: 1920, heightPx: 1080, container: "mp4" },
          required: true,
        },
      ],
    });
    const validation = gamePromoVariantsModule.validate(plan, emptySources);
    expect(validation.ok).toBe(true);
    if (validation.ok) {
      expect(validation.value.valid).toBe(false);
      expect(validation.value.errors[0]?.message).toContain("main film");
    }
  });

  it("detects variant with no shots assigned as incomplete", () => {
    const plan = mainFilmWithVariants({
      deliverables: [
        {
          id: "gvar_main",
          kind: "main",
          order: 0,
          requiredShotIds: ["gvar_shot_1"],
          spec: { widthPx: 1920, heightPx: 1080, container: "mp4" },
          required: true,
        },
        {
          id: "gvar_var_empty",
          kind: "variant",
          variant: "landscape",
          order: 1,
          requiredShotIds: [],
          spec: { widthPx: 1920, heightPx: 1080, container: "mp4" },
          required: true,
        },
      ],
    });
    const validation = gamePromoVariantsModule.validate(plan, emptySources);
    expect(validation.ok).toBe(true);
    if (validation.ok) {
      expect(validation.value.valid).toBe(false);
      expect(validation.value.errors.some((e) => e.message.includes("no shots assigned"))).toBe(
        true,
      );
    }
  });

  it("requires dialogue audio for language_dub variants", () => {
    const plan = mainFilmWithVariants({
      deliverables: [
        {
          id: "gvar_main",
          kind: "main",
          order: 0,
          requiredShotIds: ["gvar_shot_1"],
          spec: { widthPx: 1920, heightPx: 1080, container: "mp4" },
          required: true,
        },
        {
          id: "gvar_dub",
          kind: "variant",
          variant: "dub_en",
          order: 1,
          requiredShotIds: ["gvar_shot_1"],
          audio: { dialogue: false, subtitles: false },
          spec: { widthPx: 1920, heightPx: 1080, container: "mp4" },
          required: true,
        },
      ],
    });
    const validation = gamePromoVariantsModule.validate(plan, emptySources);
    expect(validation.ok).toBe(true);
    if (validation.ok) {
      expect(validation.value.valid).toBe(false);
      expect(validation.value.errors.some((e) => e.message.includes("dialogue audio"))).toBe(true);
    }
  });

  it("requires subtitles for language_subtitle variants", () => {
    const plan = mainFilmWithVariants({
      deliverables: [
        {
          id: "gvar_main",
          kind: "main",
          order: 0,
          requiredShotIds: ["gvar_shot_1"],
          spec: { widthPx: 1920, heightPx: 1080, container: "mp4" },
          required: true,
        },
        {
          id: "gvar_sub",
          kind: "variant",
          variant: "subtitle_zh",
          order: 1,
          requiredShotIds: ["gvar_shot_1"],
          audio: { subtitles: false },
          spec: { widthPx: 1920, heightPx: 1080, container: "mp4" },
          required: true,
        },
      ],
    });
    const validation = gamePromoVariantsModule.validate(plan, emptySources);
    expect(validation.ok).toBe(true);
    if (validation.ok) {
      expect(validation.value.valid).toBe(false);
      expect(validation.value.errors.some((e) => e.message.includes("subtitle audio"))).toBe(true);
    }
  });

  it("rejects non-game_promo scenarios", () => {
    const plan = mainFilmWithVariants({ scenario: "comic_drama" });
    const validation = gamePromoVariantsModule.validate(plan, emptySources);
    expect(validation.ok).toBe(true);
    if (validation.ok) {
      expect(validation.value.valid).toBe(false);
      expect(validation.value.errors[0]?.code).toBe("invalid_input");
    }
  });

  it("registers variant-specific quality requirements", () => {
    const plan = mainFilmWithVariants();
    const quality = gamePromoVariantsModule.qualityRequirements(plan);
    expect(quality.ok).toBe(true);
    if (quality.ok) {
      const ids = quality.value.map((r) => r.requirementId);
      expect(ids).toContain("game_variant_fact_inheritance");
      expect(ids).toContain("game_variant_ui_legibility");
      expect(ids).toContain("game_variant_card_text_accuracy");
      expect(ids).toContain("game_variant_shared_fingerprint");
      expect(ids).toContain("game_proof_is_real_capture");
    }
  });

  it("plan requirements inherit anchors and facts from main film", () => {
    const plan = mainFilmWithVariants();
    const reqs = gamePromoVariantsModule.planRequirements(plan, {
      imageModelAvailable: true,
      videoModes: ["text", "reference", "edit"],
    });
    expect(reqs.ok).toBe(true);
    if (reqs.ok) {
      // 变体分组要继承主片的锚点，否则各变体的角色形象会各画各的
      const variantGroup = reqs.value.groups.find((g) => g.groupId === "gvar_grp_var");
      expect(variantGroup).toBeDefined();
      expect(variantGroup?.requiredAnchorIds).toContain("gvar_anc_hero");
      expect(variantGroup?.notes.some((n) => n.includes("inherits facts and anchors"))).toBe(true);
    }
  });

  it("warns when batch size exceeds recommended limit", () => {
    const plan = mainFilmWithVariants({
      deliverables: [
        {
          id: "gvar_main",
          kind: "main",
          order: 0,
          requiredShotIds: ["gvar_shot_1"],
          spec: { widthPx: 1920, heightPx: 1080, container: "mp4" },
          required: true,
        },
        ...Array.from({ length: 6 }, (_, i) => ({
          id: `gvar_var_${i}`,
          kind: "variant" as const,
          variant: `hook_${i}`,
          order: i + 1,
          requiredShotIds: ["gvar_shot_1"],
          spec: { widthPx: 1920, heightPx: 1080, container: "mp4" },
          required: true,
        })),
      ],
    });
    const reqs = gamePromoVariantsModule.planRequirements(plan, {
      imageModelAvailable: true,
      videoModes: ["text", "reference"],
    });
    expect(reqs.ok).toBe(true);
    if (reqs.ok) {
      expect(reqs.value.capabilityNotes.some((n) => n.includes("exceeds recommended limit"))).toBe(
        true,
      );
    }
  });

  it("variants share material fingerprints with the main film", () => {
    const plan = mainFilmWithVariants();
    const quality = gamePromoVariantsModule.qualityRequirements(plan);
    expect(quality.ok).toBe(true);
    if (quality.ok) {
      const fingerprintReq = quality.value.find(
        (r) => r.requirementId === "game_variant_shared_fingerprint",
      );
      expect(fingerprintReq).toBeDefined();
      expect(fingerprintReq!.required).toBe(true);
      expect(fingerprintReq!.targetIds).toContain("gvar_anc_hero");
    }
  });

  it("accepts a plan with main film only and no variants", () => {
    const plan = mainFilmWithVariants({
      deliverables: [
        {
          id: "gvar_main_only",
          kind: "main",
          order: 0,
          requiredShotIds: ["gvar_shot_1"],
          spec: { widthPx: 1920, heightPx: 1080, container: "mp4" },
          required: true,
        },
      ],
    });
    const validation = gamePromoVariantsModule.validate(plan, emptySources);
    expect(validation.ok).toBe(true);
    if (validation.ok) {
      expect(validation.value.valid).toBe(true);
    }
  });
});
