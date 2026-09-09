import type { CreativePlan, SourceCatalog } from "@markartland/shared";
import { validateCreativePlan } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import {
  adSeriesPlan,
  comicDramaPlan,
} from "../../../../../../packages/shared/src/__tests__/fixtures/creativePlanFixtures.js";
import { comicDramaModule } from "./comicDrama";
import { gamePromoModule } from "./gamePromo";
import { productPromoModule } from "./productPromo";

function asPlan(raw: Record<string, unknown>): CreativePlan {
  return raw as CreativePlan;
}

const emptySources: SourceCatalog = {
  trustedAssetIds: {},
  novelIds: [],
  verifiedFactIds: [],
  unknownFactIds: [],
};

describe("统一制作验收：商品外观来源", () => {
  function validProductPlan(): CreativePlan {
    const fixture = adSeriesPlan();
    const result = validateCreativePlan({
      ...fixture,
      brief: { ...fixture.brief, source: { kind: "idea" } },
      facts: fixture.facts.map((fact) =>
        fact.id === "pfact_1" ? { ...fact, status: "verified" } : fact,
      ),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    return result.value;
  }

  it("已核实的材质事实不能替代真实商品外观媒体", () => {
    const result = productPromoModule.validate(validProductPlan(), emptySources);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.value.valid).toBe(false);
    expect(result.value.errors.some((error) => error.code === "reference_unavailable")).toBe(true);
  });

  it("其他商品的可信素材不能为当前商品外观背书", () => {
    const result = productPromoModule.validate(validProductPlan(), {
      ...emptySources,
      trustedAssetIds: { unrelated_product: "different_product_hash" },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.value.valid).toBe(false);
    expect(result.value.errors.some((error) => error.code === "reference_unavailable")).toBe(true);
  });
});

describe("comicDrama module (J-01)", () => {
  it("accepts an original idea plan with no novel prerequisite", () => {
    const plan = asPlan(
      comicDramaPlan({ brief: { ...comicDramaPlan().brief, source: { kind: "idea" } } }),
    );
    const validation = comicDramaModule.validate(plan, emptySources);
    expect(validation).toMatchObject({ ok: true });
    if (validation.ok) expect(validation.value.valid).toBe(true);
  });

  it("requires the adaptation novel to exist in the project sources", () => {
    const plan = asPlan(comicDramaPlan());
    const missing = comicDramaModule.validate(plan, emptySources);
    if (missing.ok) {
      expect(missing.value.valid).toBe(false);
      expect(missing.value.errors[0]?.code).toBe("reference_unavailable");
    }
    const present = comicDramaModule.validate(plan, { ...emptySources, novelIds: ["novel_1"] });
    if (present.ok) expect(present.value.valid).toBe(true);
  });

  it("never invents provenance for adaptation facts", () => {
    const raw = comicDramaPlan() as Record<string, unknown>;
    const facts = raw.facts as Array<Record<string, unknown>>;
    facts[0]!.status = "verified";
    facts[0]!.source = "";
    const result = comicDramaModule.validate(asPlan(raw), {
      ...emptySources,
      novelIds: ["novel_1"],
    });
    if (result.ok) {
      expect(result.value.valid).toBe(false);
      expect(result.value.errors[0]?.message).toContain("cannot invent provenance");
    }
  });

  it("plans identity-carrying generation and requires verbatim dialogue quality", () => {
    const plan = asPlan(comicDramaPlan());
    const requirements = comicDramaModule.planRequirements(plan, {
      imageModelAvailable: true,
      videoModes: ["text", "reference"],
    });
    expect(requirements.ok).toBe(true);
    if (requirements.ok) {
      expect(requirements.value.groups[0]?.requiredAnchorIds).toContain("anc_face_1");
    }
    const quality = comicDramaModule.qualityRequirements(plan);
    expect(quality.ok).toBe(true);
    if (quality.ok) {
      const kinds = quality.value.map((requirement) => requirement.requirementId);
      expect(kinds).toContain("comic_verbatim_dialogue");
      expect(kinds).toContain("comic_identity_consistency");
    }
  });
});

describe("gamePromo module (K-01)", () => {
  const gamePlan = comicDramaPlan({
    projectId: "proj_game_1",
    planId: "plan_game_1",
    scenario: "game_promo",
    brief: {
      idea: "真实连招展示",
      source: { kind: "idea" },
      goal: "30秒主片",
      contentLocale: "zh-CN",
    },
    story: {
      primaryGoal: "展示连招",
      sellingPoint: "三段位移",
      scenes: [
        {
          id: "gscene_1",
          kind: "real_gameplay_proof",
          description: "实机三段连招",
          proofAssetId: "asset_capture_1",
        },
        { id: "gscene_2", kind: "concept", description: "概念演出" },
      ],
      cta: { text: "9月30日上线" },
    },
    shots: [
      {
        id: "gshot_1",
        sceneId: "gscene_1",
        action: "实机展示",
        goal: "",
        lineIds: [],
        cameraIntent: "",
        timing: { durationMs: 4000 },
      },
      {
        id: "gshot_2",
        sceneId: "gscene_2",
        action: "概念远眺",
        goal: "",
        lineIds: [],
        cameraIntent: "",
        timing: { durationMs: 3000 },
      },
    ],
    groups: [
      { id: "ggrp_1", shotIds: ["gshot_1"], mode: "text", targetDurationMs: 4000, anchorIds: [] },
      { id: "ggrp_2", shotIds: ["gshot_2"], mode: "text", targetDurationMs: 3000, anchorIds: [] },
    ],
    deliverables: [
      {
        id: "gdlv_1",
        kind: "main",
        order: 0,
        requiredShotIds: ["gshot_1", "gshot_2"],
        requiredLayers: ["cta_overlay"],
        spec: { widthPx: 1920, heightPx: 1080, container: "mp4" },
        required: true,
      },
    ],
  }) as CreativePlan;

  it("requires trusted capture for real gameplay proof and forbids concept impostors", () => {
    const missing = gamePromoModule.validate(gamePlan, emptySources);
    if (missing.ok) {
      expect(missing.value.valid).toBe(false);
      expect(missing.value.errors[0]?.message).toContain("trusted capture");
    }
    const ok = gamePromoModule.validate(gamePlan, {
      ...emptySources,
      trustedAssetIds: { asset_capture_1: "sha256_capture" },
    });
    if (ok.ok) expect(ok.value.valid).toBe(true);
  });

  it("keeps unknown launch facts out of claims", () => {
    const raw = gamePlan as unknown as Record<string, unknown>;
    const rawPlan = JSON.parse(JSON.stringify(raw)) as Record<string, unknown>;
    rawPlan.facts = [{ id: "fact_date", value: "上线日期未定", source: "", status: "unknown" }];
    const result = gamePromoModule.validate(rawPlan as CreativePlan, {
      ...emptySources,
      trustedAssetIds: { asset_capture_1: "sha256_capture" },
    });
    if (result.ok) {
      expect(result.value.valid).toBe(false);
      expect(result.value.errors[0]?.message).toContain("must not back launch claims");
    }
  });

  it("marks proof groups as trusted-media composition, never generation", () => {
    const requirements = gamePromoModule.planRequirements(gamePlan, {
      imageModelAvailable: true,
      videoModes: ["text", "reference"],
    });
    expect(requirements.ok).toBe(true);
    if (requirements.ok) {
      const proofGroup = requirements.value.groups.find((group) => group.groupId === "ggrp_1");
      expect(proofGroup?.requiresTrustedMedia).toBe(true);
      expect(proofGroup?.notes.join(" ")).toContain("zero generation");
      const conceptGroup = requirements.value.groups.find((group) => group.groupId === "ggrp_2");
      expect(conceptGroup?.requiresTrustedMedia).toBe(false);
    }
  });

  it("registers gameplay authenticity and UI legibility quality requirements", () => {
    const quality = gamePromoModule.qualityRequirements(gamePlan);
    expect(quality.ok).toBe(true);
    if (quality.ok) {
      const ids = quality.value.map((requirement) => requirement.requirementId);
      expect(ids).toContain("game_proof_is_real_capture");
      expect(ids).toContain("game_concept_labelled");
      expect(ids).toContain("game_ui_legible");
    }
  });
});

describe("productPromo module (L-01)", () => {
  const productPlan = comicDramaPlan({
    projectId: "proj_ad_1",
    planId: "plan_ad_1",
    scenario: "ad_series",
    brief: {
      idea: "保温杯广告",
      source: { kind: "idea" },
      goal: "15秒主片",
      contentLocale: "zh-CN",
    },
    story: {
      productName: "山涧保温杯",
      brandConstraints: ["品牌名使用注册字体"],
      scenes: [
        { id: "pscene_1", kind: "product_demo", description: "旋开杯盖", factIds: ["pfact_1"] },
        { id: "pscene_2", kind: "cta", description: "定版" },
      ],
      cta: { text: "现在下单" },
    },
    facts: [
      { id: "pfact_1", value: "316不锈钢内胆", source: "规格书v3", status: "provided_unverified" },
    ],
    anchors: [
      {
        id: "panchor_bottle",
        kind: "identity",
        assetId: "ast_bottle",
        revision: 1,
        contentHash: "sha256_bottle",
        immutableParts: ["packaging_structure", "logo"],
        mutableParts: ["background"],
      },
    ],
    shots: [
      {
        id: "pshot_1",
        sceneId: "pscene_1",
        action: "特写旋盖",
        goal: "",
        lineIds: [],
        cameraIntent: "",
        timing: { durationMs: 2500 },
      },
    ],
    groups: [
      { id: "pgrp_1", shotIds: ["pshot_1"], mode: "text", targetDurationMs: 2500, anchorIds: [] },
    ],
    deliverables: [
      {
        id: "pdlv_1",
        kind: "main",
        order: 0,
        requiredShotIds: ["pshot_1"],
        requiredLayers: ["cta_overlay"],
        spec: { widthPx: 1920, heightPx: 1080, container: "mp4" },
        required: true,
      },
    ],
  }) as CreativePlan;

  it("refuses a name-only product demo without trusted appearance media", () => {
    const result = productPromoModule.validate(productPlan, emptySources);
    if (result.ok) {
      expect(result.value.valid).toBe(false);
      expect(result.value.errors[0]?.message).toContain("trusted appearance media");
    }
  });

  it("accepts demos backed by verified media or explicit unknown-only concept mode", () => {
    const withMedia = productPromoModule.validate(productPlan, {
      ...emptySources,
      trustedAssetIds: { ast_bottle: "sha256_bottle" },
    });
    if (withMedia.ok) expect(withMedia.value.valid).toBe(true);

    const raw = JSON.parse(JSON.stringify(productPlan)) as Record<string, unknown>;
    raw.facts = [{ id: "pfact_9", value: "概念设计", source: "", status: "unknown" }];
    const story = raw.story as { scenes: Array<{ factIds: string[] }> };
    story.scenes[0]!.factIds = ["pfact_9"];
    const concept = productPromoModule.validate(raw as CreativePlan, emptySources);
    if (concept.ok) expect(concept.value.valid).toBe(true);
  });

  it("blocks inferred objective claims and warns on unsourced provided facts", () => {
    const raw = JSON.parse(JSON.stringify(productPlan)) as Record<string, unknown>;
    raw.facts = [{ id: "pfact_inf", value: "保温24小时", source: "", status: "inferred" }];
    const result = productPromoModule.validate(raw as CreativePlan, {
      ...emptySources,
      trustedAssetIds: { ast_bottle: "sha256_bottle" },
    });
    if (result.ok) {
      expect(result.value.valid).toBe(false);
      expect(result.value.errors[0]?.message).toContain("needs a source");
    }
  });

  it("registers packaging fidelity and exact brand text requirements", () => {
    const quality = productPromoModule.qualityRequirements(productPlan);
    expect(quality.ok).toBe(true);
    if (quality.ok) {
      const ids = quality.value.map((requirement) => requirement.requirementId);
      expect(ids).toContain("product_geometry_fidelity");
      expect(ids).toContain("product_brand_text_exact");
      expect(ids).toContain("product_claims_sourced");
    }
  });
});
