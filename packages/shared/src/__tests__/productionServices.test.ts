import { describe, expect, it } from "vitest";
import {
  type CreativePlan,
  type PlanPatch,
  validateCreativePlan,
  validatePlanPatch,
} from "../creativePlan.js";
import {
  type GenerationSnapshot,
  validateCapabilityProfile,
  validateMaterialManifest,
} from "../productionMedia.js";
import { validateQualityEvidence, validateRepairProposal } from "../productionQuality.js";
import { validateRunCommand } from "../productionRun.js";
import {
  PRODUCTION_SERVICE_KEYS,
  createProductionServices,
  isServiceWired,
} from "../productionServices.js";
import { adSeriesPlan, comicDramaPlan, gamePromoPlan } from "./fixtures/creativePlanFixtures.js";

/**
 * C1 contract baseline (A-05): every production contract (CP / MP / RUN / QE /
 * PORTS) must round-trip through plain JSON without losing validation, accept
 * its documented fixtures and reject drift. Downstream groups build against
 * exactly these exports — copying types or patching with `any` is a C1 defect.
 */

describe("C1 baseline: creative plans serialize per scenario", () => {
  const plans: Array<[string, Record<string, unknown>]> = [
    ["comic_drama", comicDramaPlan()],
    ["game_promo", gamePromoPlan()],
    ["ad_series", adSeriesPlan()],
  ];

  for (const [scenario, plan] of plans) {
    it(`round-trips a ${scenario} plan through JSON`, () => {
      const result = validateCreativePlan(JSON.parse(JSON.stringify(plan)));
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.scenario).toBe(scenario);
        expect(result.value.format).toBe("creative_plan_v1");
        expect(result.value.schemaVersion).toBe(1);
      }
    });
  }

  it("round-trips a typed patch with CAS base revision", () => {
    const comic = comicDramaPlan();
    const patch: PlanPatch = {
      patchId: "patch_c1",
      planId: comic.planId as string,
      baseRevision: comic.revision as number,
      summary: "C1 序列化基线",
      ops: [
        {
          op: "upsert_deliverables",
          deliverables: comic.deliverables.slice(0, 1) as CreativePlan["deliverables"],
        },
      ],
    };
    const parsed = validatePlanPatch(JSON.parse(JSON.stringify(patch)));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.ops[0]?.op).toBe("upsert_deliverables");
    }
  });

  it("keeps old plan shapes out (unknown version drift is rejected, not migrated silently)", () => {
    const drifted = JSON.parse(JSON.stringify(comicDramaPlan())) as Record<string, unknown>;
    drifted.format = "creative_plan_v0";
    expect(validateCreativePlan(drifted)).toMatchObject({
      ok: false,
      code: "unsupported_version",
    });
  });
});

describe("C1 baseline: media contracts", () => {
  it("round-trips a material manifest with role/modality bindings", () => {
    const manifest = {
      manifestId: "mfest_c1",
      planId: "plan_c1",
      planRevision: 2,
      materials: [
        {
          materialId: "mat_1",
          assetId: "asset_1",
          revision: 1,
          contentHash: "sha256_c1",
          modality: "image",
          semanticRole: "identity",
          subjectIds: ["anc_1"],
          required: true,
          order: 0,
        },
        {
          materialId: "mat_2",
          modality: "audio",
          semanticRole: "voice",
          subjectIds: [],
          required: false,
          order: 1,
        },
      ],
    };
    const parsed = validateMaterialManifest(JSON.parse(JSON.stringify(manifest)));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.materials).toHaveLength(2);
  });

  it("round-trips a capability profile with separated contract version and health", () => {
    const profile = {
      profileId: "prof_c1",
      profileVersion: 1,
      provider: "volcengine",
      service: "volcengine_ark",
      modelId: "doubao-seedance-2-5-260628",
      modes: ["text", "first", "last", "first_last", "reference", "edit", "extend"],
      promptStage: "creative_instruction",
      constraints: {
        minDurationMs: 4000,
        maxDurationMs: 30000,
        maxImages: 30,
        maxVideos: 10,
        maxAudios: 10,
        maxTotalReferences: 50,
        audio: "optional",
        resolutions: ["480p", "720p", "1080p"],
        aspectRatios: ["16:9", "9:16", "1:1"],
      },
      exclusiveModePairs: [],
      accountEnabled: false,
      health: { status: "unknown", checkedAtMs: 0 },
    };
    const parsed = validateCapabilityProfile(JSON.parse(JSON.stringify(profile)));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.health.status).toBe("unknown");
  });

  it("round-trips a frozen generation snapshot whose canonical hash is recomputable", async () => {
    const { computeSnapshotCanonicalHash } = await import("../productionMedia.js");
    const snapshot: GenerationSnapshot = {
      snapshotId: "snap_c1",
      mode: "first_last",
      planRef: { planId: "plan_c1", revision: 2 },
      groupId: "grp_c1",
      profileRef: { profileId: "prof_c1", profileVersion: 1 },
      adapter: "vendorVideo@1.0.0",
      prompt: { stage: "creative_instruction", final: "首尾帧之间平滑推进" },
      parameters: {
        targetDurationMs: 6000,
        providerDurationSec: -1,
        resolution: "720p",
        aspectRatio: "16:9",
        seed: null,
        generateAudio: false,
        frameCount: 144,
      },
      references: [
        {
          materialId: "mat_first",
          contentHash: "sha256_first",
          semanticRole: "first_frame",
          order: 0,
        },
        {
          materialId: "mat_last",
          contentHash: "sha256_last",
          semanticRole: "last_frame",
          order: 1,
        },
      ],
      canonicalHash: "",
    };
    snapshot.canonicalHash = computeSnapshotCanonicalHash(snapshot);
    const roundTripped = JSON.parse(JSON.stringify(snapshot)) as GenerationSnapshot;
    expect(computeSnapshotCanonicalHash(roundTripped)).toBe(snapshot.canonicalHash);
  });
});

describe("C1 baseline: run commands and evidence", () => {
  it("round-trips the five run commands", () => {
    expect(
      validateRunCommand(
        "start",
        JSON.parse(
          JSON.stringify({
            projectId: "proj_c1",
            planRef: { planId: "plan_c1", revision: 2 },
            deliverableIds: ["dlv_1"],
            executionMode: "interactive",
            requestId: "req_c1",
            expectedRevision: 0,
            actor: "user_7",
          }),
        ),
      ).ok,
    ).toBe(true);
    expect(
      validateRunCommand(
        "decision",
        JSON.parse(
          JSON.stringify({
            runId: "run_c1",
            decisionId: "dec_c1",
            displayedSnapshotHash: "h1",
            answer: { resolution: "revised", answeredBy: "user_7", answeredAtMs: 5 },
          }),
        ),
      ).ok,
    ).toBe(true);
    expect(
      validateRunCommand(
        "control",
        JSON.parse(JSON.stringify({ runId: "run_c1", action: "cancel", actor: "user_7" })),
      ).ok,
    ).toBe(true);
    expect(validateRunCommand("read", { runId: "run_c1" }).ok).toBe(true);
    expect(
      validateRunCommand("revision", {
        runId: "run_c1",
        patch: {
          patchId: "patch_c1",
          planId: "plan_c1",
          baseRevision: 2,
          summary: "s",
          ops: [{ op: "remove_shots", ids: ["shot_1"] }],
        },
        actor: "user_7",
      }).ok,
    ).toBe(true);
  });

  it("round-trips quality evidence and repair proposals", () => {
    const evidence = {
      evidenceId: "evd_c1",
      candidateId: "cand_c1",
      candidateHash: "sha256_c1media",
      planRef: { planId: "plan_c1", planVersion: 2 },
      policy: { policyId: "pol_c1", policyVersion: 1 },
      checker: { checkerId: "identity_checker", checkerVersion: 1 },
      kind: "identity",
      timeRanges: [{ startMs: 0, endMs: 2000 }],
      verdict: "uncertain",
      reason: "样张不足",
      referenceHashes: [],
      confidence: null,
      capturedAtMs: 10,
    };
    expect(validateQualityEvidence(JSON.parse(JSON.stringify(evidence))).ok).toBe(true);

    const proposal = {
      proposalId: "rep_c1",
      reason: "第一镜身份漂移",
      evidenceIds: ["evd_c1"],
      affected: {
        shotIds: ["shot_1"],
        groupIds: ["grp_c1"],
        anchorIds: ["anc_1"],
        deliverableIds: [],
      },
      proposedChanges: [{ target: "regenerate", description: "重生成第一组" }],
      regeneration: { needed: true, mode: "reference" },
      budget: { status: "requires_approval", estimateMinor: 200, currency: "CNY" },
      attempt: 1,
    };
    expect(validateRepairProposal(JSON.parse(JSON.stringify(proposal))).ok).toBe(true);
  });
});

describe("C1 baseline: service ports", () => {
  it("exposes the closed port set and fails loudly when unwired", async () => {
    expect(PRODUCTION_SERVICE_KEYS).toHaveLength(8);
    const services = createProductionServices();
    for (const key of PRODUCTION_SERVICE_KEYS) {
      expect(isServiceWired(services, key)).toBe(false);
    }
    for (const key of PRODUCTION_SERVICE_KEYS) {
      await expect(services[key]({} as never)).rejects.toThrow(new RegExp(key));
    }
  });

  it("carries every shared error code in the contract vocabulary", async () => {
    const { PRODUCTION_ERROR_CODES } = await import("../creativePlan.js");
    expect([...PRODUCTION_ERROR_CODES].sort()).toEqual(
      [
        "invalid_input",
        "out_of_range",
        "reference_unavailable",
        "stale_revision",
        "unsupported_version",
        "invalid_unit",
      ].sort(),
    );
  });
});
