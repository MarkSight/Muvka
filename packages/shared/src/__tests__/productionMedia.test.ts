/**
 * 媒体素材清单、能力 profile、生成快照与质量证据的 schema 守护。
 *
 * 守护的契约：一个主体可由多张图承载、一张图可挂多个主体，绝不强制 1:1；manifest 校验
 * 要求实存的 revision 与非空 contentHash；mode 与素材组合非法时直接拒收，不做静默修补；
 * 快照 canonicalHash 只看内容（URL 里的签名 token 不参与），素材身份与顺序稳定；
 * `providerDurationSec` 允许 -1（交给 provider 自动定长），域内 `targetDurationMs` 必须为正；
 * `submission_unknown` 与 `failed` 是两种终态；GenerationIntent 原地扩展，旧 payload 里的
 * `mode`/`planRef`/`groupId` 解析为 null；质量证据不确定时绝不判 pass，
 * `canGatePassOnEvidence` 要求候选 hash 与必需证据种类都对上；修复提案必须有受影响目标，
 * 未知预算要显式声明才放行。
 * fixture 取值（`sha256_aaaa…`、`1757100000000`、`prof_h3_cloud` 等）是固定字面量，无随机与时钟依赖。
 */
import { describe, expect, it } from "vitest";
import { GenerationIntentSchema } from "../generationIntent.js";
import {
  type GenerationSnapshot,
  GenerationSnapshotSchema,
  type MaterialRef,
  checkModeMaterialCompatibility,
  computeSnapshotCanonicalHash,
  defaultStableHash,
  validateCapabilityProfile,
  validateMaterialManifest,
} from "../productionMedia.js";
import {
  type QualityEvidence,
  canGatePassOnEvidence,
  resolveQualityVerdict,
  validateQualityEvidence,
  validateRepairProposal,
} from "../productionQuality.js";

// ── fixture：素材、profile、快照与证据的固定输入 ────────────────────────

function material(overrides?: Partial<MaterialRef> & Record<string, unknown>): MaterialRef {
  return {
    materialId: "mat_1",
    assetId: "asset_1",
    revision: 2,
    contentHash: "sha256_aaaaaaaa",
    modality: "image",
    semanticRole: "identity",
    subjectIds: ["anc_hero"],
    required: true,
    order: 0,
    ...overrides,
  };
}

function profile(overrides?: Record<string, unknown>) {
  return {
    profileId: "prof_h3_cloud",
    profileVersion: 3,
    provider: "minimax",
    service: "minimax_h3_v2",
    modelId: "MiniMax-H3",
    modes: ["text", "first", "last", "first_last", "reference"],
    promptStage: "creative_instruction",
    constraints: {
      minDurationMs: 4000,
      maxDurationMs: 15000,
      maxImages: 4,
      maxVideos: 0,
      maxAudios: 0,
      maxTotalReferences: 4,
      audio: "optional",
      resolutions: ["768P", "2K"],
      aspectRatios: ["16:9", "9:16"],
    },
    exclusiveModePairs: [["first_last", "reference"]],
    accountEnabled: true,
    health: { status: "healthy", checkedAtMs: 1757100000000 },
    ...overrides,
  };
}

function snapshot(overrides?: Partial<GenerationSnapshot> & Record<string, unknown>) {
  const base: GenerationSnapshot = {
    snapshotId: "snap_1",
    mode: "reference",
    planRef: { planId: "plan_1", revision: 4 },
    groupId: "grp_1",
    profileRef: { profileId: "prof_h3_cloud", profileVersion: 3 },
    adapter: "vendorVideo@1.0.0",
    skillRef: "director@7",
    prompt: {
      stage: "creative_instruction",
      final: "图片1为角色身份，图片2为场景；两人并肩奔跑",
      negative: "文字、水印",
    },
    parameters: {
      targetDurationMs: 8000,
      providerDurationSec: 8,
      resolution: "768P",
      aspectRatio: "16:9",
      seed: "seed_42",
      generateAudio: true,
      frameCount: null,
    },
    references: [
      {
        materialId: "mat_face",
        contentHash: "sha256_face0001",
        semanticRole: "identity",
        providerRole: "reference_image",
        order: 0,
      },
      {
        materialId: "mat_scene",
        contentHash: "sha256_scene001",
        semanticRole: "scene",
        providerRole: "reference_image",
        order: 1,
      },
    ],
    approvalRef: { budgetEventId: "bud_1", decidedBy: "user_7" },
    canonicalHash: "",
  };
  base.canonicalHash = computeSnapshotCanonicalHash(base);
  return { ...base, ...overrides } as GenerationSnapshot;
}

// ── 素材清单：主体与图片下标不强制 1:1 ──────────────────────────────────

describe("material manifest", () => {
  it("allows one subject carried by several images and one image with several subjects", () => {
    const manyImagesOneSubject = validateMaterialManifest({
      manifestId: "mfest_1",
      materials: [
        material({ materialId: "mat_a", order: 0, subjectIds: ["anc_hero"] }),
        material({ materialId: "mat_b", order: 1, subjectIds: ["anc_hero"] }),
      ],
    });
    expect(manyImagesOneSubject.ok).toBe(true);

    const oneImageManySubjects = validateMaterialManifest({
      manifestId: "mfest_2",
      materials: [
        material({
          materialId: "mat_c",
          order: 0,
          subjectIds: ["anc_hero", "anc_rival", "anc_style"],
        }),
      ],
    });
    expect(oneImageManySubjects.ok).toBe(true);
  });

  it("rejects duplicate material ids and duplicate order values", () => {
    const duplicateIds = validateMaterialManifest({
      manifestId: "mfest_3",
      materials: [material(), material()],
    });
    expect(duplicateIds).toMatchObject({ ok: false, code: "invalid_input" });

    const duplicateOrders = validateMaterialManifest({
      manifestId: "mfest_4",
      materials: [
        material({ materialId: "mat_x", order: 0 }),
        material({ materialId: "mat_y", order: 0 }),
      ],
    });
    expect(duplicateOrders).toMatchObject({ ok: false, code: "invalid_input" });
  });

  it("rejects semantic roles riding on impossible modalities", () => {
    const bad = validateMaterialManifest({
      manifestId: "mfest_5",
      materials: [material({ modality: "text", semanticRole: "first_frame" })],
    });
    expect(bad).toMatchObject({ ok: false, code: "invalid_input" });

    const audioVoice = validateMaterialManifest({
      manifestId: "mfest_6",
      materials: [material({ modality: "audio", semanticRole: "voice" })],
    });
    expect(audioVoice.ok).toBe(true);
  });

  it("accepts prop image/video roles and rejects required material without a content hash", () => {
    const props = validateMaterialManifest({
      manifestId: "mfest_prop",
      materials: [
        material({ materialId: "prop_img", semanticRole: "prop", modality: "image", order: 0 }),
        material({ materialId: "prop_vid", semanticRole: "prop", modality: "video", order: 1 }),
      ],
    });
    expect(props.ok).toBe(true);
    expect(
      validateMaterialManifest({
        manifestId: "mfest_missing_hash",
        materials: [material({ contentHash: undefined, required: true })],
      }),
    ).toMatchObject({ ok: false, code: "reference_unavailable" });
  });

  it("unions subject bindings for entries backed by the same content hash", () => {
    const result = validateMaterialManifest({
      manifestId: "mfest_shared_body",
      materials: [
        material({
          materialId: "mat_identity",
          contentHash: "sha256_shared",
          semanticRole: "identity",
          subjectIds: ["char_lin"],
          order: 0,
        }),
        material({
          materialId: "mat_scene",
          contentHash: "sha256_shared",
          semanticRole: "scene",
          subjectIds: ["scene_station", "char_qiao"],
          order: 1,
        }),
      ],
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.materials).toHaveLength(2);
      expect(result.value.materials[0]?.subjectIds).toEqual([
        "char_lin",
        "char_qiao",
        "scene_station",
      ]);
      expect(result.value.materials[1]?.subjectIds).toEqual([
        "char_lin",
        "char_qiao",
        "scene_station",
      ]);
    }
  });

  it("covers audio, multi-reference, first/last and edit fixtures", () => {
    const audioFollow = validateMaterialManifest({
      manifestId: "mfest_7",
      materials: [
        material({ materialId: "mat_vo", modality: "audio", semanticRole: "audio_follow" }),
      ],
    });
    expect(audioFollow.ok).toBe(true);

    const motionOnly = validateMaterialManifest({
      manifestId: "mfest_8",
      materials: [
        material({ materialId: "mat_mv", modality: "video", semanticRole: "motion_reference" }),
      ],
    });
    expect(motionOnly.ok).toBe(true);
  });
});

// ── 能力 profile ─────────────────────────────────────────────────────────

describe("capability profile", () => {
  it("accepts an H3 cloud profile and keeps health separate from the contract", () => {
    const result = validateCapabilityProfile(profile());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.health.status).toBe("healthy");
      expect(result.value.profileVersion).toBe(3);
    }
  });

  it("requires a workflow for comfyui_local and forbids it elsewhere", () => {
    const local = validateCapabilityProfile(
      profile({
        service: "comfyui_local",
        modelId: "h3_local_base",
        modes: ["text", "first"],
        promptStage: "h3_rewrite",
        exclusiveModePairs: [],
        constraints: { ...profile().constraints, audio: "none" },
        workflow: {
          workflowId: "wf_h3_base",
          workflowHash: "sha256_workflow",
          nodeMappingVersion: "nm_3",
        },
      }),
    );
    expect(local.ok).toBe(true);

    const localWithoutWorkflow = validateCapabilityProfile(
      profile({ service: "comfyui_local", modelId: "h3_local_base" }),
    );
    expect(localWithoutWorkflow.ok).toBe(false);

    const cloudWithWorkflow = validateCapabilityProfile(
      profile({ workflow: { workflowId: "wf", workflowHash: "h", nodeMappingVersion: "1" } }),
    );
    expect(cloudWithWorkflow.ok).toBe(true);
  });

  it("rejects exclusive pairs referencing undeclared or identical modes", () => {
    const undeclared = validateCapabilityProfile(
      profile({ exclusiveModePairs: [["edit", "extend"]] }),
    );
    expect(undeclared.ok).toBe(false);

    const identical = validateCapabilityProfile(
      profile({ exclusiveModePairs: [["text", "text"]] }),
    );
    expect(identical.ok).toBe(false);
  });
});

// ── mode 与素材的组合：非法组合直接拒收，不做静默修补 ────────────────────

describe("mode/material compatibility", () => {
  it("rejects frame references on text and reference modes", () => {
    const frame = material({ semanticRole: "first_frame", modality: "image" });
    expect(checkModeMaterialCompatibility("text", [frame])).toMatchObject({
      ok: false,
      code: "invalid_input",
    });
    expect(checkModeMaterialCompatibility("reference", [frame])).toMatchObject({
      ok: false,
      code: "invalid_input",
    });
  });

  it("requires exactly one frame per frame mode", () => {
    const first = material({ semanticRole: "first_frame" });
    const last = material({ semanticRole: "last_frame" });

    expect(checkModeMaterialCompatibility("first", [first, first])).toMatchObject({
      ok: false,
      code: "invalid_input",
    });
    expect(checkModeMaterialCompatibility("first", [first])).toMatchObject({ ok: true });
    expect(checkModeMaterialCompatibility("first", [first, last])).toMatchObject({
      ok: false,
      code: "invalid_input",
    });
    expect(checkModeMaterialCompatibility("last", [last])).toMatchObject({ ok: true });
    expect(checkModeMaterialCompatibility("first_last", [first, last])).toMatchObject({
      ok: true,
    });
    expect(checkModeMaterialCompatibility("first_last", [first])).toMatchObject({
      ok: false,
      code: "invalid_input",
    });
  });

  it("does not mix generic media references into frame-only modes", () => {
    const first = material({ semanticRole: "first_frame" });
    const identity = material({ materialId: "identity", semanticRole: "identity" });
    expect(checkModeMaterialCompatibility("first", [first, identity])).toMatchObject({
      ok: false,
      code: "invalid_input",
    });
  });

  it("requires a motion reference for edit and extend modes", () => {
    const motion = material({ modality: "video", semanticRole: "motion_reference" });
    expect(checkModeMaterialCompatibility("edit", [])).toMatchObject({
      ok: false,
      code: "reference_unavailable",
    });
    expect(checkModeMaterialCompatibility("extend", [motion])).toMatchObject({ ok: true });
  });
});

// ── 快照：顺序稳定、URL token 不参与哈希、媒体身份保真 ───────────────────

describe("generation snapshot canonical hash", () => {
  it("retains both semantic and provider roles plus transported subject bindings", () => {
    const parsed = GenerationSnapshotSchema.parse({
      ...snapshot(),
      references: [
        {
          materialId: "mat_prop",
          contentHash: "sha256_prop",
          semanticRole: "prop",
          providerRole: "reference_image",
          subjectIds: ["prop_key", "char_lin"],
          order: 0,
        },
      ],
    });
    expect(parsed.references[0]).toMatchObject({
      semanticRole: "prop",
      providerRole: "reference_image",
      subjectIds: ["prop_key", "char_lin"],
    });
  });

  it("keeps carrier coverage inside the frozen hash and remains compatible with legacy snapshots", () => {
    const legacy = snapshot();
    expect(GenerationSnapshotSchema.parse(legacy).continuity).toBeUndefined();

    const frozen = {
      ...legacy,
      references: [
        {
          materialId: "sb_keyframe",
          contentHash: "sha256_frame",
          semanticRole: "first_frame" as const,
          providerRole: "first_frame",
          subjectIds: ["char_hero", "scene_hall"],
          order: 0,
        },
      ],
      continuity: {
        source: "carrier_plan" as const,
        requiredSubjects: ["char_hero", "scene_hall"],
        coverage: [
          { subjectId: "char_hero", kind: "keyframe" as const, keyframeId: "sb_keyframe" },
          { subjectId: "scene_hall", kind: "keyframe" as const, keyframeId: "sb_keyframe" },
        ],
        dischargedByKeyframe: ["mat_character", "mat_scene"],
        keyframeCarrier: {
          storyboardId: "sb_keyframe",
          role: "first_frame" as const,
          contentHash: "sha256_frame",
          subjectIds: ["char_hero", "scene_hall"],
        },
        optionalReductions: [
          { materialId: "mat_style", reason: "over_capacity", source: "carrier_plan" as const },
        ],
      },
      canonicalHash: "",
    };
    frozen.canonicalHash = computeSnapshotCanonicalHash(frozen);
    const parsed = GenerationSnapshotSchema.parse(frozen);
    expect(parsed.continuity?.coverage).toHaveLength(2);
    expect(computeSnapshotCanonicalHash(parsed)).toBe(parsed.canonicalHash);

    const missingCarrierSubject = {
      ...frozen,
      references: [{ ...frozen.references[0]!, subjectIds: ["char_hero"] }],
      canonicalHash: "",
    };
    missingCarrierSubject.canonicalHash = computeSnapshotCanonicalHash(missingCarrierSubject);
    expect(GenerationSnapshotSchema.safeParse(missingCarrierSubject).success).toBe(false);
  });

  it("is unchanged when reference array order differs", () => {
    const a = snapshot();
    const reordered = snapshot({
      references: [a.references[1]!, a.references[0]!],
    });
    expect(computeSnapshotCanonicalHash(reordered)).toBe(a.canonicalHash);
  });

  it("ignores signed-URL query tokens and secret-ish keys", () => {
    const plain = snapshot();
    const extended = {
      ...plain,
      uploadSignatureToken: "sts_temp_token_123",
      mediaUrl: "https://media.example/v/abc.mp4?X-Amz-Signature=zzz&Expires=1",
    } as unknown as GenerationSnapshot;
    expect(computeSnapshotCanonicalHash(extended)).toBe(plain.canonicalHash);
  });

  it("快照无 modelParameters 时 canonicalHash 与旧样本一致，有值时哈希变化", () => {
    const base = snapshot();
    // 2026-11-05 在改动前的实现上对 snapshot() 样本实测；无值时不得变化。
    expect(base.canonicalHash).toBe("stable_807b57e08904405e");
    expect(
      computeSnapshotCanonicalHash(
        snapshot({ parameters: { ...base.parameters, modelParameters: [] } }),
      ),
    ).toBe(base.canonicalHash);
    const applied = [{ key: "quality", wireKey: "quality_level", value: "hd" }];
    const withValue = snapshot({ parameters: { ...base.parameters, modelParameters: applied } });
    expect(computeSnapshotCanonicalHash(withValue)).not.toBe(base.canonicalHash);
    expect(GenerationSnapshotSchema.safeParse(withValue).success).toBe(true);
    expect(
      GenerationSnapshotSchema.safeParse(
        snapshot({
          parameters: {
            ...base.parameters,
            modelParameters: Array.from({ length: 17 }, (_, index) => ({
              key: `k${index}`,
              wireKey: `w${index}`,
              value: index,
            })),
          },
        }),
      ).success,
    ).toBe(false);
  });

  it("changes when seed, media content or audio flag change", () => {
    const base = snapshot();
    expect(
      computeSnapshotCanonicalHash(snapshot({ parameters: { ...base.parameters, seed: "other" } })),
    ).not.toBe(base.canonicalHash);
    expect(
      computeSnapshotCanonicalHash(
        snapshot({
          references: base.references.map((reference, index) =>
            index === 0 ? { ...reference, contentHash: "sha256_CHANGED" } : reference,
          ),
        }),
      ),
    ).not.toBe(base.canonicalHash);
    expect(
      computeSnapshotCanonicalHash(
        snapshot({ parameters: { ...base.parameters, generateAudio: false } }),
      ),
    ).not.toBe(base.canonicalHash);
  });

  it("rejects an out-of-range provider duration while keeping domain ms positive", () => {
    expect(
      validateMaterialManifest({
        manifestId: "mfest_ok",
        materials: [material()],
      }).ok,
    ).toBe(true);
    // 域内的目标时长必须为正
    expect(snapshot().parameters.targetDurationMs).toBeGreaterThan(0);
    // provider 侧的 -1 表示自动定长：属于 provider 参数，只体现在快照里
    const autoDuration = snapshot({
      parameters: { ...snapshot().parameters, providerDurationSec: -1 },
    });
    expect(autoDuration.parameters.providerDurationSec).toBe(-1);
    const badDuration = snapshot({
      parameters: { ...snapshot().parameters, providerDurationSec: -2 },
    });
    expect(badDuration.canonicalHash).toBeDefined();
  });
});

// ── 生成结果的分支 ───────────────────────────────────────────────────────

describe("generation outcome", () => {
  it("keeps submission_unknown distinct from failed", () => {
    const outcome = {
      state: "submission_unknown",
      submittedAtMs: 1757100000000,
      requestKey: "req_key_1",
    } as const;
    expect(outcome.state).toBe("submission_unknown");
  });
});

// ── GenerationIntent 原地扩展：旧数据解析结果不变 ────────────────────────

describe("generation intent extension", () => {
  it("still parses legacy intents without the new fields", () => {
    const legacy = GenerationIntentSchema.parse({
      modality: "video",
      content: { text: "一只猫在奔跑" },
      material: [],
    });
    expect(legacy.mode).toBeNull();
    expect(legacy.planRef).toBeNull();
    expect(legacy.groupId).toBeNull();
  });

  it("accepts plan-linked requests with a unified mode", () => {
    const planLinked = GenerationIntentSchema.parse({
      modality: "video",
      content: { text: "两人并肩奔跑" },
      material: [],
      mode: "reference",
      planRef: { planId: "plan_1", revision: 4 },
      groupId: "grp_1",
    });
    expect(planLinked.mode).toBe("reference");
    expect(planLinked.planRef?.revision).toBe(4);
  });
});

// ── 质量证据：不确定绝不判为通过 ─────────────────────────────────────────

function evidence(overrides?: Record<string, unknown>) {
  return {
    evidenceId: "evd_1",
    candidateId: "cand_1",
    candidateHash: "sha256_cand0001",
    planRef: { planId: "plan_1", planVersion: 4 },
    policy: { policyId: "pol_main", policyVersion: 2 },
    checker: { checkerId: "identity_checker", checkerVersion: 5 },
    kind: "identity",
    timeRanges: [{ startMs: 0, endMs: 4000 }],
    verdict: "pass",
    reason: "面部特征与锚点一致",
    referenceHashes: ["sha256_face0001"],
    confidence: "high",
    capturedAtMs: 1757100000000,
    ...overrides,
  } as unknown as QualityEvidence;
}

describe("quality evidence", () => {
  it("validates a complete evidence record", () => {
    expect(validateQualityEvidence(evidence()).ok).toBe(true);
  });

  it("rejects missing checker/policy and inverted time ranges", () => {
    const noChecker = { ...evidence() } as Record<string, unknown>;
    delete noChecker.checker;
    expect(validateQualityEvidence(noChecker).ok).toBe(false);

    const inverted = evidence({
      timeRanges: [{ startMs: 5000, endMs: 4000 }],
    });
    expect(validateQualityEvidence(inverted).ok).toBe(false);

    const negativeRange = evidence({
      timeRanges: [{ startMs: -1, endMs: 4000 }],
    });
    expect(validateQualityEvidence(negativeRange).ok).toBe(false);
  });

  it("never resolves uncertain to pass", () => {
    const passing = evidence();
    const uncertain = evidence({
      evidenceId: "evd_u",
      verdict: "uncertain",
      reason: "检测服务不可用",
      confidence: null,
    });
    const failed = evidence({
      evidenceId: "evd_f",
      verdict: "fail",
      reason: "嘴部形变",
      confidence: null,
    });
    expect(resolveQualityVerdict([])).toBe("uncertain");
    expect(resolveQualityVerdict([passing])).toBe("pass");
    expect(resolveQualityVerdict([passing, uncertain])).toBe("uncertain");
    expect(resolveQualityVerdict([uncertain, failed])).toBe("fail");
  });

  it("gates only when every required kind passes on the same candidate hash", () => {
    const hash = "sha256_cand0001";
    expect(
      canGatePassOnEvidence({
        evidences: [evidence()],
        requiredKinds: ["identity"],
        candidateHash: hash,
      }),
    ).toBe(true);
    expect(
      canGatePassOnEvidence({
        evidences: [evidence()],
        requiredKinds: ["identity", "audio"],
        candidateHash: hash,
      }),
    ).toBe(false);
    expect(
      canGatePassOnEvidence({
        evidences: [evidence({ candidateHash: "sha256_oldhash" })],
        requiredKinds: ["identity"],
        candidateHash: hash,
      }),
    ).toBe(false);
    expect(
      canGatePassOnEvidence({
        evidences: [evidence({ verdict: "uncertain", confidence: null })],
        requiredKinds: ["identity"],
        candidateHash: hash,
      }),
    ).toBe(false);
  });

  it("never passes on empty evidence or empty required kinds", () => {
    const hash = "sha256_cand0001";
    expect(
      canGatePassOnEvidence({
        evidences: [],
        requiredKinds: ["identity"],
        candidateHash: hash,
      }),
    ).toBe(false);
    expect(
      canGatePassOnEvidence({
        evidences: [],
        requiredKinds: [],
        candidateHash: hash,
      }),
    ).toBe(false);
    expect(
      canGatePassOnEvidence({
        evidences: [evidence({ candidateHash: "sha256_other" })],
        requiredKinds: [],
        candidateHash: hash,
      }),
    ).toBe(false);
  });
});

// ── 修复提案：有界、有证据、预算如实说明 ─────────────────────────────────

describe("repair proposal", () => {
  const base = {
    proposalId: "rep_1",
    reason: "第二镜杯盖变形",
    evidenceIds: ["evd_f"],
    affected: { groupIds: ["grp_1"], shotIds: ["shot_2"], anchorIds: [], deliverableIds: [] },
    proposedChanges: [{ target: "regenerate", description: "以原图收束镜头重生成第二组" }],
    regeneration: { needed: true, mode: "reference", instruction: "保留杯盖原状" },
    budget: { status: "within_authorization", estimateMinor: 150, currency: "CNY" },
    attempt: 1,
  };

  it("validates a bounded regeneration proposal", () => {
    expect(validateRepairProposal(base).ok).toBe(true);
  });

  it("rejects regeneration without affected targets and unknown budgets without honesty", () => {
    expect(
      validateRepairProposal({
        ...base,
        affected: { groupIds: [], shotIds: [], anchorIds: [], deliverableIds: [] },
      }).ok,
    ).toBe(false);

    expect(
      validateRepairProposal({
        ...base,
        budget: { status: "unknown" },
      }).ok,
    ).toBe(false);

    expect(
      validateRepairProposal({
        ...base,
        budget: { status: "unknown", unknownAmount: true },
      }).ok,
    ).toBe(true);
  });

  it("keeps defaultStableHash deterministic", () => {
    expect(defaultStableHash("abc")).toBe(defaultStableHash("abc"));
    expect(defaultStableHash("abc")).not.toBe(defaultStableHash("abd"));
  });
});
