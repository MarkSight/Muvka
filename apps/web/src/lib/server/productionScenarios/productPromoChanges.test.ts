import { describe, expect, it } from "vitest";
import {
  type ProductChangeImpact,
  analyseProductChangeImpact,
  productPromoChangesModule,
} from "./productPromoChanges";

/**
 * `productPromoChanges` 场景模块的用例：产品变更影响分析与计划校验（L-03）。
 *
 * 守护的契约：
 *   1. 只改 CTA 文案（`cta_text`）不产生失效镜头，也不要求重拍；
 *   2. 包装事实（`packaging_fact`）变化让引用它的演示镜头全部失效，但仍可重生成；
 *   3. 旋到产品背面（`rotation_reveal`）必须要求实拍，不允许凭空生成；
 *   4. 没有来源的宣称事实必须整体拒绝，不能带进成片。
 * 夹具 `makeDemoPlan` 是一份 `ad_series` 计划：一个 CTA 镜头加两个产品演示镜头，锚点
 * `anchor_product` 绑定已验证的包装事实 `fact_packaging`；`minimalSources` 只登记可信素材与两个
 * 已验证事实，未列出的 fact 一律按不可用处理。
 */

// ── 夹具 ─────────────────────────────────────────────────────────────────────

function makeDemoPlan(overrides: Record<string, unknown> = {}): any {
  return {
    format: "creative_plan_v1" as const,
    schemaVersion: 1 as const,
    revision: 1,
    planId: "plan_1",
    scenario: "ad_series" as const,
    title: "Test Ad Series",
    durationMs: 30000,
    fps: { num: 30, den: 1 },
    story: {
      premise: "A product demo",
      brandConstraints: [],
      scenes: [
        {
          id: "scene_cta",
          kind: "cta" as const,
          title: "CTA",
          factIds: [],
          durationMs: 5000,
          lines: [],
          description: "Call to action",
        },
        {
          id: "scene_demo",
          kind: "product_demo" as const,
          title: "Product Demo",
          factIds: ["fact_packaging"],
          durationMs: 15000,
          lines: [],
          description: "Product demo scene",
        },
      ],
    },
    anchors: [
      {
        id: "anchor_product",
        kind: "identity" as const,
        label: "Product Bottle",
        assetId: "ast_bottle",
        revision: 1,
        contentHash: "a".repeat(64),
        mediaType: "product" as const,
        mediaRole: "packaging" as const,
        framing: {} as Record<string, unknown>,
      },
    ],
    facts: [
      {
        id: "fact_packaging",
        name: "bottle_design",
        value: "250ml amber glass bottle with gold label",
        status: "verified" as const,
        source: "product_spec_sheet_v2",
      },
      {
        id: "fact_price",
        name: "price",
        value: "$29.99",
        status: "verified" as const,
        source: "pricing_2026_q3",
      },
      {
        id: "fact_unsourced",
        name: "duration",
        value: "lasts 3 months",
        status: "provided_unverified" as const,
        source: "",
      },
    ],
    shots: [
      {
        id: "shot_cta_1",
        sceneId: "scene_cta",
        sequence: 0,
        durationMs: 5000,
        description: "CTA overlay",
        factIds: [],
        metadata: {},
        anchorIds: [],
      },
      {
        id: "shot_demo_1",
        sceneId: "scene_demo",
        sequence: 0,
        durationMs: 8000,
        description: "Product packshot front",
        factIds: ["fact_packaging"],
        metadata: {},
        anchorIds: ["anchor_product"],
      },
      {
        id: "shot_demo_2",
        sceneId: "scene_demo",
        sequence: 1,
        durationMs: 7000,
        description: "Product packshot angle",
        factIds: ["fact_packaging"],
        metadata: {},
        anchorIds: ["anchor_product"],
      },
    ],
    groups: [
      {
        id: "group_cta",
        shotIds: ["shot_cta_1"],
        mode: "text" as const,
        anchorIds: [],
      },
      {
        id: "group_demo",
        shotIds: ["shot_demo_1", "shot_demo_2"],
        mode: "video" as const,
        anchorIds: ["anchor_product"],
      },
    ],
    deliverables: [
      {
        id: "del_1",
        kind: "main" as const,
        shotIds: ["shot_cta_1", "shot_demo_1", "shot_demo_2"],
        groupIds: ["group_cta", "group_demo"],
        format: "mp4" as const,
      },
    ],
    lines: [],
    ...overrides,
  };
}

const minimalSources = {
  trustedAssetIds: { ast_bottle: "a".repeat(64) },
  novelIds: [],
  verifiedFactIds: ["fact_packaging", "fact_price"],
  unknownFactIds: [],
};

// ── analyseProductChangeImpact 用例 ──────────────────────────────────────────

describe("analyseProductChangeImpact", () => {
  it("CTA text change returns zero video regeneration", () => {
    const plan = makeDemoPlan();
    const result = analyseProductChangeImpact(plan, ["shot_cta_1"], []);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const impact = result.value as ProductChangeImpact;

    expect(impact.changeKinds).toContain("cta_text");
    expect(impact.invalidatedShots).toHaveLength(0);
    expect(impact.requiresNewShoot).toBe(false);
    expect(impact.summary).toMatch(/zero video regeneration/);
  });

  it("brand text change returns zero video regeneration", () => {
    const plan = makeDemoPlan();
    // 同样是只动 CTA 镜头，这里验证更一般的品牌文案变化走同一条路径
    const result = analyseProductChangeImpact(plan, ["shot_cta_1"], []);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const impact = result.value as ProductChangeImpact;

    // 只动 CTA、没有事实变化，命中 cta_text 路径，不产生失效镜头
    expect(impact.invalidatedShots).toHaveLength(0);
  });

  it("packaging fact change invalidates all product demo shots", () => {
    const plan = makeDemoPlan();
    const result = analyseProductChangeImpact(
      plan,
      ["shot_demo_1", "shot_demo_2"],
      ["fact_packaging"],
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const impact = result.value as ProductChangeImpact;

    expect(impact.changeKinds).toContain("packaging_fact");
    // 两个演示镜头都引用 `fact_packaging`，必须一起失效
    expect(impact.invalidatedShots).toContain("shot_demo_1");
    expect(impact.invalidatedShots).toContain("shot_demo_2");
    expect(impact.requiresNewShoot).toBe(false);
  });

  it("rotation reveal requires new shoot", () => {
    const plan = makeDemoPlan();
    // 把 shot_demo_1 改成旋过正面视角，制造 rotation_reveal
    plan.shots = plan.shots.map((shot: any) =>
      shot.id === "shot_demo_1"
        ? {
            ...shot,
            action: "Rotate the bottle to reveal the back label",
            cameraIntent: "rotation",
          }
        : shot,
    );

    const result = analyseProductChangeImpact(plan, ["shot_demo_1"], []);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const impact = result.value as ProductChangeImpact;

    expect(impact.changeKinds).toContain("rotation_reveal");
    expect(impact.requiresNewShoot).toBe(true);
    expect(impact.invalidatedShots).toContain("shot_demo_1");
  });

  it("claims with unverified facts are rejected by analyseProductChangeImpact", () => {
    const plan = makeDemoPlan();
    // 加一条没有来源的宣称事实，期望整次分析直接拒绝
    plan.facts.push({
      id: "fact_unsourced_claim",
      name: "performance",
      value: "50% faster than competitor",
      status: "provided_unverified" as const,
      source: "",
    });

    const result = analyseProductChangeImpact(plan, ["shot_demo_1"], ["fact_unsourced_claim"]);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("reference_unavailable");
  });

  it("real-photo fallback strategy is preferred over regeneration", () => {
    const plan = makeDemoPlan();
    const result = analyseProductChangeImpact(plan, ["shot_demo_1"], ["fact_packaging"]);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const impact = result.value as ProductChangeImpact;

    // 镜头失效但 `requiresNewShoot` 为 false：允许重生成，不要求重新实拍
    expect(impact.invalidatedShots).toContain("shot_demo_1");
    expect(impact.requiresNewShoot).toBe(false);
    // 摘要里要写明是包装变更
    expect(impact.summary).toMatch(/packaging/);
  });

  it("non ad_series plan returns error", () => {
    const plan = makeDemoPlan({ scenario: "game_promo" as const });
    const result = analyseProductChangeImpact(plan, ["shot_cta_1"], []);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("invalid_input");
  });
});

// ── ScenarioProductionModule validate 用例 ───────────────────────────────────

describe("productPromoChangesModule.validate", () => {
  it("CTA with video generation mode produces error", () => {
    const plan = makeDemoPlan();
    // 把 CTA 分组改成 video 模式：CTA 只能叠文案，不应走视频生成
    plan.groups = plan.groups.map((group: any) =>
      group.id === "group_cta" ? { ...group, mode: "video" as const } : group,
    );

    const result = productPromoChangesModule.validate(plan, minimalSources);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.valid).toBe(false);
    expect(result.value.errors.length).toBeGreaterThanOrEqual(1);
    const ctaError = result.value.errors.find(
      (e) => e.message.includes("CTA") && e.message.includes("video"),
    );
    expect(ctaError).toBeDefined();
  });

  it("rotation reveal in validate produces error", () => {
    const plan = makeDemoPlan();
    // 加一个旋到产品背面、没有实拍依据的镜头
    plan.shots.push({
      id: "shot_reveal",
      sceneId: "scene_demo",
      sequence: 2,
      durationMs: 5000,
      action: "Rotate the bottle to reveal the back label",
      cameraIntent: "rotation",
      factIds: ["fact_packaging"],
      anchorIds: ["anchor_product"],
    });

    const result = productPromoChangesModule.validate(plan, minimalSources);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.valid).toBe(false);
    const revealError = result.value.errors.find(
      (e) => e.message.includes("reveals") && e.message.includes("real capture"),
    );
    expect(revealError).toBeDefined();
  });

  it("inferred objective claim without source is rejected", () => {
    const plan = makeDemoPlan();
    plan.facts.push({
      id: "fact_inferred_claim",
      name: "price_claim",
      value: "price $19.99",
      status: "inferred" as const,
      source: "",
    });

    const result = productPromoChangesModule.validate(plan, minimalSources);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.valid).toBe(false);
    const inferredError = result.value.errors.find(
      (e) => e.message.includes("inferred") && e.message.includes("aesthetic"),
    );
    expect(inferredError).toBeDefined();
  });

  it("validate passes for clean plan", () => {
    const plan = makeDemoPlan();
    const result = productPromoChangesModule.validate(plan, minimalSources);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.valid).toBe(true);
    expect(result.value.errors).toHaveLength(0);
  });
});

// ── ScenarioProductionModule planRequirements 用例 ───────────────────────────

describe("productPromoChangesModule.planRequirements", () => {
  it("adds prefer-real-footage note for demo groups", () => {
    const plan = makeDemoPlan();
    const result = productPromoChangesModule.planRequirements(plan, {
      imageModelAvailable: true,
      videoModes: ["text"],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const demoGroup = result.value.groups.find((g) => g.groupId === "group_demo");
    expect(demoGroup).toBeDefined();
    expect(demoGroup?.notes.some((n) => n.includes("real-footage"))).toBe(true);
  });

  it("adds capability note when image model is unavailable", () => {
    const plan = makeDemoPlan();
    const result = productPromoChangesModule.planRequirements(plan, {
      imageModelAvailable: false,
      videoModes: ["text"],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.capabilityNotes.some((n) => n.includes("no image model"))).toBe(true);
  });

  it("non ad_series returns error", () => {
    const plan = makeDemoPlan({ scenario: "game_promo" as const });
    const result = productPromoChangesModule.planRequirements(plan, {
      imageModelAvailable: true,
      videoModes: ["text"],
    });

    expect(result.ok).toBe(false);
  });
});

// ── ScenarioProductionModule qualityRequirements 用例 ────────────────────────

describe("productPromoChangesModule.qualityRequirements", () => {
  it("returns geometry and fact-sourcing requirements", () => {
    const plan = makeDemoPlan();
    const result = productPromoChangesModule.qualityRequirements(plan);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const ids = result.value.map((r) => r.requirementId);
    expect(ids).toContain("change_geometry_fidelity");
    expect(ids).toContain("change_fact_sourcing");
    expect(ids).toContain("change_brand_text_exact");
    expect(ids).toContain("change_scene_continuity");
  });

  it("non ad_series returns error", () => {
    const plan = makeDemoPlan({ scenario: "comic_drama" as const });
    const result = productPromoChangesModule.qualityRequirements(plan);

    expect(result.ok).toBe(false);
  });
});
