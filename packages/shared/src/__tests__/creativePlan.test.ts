import { describe, expect, it } from "vitest";
import {
  CREATIVE_PLAN_FORMAT,
  CreativePlanSchema,
  PlanPatchSchema,
  planPatchAffectedIds,
  validateCreativePlan,
  validatePlanPatch,
} from "../creativePlan.js";
import { NovelSchema } from "../novel.js";
import { scenarioSourceKind, scenarioSourceKindForPlanSource } from "../scenario.js";
import { adSeriesPlan, comicDramaPlan, gamePromoPlan } from "./fixtures/creativePlanFixtures.js";

// ---------------------------------------------------------------------------
// Fixtures — one positive per scenario
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Positive cases
// ---------------------------------------------------------------------------

describe("CreativePlanSchema", () => {
  it("accepts the comic_drama positive fixture with novel source", () => {
    const result = validateCreativePlan(comicDramaPlan());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.scenario).toBe("comic_drama");
      expect(result.value.revision).toBe(3);
      expect(result.value.deliverables).toHaveLength(2);
    }
  });

  it("accepts the game_promo positive fixture separating proof and concept", () => {
    const result = validateCreativePlan(gamePromoPlan());
    expect(result.ok).toBe(true);
    if (result.ok && result.value.scenario === "game_promo") {
      expect(result.value.story.scenes[0]?.kind).toBe("real_gameplay_proof");
      expect(result.value.story.scenes[1]?.kind).toBe("concept");
    }
  });

  it("accepts the ad_series positive fixture with fact-backed scenes", () => {
    const result = validateCreativePlan(adSeriesPlan());
    expect(result.ok).toBe(true);
    if (result.ok && result.value.scenario === "ad_series") {
      expect(result.value.story.scenes[0]?.factIds).toEqual(["pfact_1"]);
    }
  });

  it("round-trips through JSON without losing validation", () => {
    const plan = comicDramaPlan();
    const roundTripped = JSON.parse(JSON.stringify(plan));
    expect(validateCreativePlan(roundTripped).ok).toBe(true);
  });

  it("parses a legacy novel record unchanged alongside the new plan", () => {
    const legacyNovel = {
      id: "novel_1",
      projectId: "proj_comic_1",
      title: "旧小说",
      createdAt: 1757100000000,
    };
    expect(NovelSchema.parse(legacyNovel)).toMatchObject({
      id: "novel_1",
      mode: "import",
      status: "draft",
    });
  });
});

// ---------------------------------------------------------------------------
// Version discipline — format/planVersion are mandatory, unknown is rejected
// ---------------------------------------------------------------------------

describe("creative plan version discipline", () => {
  it("rejects an unknown format version as unsupported_version", () => {
    const result = validateCreativePlan(comicDramaPlan({ format: "creative_plan_v2" }));
    expect(result).toMatchObject({ ok: false, code: "unsupported_version" });
  });

  it("rejects an unknown schemaVersion as unsupported_version", () => {
    const result = validateCreativePlan(comicDramaPlan({ schemaVersion: 2 }));
    expect(result).toMatchObject({ ok: false, code: "unsupported_version" });
  });

  it("rejects a plan without format or revision", () => {
    const { format: _format, ...noFormat } = comicDramaPlan();
    expect(validateCreativePlan(noFormat)).toMatchObject({
      ok: false,
      code: "unsupported_version",
    });
    const { revision: _revision, ...noRevision } = comicDramaPlan();
    expect(validateCreativePlan(noRevision).ok).toBe(false);
  });

  it("keeps scenario blocks strictly discriminated", () => {
    const mixed = comicDramaPlan({ story: gamePromoPlan().story });
    expect(mixed.scenario).toBe("comic_drama");
    expect(CreativePlanSchema.safeParse(mixed).success).toBe(false);
  });

  it("rejects unknown top-level fields instead of silently keeping them", () => {
    const result = validateCreativePlan(comicDramaPlan({ secretlyDriftingField: true }));
    expect(result.ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Reference shapes — anchors cite real asset versions; ids resolve in-plan
// ---------------------------------------------------------------------------

describe("creative plan reference integrity", () => {
  it("rejects anchors without a real revision or content hash", () => {
    const badRevision = comicDramaPlan();
    (badRevision.anchors as Array<Record<string, unknown>>)[0]!.revision = 0;
    expect(validateCreativePlan(badRevision).ok).toBe(false);

    const badHash = comicDramaPlan();
    (badHash.anchors as Array<Record<string, unknown>>)[0]!.contentHash = "";
    expect(validateCreativePlan(badHash).ok).toBe(false);
  });

  it("rejects shots referencing unknown scenes or lines", () => {
    const badScene = comicDramaPlan();
    (badScene.shots as Array<Record<string, unknown>>)[0]!.sceneId = "scene_missing";
    expect(validateCreativePlan(badScene)).toMatchObject({
      ok: false,
      code: "reference_unavailable",
    });

    const badLine = comicDramaPlan();
    (badLine.shots as Array<Record<string, unknown>>)[0]!.lineIds = ["line_missing"];
    expect(validateCreativePlan(badLine)).toMatchObject({
      ok: false,
      code: "reference_unavailable",
    });
  });

  it("rejects groups and deliverables referencing unknown shots or anchors", () => {
    const badGroupShot = comicDramaPlan();
    (badGroupShot.groups as Array<Record<string, unknown>>)[0]!.shotIds = ["shot_missing"];
    expect(validateCreativePlan(badGroupShot)).toMatchObject({
      ok: false,
      code: "reference_unavailable",
    });

    const badGroupAnchor = comicDramaPlan();
    (badGroupAnchor.groups as Array<Record<string, unknown>>)[0]!.anchorIds = ["anc_missing"];
    expect(validateCreativePlan(badGroupAnchor)).toMatchObject({
      ok: false,
      code: "reference_unavailable",
    });

    const badDeliverable = comicDramaPlan();
    (badDeliverable.deliverables as Array<Record<string, unknown>>)[0]!.requiredShotIds = [
      "shot_missing",
    ];
    expect(validateCreativePlan(badDeliverable)).toMatchObject({
      ok: false,
      code: "reference_unavailable",
    });
  });

  it("rejects product scenes citing facts that do not exist in the plan", () => {
    const badFact = adSeriesPlan();
    (badFact.story as { scenes: Array<{ factIds: string[] }> }).scenes[0]!.factIds = [
      "fact_missing",
    ];
    expect(validateCreativePlan(badFact)).toMatchObject({
      ok: false,
      code: "reference_unavailable",
    });
  });

  it("rejects duplicate shot ids", () => {
    const plan = comicDramaPlan();
    const first = plan.shots[0]!;
    plan.shots = [...plan.shots, { ...first }];
    expect(validateCreativePlan(plan)).toMatchObject({ ok: false, code: "invalid_input" });
  });
});

// ---------------------------------------------------------------------------
// Time discipline — integer ms, no truncation, no negative durations
// ---------------------------------------------------------------------------

describe("creative plan time discipline", () => {
  it("rejects negative and zero durations without truncating", () => {
    const negative = comicDramaPlan();
    (negative.shots as Array<{ timing: { durationMs: number } }>)[0]!.timing.durationMs = -4000;
    expect(validateCreativePlan(negative).ok).toBe(false);

    const zero = comicDramaPlan();
    (zero.shots as Array<{ timing: { durationMs: number } }>)[0]!.timing.durationMs = 0;
    expect(validateCreativePlan(zero).ok).toBe(false);
  });

  it("rejects fractional milliseconds instead of rounding them", () => {
    const fractional = comicDramaPlan();
    (fractional.shots as Array<{ timing: { durationMs: number } }>)[0]!.timing.durationMs = 4000.5;
    expect(validateCreativePlan(fractional).ok).toBe(false);
  });

  it("rejects group target durations beyond the shared ceiling", () => {
    const tooLong = comicDramaPlan();
    (tooLong.groups as Array<{ targetDurationMs: number }>)[0]!.targetDurationMs =
      15 * 60 * 1000 + 1;
    expect(validateCreativePlan(tooLong).ok).toBe(false);
  });

  it("requires a frame-exact source boundary for edit and extend groups", () => {
    const missingSource = gamePromoPlan();
    const group = missingSource.groups[0];
    if (!group) throw new Error("fixture_group_missing");
    delete (group as { sourceMedia?: unknown }).sourceMedia;
    expect(validateCreativePlan(missingSource).ok).toBe(false);
  });

  it("keeps rational fps and frame indices exact", () => {
    const plan = gamePromoPlan();
    expect(validateCreativePlan(plan).ok).toBe(true);

    const zeroDen = gamePromoPlan();
    (zeroDen.groups as Array<{ sourceMedia?: { fps: { den: number } } }>)[0]!.sourceMedia!.fps.den =
      0;
    expect(validateCreativePlan(zeroDen).ok).toBe(false);

    const negativeFrame = gamePromoPlan();
    (negativeFrame.groups as Array<{ sourceMedia?: { startFrame: number } }>)[0]!
      .sourceMedia!.startFrame = -1;
    expect(validateCreativePlan(negativeFrame).ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Scenario semantics — source is explicit; proof/concept never blur
// ---------------------------------------------------------------------------

describe("creative plan scenario semantics", () => {
  it("lets an original idea plan exist without any novel", () => {
    const original = gamePromoPlan();
    expect(original.brief.source).toEqual({ kind: "idea" });
    expect(validateCreativePlan(original).ok).toBe(true);
  });

  it("requires a novelId for novel and mixed sources", () => {
    const noNovel = comicDramaPlan({
      brief: { ...comicDramaPlan().brief, source: { kind: "novel", novelId: "" } },
    });
    expect(validateCreativePlan(noNovel).ok).toBe(false);

    const mixed = adSeriesPlan();
    (mixed.brief as { source: { novelId: string } }).source.novelId = "";
    expect(validateCreativePlan(mixed).ok).toBe(false);
  });

  it("requires a proof asset for real gameplay and forbids it for concept", () => {
    const proofWithoutAsset = gamePromoPlan();
    const proofScene = (proofWithoutAsset.story as { scenes: Array<Record<string, unknown>> })
      .scenes[0]!;
    delete proofScene.proofAssetId;
    expect(validateCreativePlan(proofWithoutAsset).ok).toBe(false);

    const conceptWithAsset = gamePromoPlan();
    const conceptScene = (conceptWithAsset.story as { scenes: Array<Record<string, unknown>> })
      .scenes[1]!;
    conceptScene.proofAssetId = "asset_gameplay_capture_1";
    expect(validateCreativePlan(conceptWithAsset).ok).toBe(false);
  });

  it("never lets an attachment deliverable gate completion", () => {
    const gatingAttachment = comicDramaPlan();
    (gatingAttachment.deliverables as Array<{ required?: boolean }>)[1]!.required = true;
    expect(validateCreativePlan(gatingAttachment).ok).toBe(false);
  });

  it("resolves plan prerequisites from the explicit source, not the object graph", () => {
    expect(scenarioSourceKind({ objectGraph: { objects: ["novel"] } })).toBe("novel");
    expect(scenarioSourceKind({ objectGraph: { objects: [] } })).toBe("novel");

    expect(scenarioSourceKindForPlanSource("idea")).toBe("brief");
    expect(scenarioSourceKindForPlanSource("novel")).toBe("novel");
    expect(scenarioSourceKindForPlanSource("mixed")).toBe("novel");
  });
});

// ---------------------------------------------------------------------------
// PlanPatch — typed ops, CAS base revision, deterministic affected ids
// ---------------------------------------------------------------------------

describe("PlanPatch", () => {
  const comicPatch = {
    patchId: "patch_1",
    planId: "plan_comic_1",
    baseRevision: 3,
    summary: "补一条胎记事实并替换第二镜",
    ops: [
      {
        op: "upsert_facts",
        facts: [
          {
            id: "fact_3",
            value: "姐姐惯用右手",
            source: "改编设定",
            status: "creative_setting",
          },
        ],
      },
      { op: "remove_shots", ids: ["shot_9"] },
      {
        op: "upsert_shots",
        shots: [
          {
            id: "shot_2",
            sceneId: "scene_1",
            action: "姐姐转身离开",
            timing: { durationMs: 3000 },
          },
        ],
      },
    ],
  } as const;

  it("validates a well-formed patch and projects affected ids deterministically", () => {
    const parsed = validatePlanPatch(comicPatch);
    expect(parsed.ok).toBe(true);
    expect(PlanPatchSchema.parse(comicPatch).ops).toHaveLength(3);
    expect(planPatchAffectedIds(PlanPatchSchema.parse(comicPatch))).toEqual({
      brief: false,
      story: false,
      facts: ["fact_3"],
      anchors: [],
      shots: ["shot_9", "shot_2"],
      groups: [],
      deliverables: [],
    });
  });

  it("rejects empty op lists and unknown op kinds", () => {
    expect(validatePlanPatch({ ...comicPatch, ops: [] }).ok).toBe(false);
    expect(validatePlanPatch({ ...comicPatch, ops: [{ op: "rewrite_everything" }] }).ok).toBe(
      false,
    );
  });

  it("carries a CAS base revision the command layer can compare", () => {
    expect(comicPatch.baseRevision).toBe(3);
    expect(comicDramaPlan().revision).toBe(3);
  });
});
