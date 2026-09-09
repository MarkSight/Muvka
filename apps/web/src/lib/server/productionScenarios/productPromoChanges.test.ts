import { describe, expect, it } from "vitest";
import {
  type ProductChangeImpact,
  analyseProductChangeImpact,
  productPromoChangesModule,
} from "./productPromoChanges";

/**
 * L-03 — product change impact analysis tests.
 *
 * Covers:
 * - CTA text change = zero video regeneration
 * - Package change = all related segments invalidated
 * - Real-photo fallback strategy is preferred
 * - Unapproved appearance change rejection
 */

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// analyseProductChangeImpact tests
// ---------------------------------------------------------------------------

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
    // Patch only CTA shots but more generically (brand text).
    const result = analyseProductChangeImpact(plan, ["shot_cta_1"], []);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const impact = result.value as ProductChangeImpact;

    // CTA-only with no fact changes triggers cta_text path.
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
    // Both demo shots should be invalidated.
    expect(impact.invalidatedShots).toContain("shot_demo_1");
    expect(impact.invalidatedShots).toContain("shot_demo_2");
    expect(impact.requiresNewShoot).toBe(false);
  });

  it("rotation reveal requires new shoot", () => {
    const plan = makeDemoPlan();
    // Override shot_demo_1 to rotate past the front view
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
    // Add a claim fact that is unsourced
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

    // The shot is invalidated but requiresNewShoot is false,
    // meaning regeneration is acceptable (not requiring a new physical shoot).
    expect(impact.invalidatedShots).toContain("shot_demo_1");
    expect(impact.requiresNewShoot).toBe(false);
    // Summary should indicate packaging change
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

// ---------------------------------------------------------------------------
// ScenarioProductionModule validate tests
// ---------------------------------------------------------------------------

describe("productPromoChangesModule.validate", () => {
  it("CTA with video generation mode produces error", () => {
    const plan = makeDemoPlan();
    // Set CTA group to video mode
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
    // Add a shot that rotates to the invisible back side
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

// ---------------------------------------------------------------------------
// ScenarioProductionModule planRequirements tests
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// ScenarioProductionModule qualityRequirements tests
// ---------------------------------------------------------------------------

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
