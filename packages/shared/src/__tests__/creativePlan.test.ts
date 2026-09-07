import { describe, expect, it } from "vitest";
import {
  AnchorRefSchema,
  CreativePlanSchema,
  PlanPatchSchema,
  validateCreativePlan,
} from "../creativePlan.js";

function planFor(scenario: "comic_drama" | "game_promo" | "ad_series") {
  const story =
    scenario === "comic_drama"
      ? { kind: "comic_drama" as const, title: "A story", dialogueIds: [] }
      : scenario === "game_promo"
        ? { kind: "game_promo" as const, title: "A game", sellingPointIds: [], evidenceIds: [] }
        : { kind: "ad_series" as const, title: "A product", productId: "product-1", sellingPointIds: [] };

  return {
    format: "creative_plan_v1" as const,
    schemaVersion: 1 as const,
    planVersion: 1 as const,
    projectId: "project-1",
    planId: `plan-${scenario}`,
    revision: 0,
    scenario,
    brief: {
      idea: "Make one useful short piece.",
      source: { kind: "idea" as const, referenceIds: [] },
      goal: "Explain the premise.",
      contentLocale: "en-CA",
      constraints: [],
      openQuestions: [],
    },
    facts: [
      { id: "fact-1", value: "A stated premise", source: "user", status: "provided" as const },
    ],
    anchors: [
      {
        id: "anchor-1",
        role: "identity" as const,
        assetId: "asset-1",
        revision: 1,
        contentHash: "sha256:asset-1",
        immutable: ["face"],
        mutable: ["pose"],
      },
    ],
    story,
    shots: [
      {
        id: "shot-1",
        sceneId: "scene-1",
        objective: "Introduce the subject.",
        action: "The subject enters the frame.",
        dialogueIds: [],
        before: [],
        after: [],
        timeIntent: { durationMs: 1500, fps: { numerator: 24, denominator: 1 }, startFrame: 0, endFrame: 36 },
      },
    ],
    groups: [{ id: "group-1", shotIds: ["shot-1"], modeRequirements: ["text"], targetDurationMs: 1500 }],
    deliverables: [
      {
        id: "deliverable-1",
        variant: "main",
        order: 0,
        requiredShotIds: ["shot-1"],
        requiredLayerIds: [],
        audio: { required: false, trackIds: [] },
        target: { contentLocale: "en-CA" },
        optional: false,
      },
    ],
    timeline: [
      {
        id: "timeline-1",
        shotId: "shot-1",
        startMs: 0,
        endMs: 1500,
        frameRange: {
          startFrame: 0,
          endFrame: 36,
          fps: { numerator: 24, denominator: 1 },
        },
      },
    ],
  };
}

describe("CreativePlanSchema", () => {
  it.each(["comic_drama", "game_promo", "ad_series"] as const)(
    "accepts the strict %s scenario block",
    (scenario) => {
      const parsed = CreativePlanSchema.parse(planFor(scenario));
      expect(parsed.scenario).toBe(scenario);
      expect(parsed.story.kind).toBe(scenario);
      expect(parsed.brief.source.kind).toBe("idea");
    },
  );

  it("keeps an original idea independent from the novel prerequisite", () => {
    const result = validateCreativePlan(planFor("comic_drama"));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.brief.source).toMatchObject({ kind: "idea" });
  });

  it("rejects unknown format/version and mismatched scenario blocks", () => {
    expect(CreativePlanSchema.safeParse({ ...planFor("game_promo"), format: "creative_plan_v2" }).success).toBe(false);
    expect(CreativePlanSchema.safeParse({ ...planFor("game_promo"), schemaVersion: 2 }).success).toBe(false);
    expect(
      CreativePlanSchema.safeParse({
        ...planFor("game_promo"),
        story: { kind: "comic_drama", title: "wrong" },
      }).success,
    ).toBe(false);
  });

  it("rejects negative duration, invalid frame range, and invalid anchor references", () => {
    const negativeDuration = planFor("ad_series");
    negativeDuration.shots[0]!.timeIntent.durationMs = -1;
    const durationResult = validateCreativePlan(negativeDuration);
    expect(durationResult.ok).toBe(false);
    expect(durationResult.ok ? null : durationResult.code).toBe("out_of_range");

    const badFrame = planFor("ad_series");
    badFrame.timeline[0]!.frameRange!.fps.denominator = 0;
    expect(CreativePlanSchema.safeParse(badFrame).success).toBe(false);

    expect(
      AnchorRefSchema.safeParse({
        id: "anchor-1",
        role: "identity",
        revision: 1,
        contentHash: "sha256:missing-ref",
      }).success,
    ).toBe(false);
  });

  it("returns explicit reference failures instead of truncating dangling ids", () => {
    const plan = planFor("comic_drama");
    plan.groups[0]!.shotIds = ["shot-does-not-exist"];
    const result = validateCreativePlan(plan);
    expect(result).toMatchObject({ ok: false, code: "reference_unavailable", recoverable: true });
    if (!result.ok) expect(result.details.issues[0]?.message).toContain("shot-does-not-exist");
  });

  it("requires patch values for add/replace and preserves patch version context", () => {
    expect(
      PlanPatchSchema.parse({
        patchId: "patch-1",
        planId: "plan-comic_drama",
        baseRevision: 0,
        operations: [{ op: "replace", path: "/brief/goal", value: "A new goal" }],
      }).baseRevision,
    ).toBe(0);
    expect(
      PlanPatchSchema.safeParse({
        patchId: "patch-1",
        planId: "plan-comic_drama",
        baseRevision: 0,
        operations: [{ op: "replace", path: "/brief/goal" }],
      }).success,
    ).toBe(false);
  });
});
