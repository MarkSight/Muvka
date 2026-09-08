import { describe, expect, it } from "vitest";
import type { BudgetView, CreativePlan, QualityEvidence } from "@markartland/shared";
import { proposeRepair } from "./productionRepairPlanner";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makePlan(overrides?: Partial<CreativePlan>): CreativePlan {
  return {
    format: "creative_plan_v1",
    schemaVersion: 1,
    projectId: "proj_1",
    planId: "plan_1",
    revision: 1,
    scenario: "game_promo",
    brief: {
      idea: "Test promo",
      goal: "Sell the game",
      contentLocale: "en",
      source: { kind: "idea" },
      constraints: [],
    },
    story: {
      primaryGoal: "Sell",
      sellingPoint: "Fun",
      scenes: [
        {
          id: "scene_1",
          kind: "hook",
          description: "Hook scene",
        },
      ],
      cta: { text: "Download now on App Store" },
    },
    facts: [],
    anchors: [],
    shots: [{ id: "shot_1", sceneId: "scene_1", action: "character jumps" }],
    groups: [{ id: "group_1", shotIds: ["shot_1"], mode: "text", targetDurationMs: 5000 }],
    deliverables: [
      {
        id: "del_1",
        kind: "main",
        order: 1,
        spec: { widthPx: 1920, heightPx: 1080 },
        requiredShotIds: ["shot_1"],
      },
    ],
    ...overrides,
  } as unknown as CreativePlan;
}

function makeBudgetView(overrides?: Partial<BudgetView>): BudgetView {
  return {
    currency: "CNY",
    reservedMinor: 0,
    actualMinor: 0,
    releasedMinor: 0,
    hasUnknownAmount: false,
    authorizationMinor: 100000,
    ...overrides,
  };
}

function makeEvidence(overrides?: Partial<QualityEvidence>): QualityEvidence {
  return {
    evidenceId: `ev_${Date.now()}`,
    candidateId: "candidate_1",
    candidateHash: "hash_001",
    planRef: { planId: "plan_1", planVersion: 1 },
    policy: { policyId: "quality_service_v1", policyVersion: 1 },
    checker: { checkerId: "technical_probe", checkerVersion: 1 },
    kind: "technical",
    timeRanges: [],
    verdict: "fail",
    reason: "media_file_not_found",
    referenceHashes: ["hash_001"],
    confidence: "high",
    capturedAtMs: Date.now(),
    ...overrides,
  } satisfies QualityEvidence;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("proposeRepair", () => {
  it("should reject empty evidence list", () => {
    const plan = makePlan();
    const budget = makeBudgetView();
    const result = proposeRepair([], plan, budget);
    expect(result.ok).toBe(false);
  });

  it("should reject missing plan", () => {
    const evidence = [makeEvidence()];
    const budget = makeBudgetView();
    const result = proposeRepair(
      evidence,
      null as unknown as CreativePlan,
      budget,
    );
    expect(result.ok).toBe(false);
  });

  it("should reject missing budget view", () => {
    const evidence = [makeEvidence()];
    const plan = makePlan();
    const result = proposeRepair(
      evidence,
      plan,
      null as unknown as BudgetView,
    );
    expect(result.ok).toBe(false);
  });

  it("should reject attempt exceeding max", () => {
    const evidence = [makeEvidence()];
    const plan = makePlan();
    const budget = makeBudgetView();
    const result = proposeRepair(evidence, plan, budget, 4);
    expect(result.ok).toBe(false);
  });

  it("should reject evidence that all pass", () => {
    const evidence = [
      makeEvidence({ verdict: "pass", reason: "all_good" }),
    ];
    const plan = makePlan();
    const budget = makeBudgetView();
    const result = proposeRepair(evidence, plan, budget);
    expect(result.ok).toBe(false);
  });

  it("should propose material fix for media_file_not_found", () => {
    const evidence = [makeEvidence({ verdict: "fail", reason: "media_file_not_found" })];
    const plan = makePlan();
    const budget = makeBudgetView();
    const result = proposeRepair(evidence, plan, budget);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.regeneration.needed).toBe(false);
      expect(result.value.proposedChanges.some((c) => c.target === "materials")).toBe(true);
    }
  });

  it("should propose CTA overlay-only fix for CTA text changes — zero video regeneration", () => {
    const evidence = [
      makeEvidence({
        checker: { checkerId: "cta_check", checkerVersion: 1 },
        kind: "audio",
        verdict: "fail",
        reason: "cta_text_mismatch_overlay",
      }),
    ];
    const plan = makePlan();
    const budget = makeBudgetView();
    const result = proposeRepair(evidence, plan, budget);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.regeneration.needed).toBe(false);
      expect(result.value.proposedChanges.some((c) => c.target === "timeline" && c.field === "overlays")).toBe(true);
      // Budget should be within authorization for CTA-only change
      expect(result.value.budget.status).toBe("within_authorization");
    }
  });

  it("should handle CTA-only changes with overlay field even for game_promo", () => {
    const evidence = [
      makeEvidence({
        kind: "audio",
        verdict: "fail",
        reason: "cta_text_overlay_update",
      }),
    ];
    const plan = makePlan({ scenario: "game_promo" });
    const budget = makeBudgetView();
    const result = proposeRepair(evidence, plan, budget);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.regeneration.needed).toBe(false);
      expect(result.value.proposedChanges[0]?.field).toBe("overlays");
    }
  });

  it("should handle ad_series CTA text change as overlay-only", () => {
    const evidence = [
      makeEvidence({
        kind: "audio",
        verdict: "fail",
        reason: "cta_display_text_incorrect",
      }),
    ];
    const plan = makePlan({
      scenario: "ad_series",
      story: {
        productName: "Test",
        brandConstraints: [],
        scenes: [],
        cta: { text: "Buy now" },
      },
    });
    const budget = makeBudgetView();
    const result = proposeRepair(evidence, plan, budget);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.regeneration.needed).toBe(false);
    }
  });

  it("should propose redownload-only for download failures", () => {
    const evidence = [
      makeEvidence({
        checker: { checkerId: "download_check", checkerVersion: 1 },
        kind: "technical",
        verdict: "fail",
        reason: "download_timeout_from_provider",
      }),
    ];
    const plan = makePlan();
    const budget = makeBudgetView();
    const result = proposeRepair(evidence, plan, budget);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.regeneration.needed).toBe(false);
      expect(result.value.regeneration.mode).toBe("reference");
      expect(result.value.regeneration.instruction).toContain("Retry download");
    }
  });

  it("should propose targeted anchor fix for identity drift, not blind full regenerate", () => {
    const evidence = [
      makeEvidence({
        checker: { checkerId: "identity_check", checkerVersion: 1 },
        kind: "identity",
        verdict: "fail",
        reason: "character_identity_drift",
        referenceHashes: ["anchor_hash_001"],
      }),
    ];
    const plan = makePlan();
    const budget = makeBudgetView();
    const result = proposeRepair(evidence, plan, budget);
    expect(result.ok).toBe(true);
    if (result.ok) {
      // Identity fail should propose anchor fix
      expect(result.value.proposedChanges.some((c) => c.target === "anchor")).toBe(true);
      // Regeneration mode should be "reference" (targeted)
      expect(result.value.regeneration.mode).toBe("reference");
      expect(result.value.regeneration.needed).toBe(true);
    }
  });

  it("should handle uncertain identity drift as regeneration with confirmation", () => {
    const evidence = [
      makeEvidence({
        kind: "identity",
        verdict: "uncertain",
        reason: "identity_drift_suspected_requires_confirmation",
        confidence: null,
      }),
    ];
    const plan = makePlan();
    const budget = makeBudgetView();
    const result = proposeRepair(evidence, plan, budget);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.regeneration.needed).toBe(true);
    }
  });

  it("should handle audio dialogue issues as material audio fix", () => {
    const evidence = [
      makeEvidence({
        checker: { checkerId: "dialogue_check", checkerVersion: 1 },
        kind: "audio",
        verdict: "fail",
        reason: "dialogue_audio_missing_line_3",
      }),
    ];
    const plan = makePlan();
    const budget = makeBudgetView();
    const result = proposeRepair(evidence, plan, budget);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.proposedChanges.some((c) => c.target === "materials")).toBe(true);
      expect(result.value.regeneration.needed).toBe(false);
    }
  });

  it("should handle timeline edit boundary issues", () => {
    const evidence = [
      makeEvidence({
        checker: { checkerId: "timeline_check", checkerVersion: 1 },
        kind: "timeline",
        verdict: "fail",
        reason: "edit_out_boundary_out_of_range",
      }),
    ];
    const plan = makePlan();
    const budget = makeBudgetView();
    const result = proposeRepair(evidence, plan, budget);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.proposedChanges.some((c) => c.target === "timeline")).toBe(true);
      expect(result.value.regeneration.needed).toBe(false);
    }
  });

  it("should escalate with attempt count", () => {
    const evidence = [
      makeEvidence({ verdict: "fail", reason: "media_file_not_found" }),
    ];
    const plan = makePlan();
    const budget = makeBudgetView();
    const result = proposeRepair(evidence, plan, budget, 2);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.attempt).toBe(2);
    }
  });

  it("should produce a valid RepairProposal shape", () => {
    const evidence = [
      makeEvidence({ verdict: "fail", reason: "duration_too_short" }),
    ];
    const plan = makePlan();
    const budget = makeBudgetView();
    const result = proposeRepair(evidence, plan, budget);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const proposal = result.value;
      expect(proposal.proposalId).toBeTruthy();
      expect(proposal.evidenceIds).toHaveLength(1);
      expect(proposal.proposedChanges.length).toBeGreaterThanOrEqual(1);
      expect(typeof proposal.regeneration.needed).toBe("boolean");
      expect(proposal.budget.status).toBeTruthy();
      expect(proposal.attempt).toBe(1);
    }
  });

  it("should mark budget as requires_approval when full regeneration is needed", () => {
    const evidence = [
      makeEvidence({ verdict: "fail", reason: "duration_too_short: actual=500ms, target=5000ms" }),
    ];
    const plan = makePlan();
    const budget = makeBudgetView({ authorizationMinor: 1000 });
    const result = proposeRepair(evidence, plan, budget);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.regeneration.needed).toBe(true);
      expect(result.value.budget.status).toBe("requires_approval");
    }
  });

  it("should handle multiple evidence correctly", () => {
    const evidence = [
      makeEvidence({
        evidenceId: "ev_1",
        kind: "technical",
        verdict: "fail",
        reason: "media_file_not_found",
      }),
      makeEvidence({
        evidenceId: "ev_2",
        kind: "audio",
        verdict: "fail",
        reason: "audio_track_missing",
      }),
    ];
    const plan = makePlan();
    const budget = makeBudgetView();
    const result = proposeRepair(evidence, plan, budget);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.evidenceIds).toHaveLength(2);
      // Should have distinct proposed changes
      expect(result.value.proposedChanges.length).toBeGreaterThanOrEqual(1);
    }
  });
});