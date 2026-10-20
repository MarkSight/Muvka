import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type MuvkaDb,
  assets,
  createDb,
  deliveryGateRuns,
  derivedAssets,
  mediaAssetVersions,
  mediaCandidates,
  projects,
  runMigrations,
  scriptEpisodes,
  storyboardAssets,
  storyboards,
  tasks,
  users,
  videoCandidates,
  videoTrackReferences,
  videoTracks,
} from "@muvka/db";
import {
  type ContinuityKeyframeCandidate,
  type ResolveCapabilityProfileInput,
  resolveCapabilityProfile,
} from "@muvka/providers";
import type { AssetVisualSpec, ContinuityAuditItem } from "@muvka/shared";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import {
  type ContinuityGenerationAdmissionResult,
  admitContinuityGeneration,
} from "./continuityGenerationAdmission";
import {
  CONTINUITY_SELECTION_POLICY_VERSION,
  mediaCandidateBodyHash,
  mediaCandidateEvidenceFingerprint,
  readMediaCandidateSnapshotHash,
} from "./mediaCandidates";

/**
 * T-E06-F01-034 —— 入口级连续性准入的决策表。
 *
 * 每个场景都自包含：内存库加隔离的临时 Data Root（放 fixture 字节），不发 provider 请求、
 * 不调视觉模型、不读墙上时钟。准入把剧集准入（T032）、D-010 身份策略（T012）、
 * D-009 载体计划（T021）与 D-014 冻结 gate（T030）组合起来：
 *
 * - `ready`：只有每一层都放行才是；
 * - `requires_confirmation`：策略、gate、warn 与不可判定发现走这条，且只有严格的布尔
 *   `confirmed === true` 加上 actor 与 reason 才能解除；
 * - `blocked`：确定性阻断——剧集审计为 `block_deterministic`、载体计划失败、gate `fail`，
 *   这三类都不能靠确认通过；
 * - `unavailable`：剧集读模型读不出来，永远不会变成 ready。
 *
 * 跨层：`admitContinuityGeneration` → 剧集准入 / 身份策略 / 载体计划 / 冻结 gate →
 * `@muvka/providers` 的能力解析 → 真实 sqlite（跑真实迁移）与临时 Data Root。
 * 替身：无 mock；能力 profile 用显式输入构造，provider 与视觉服务都不参与。
 */

const migrationsDirectory = join(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
  "packages",
  "db",
  "drizzle",
);

const SCENE_IMAGE = "/media/scene.png";
const CHARACTER_IMAGE = "/media/character.png";
const PROP_IMAGE = "/media/prop.png";
const SHOT_IMAGE = "storage/fixtures/shot.png";
const SCENE_HASH = "hash-scene-v1";
const CHARACTER_HASH = "hash-character-v1";
const PROP_HASH = "hash-prop-v1";
const SELECTED_IMAGE = "storage/fixtures/character-canonical.png";
const SELECTED_HASH = "hash-character-canonical";
const SNAPSHOT_REF = JSON.stringify({ canonicalHash: "snapshot-hash-1" });
const INPUT_FINGERPRINT = "fingerprint-1";
const fixtureDataRoot = mkdtempSync(join(tmpdir(), "continuity-admission-data-"));
const previousDataRoot = process.env.MUVKA_DATA_DIR;
process.env.MUVKA_DATA_DIR = fixtureDataRoot;

afterAll(() => {
  if (previousDataRoot === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = previousDataRoot;
  rmSync(fixtureDataRoot, { recursive: true, force: true });
});

function makeDb(): MuvkaDb {
  const db = createDb(":memory:");
  runMigrations(db, migrationsDirectory);
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "Novel", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_2", userId: "usr_1", name: "Other", createdAt: 1, updatedAt: 1 })
    .run();
  return db;
}

function seedEpisode(
  db: MuvkaDb,
  id: string,
  enforcement: "off" | "warn" | "block_deterministic",
  projectId = "prj_1",
): void {
  db.insert(scriptEpisodes)
    .values({
      id,
      projectId,
      episode: 1,
      name: `Episode ${id}`,
      continuityPolicy: "manual",
      continuityEnforcement: enforcement,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}

function seedMediaVersion(db: MuvkaDb, dataRef: string, sha256: string): void {
  db.insert(mediaAssetVersions)
    .values({
      id: `mav_${sha256}`,
      ownerUserId: "usr_1",
      dataRef,
      sha256,
      byteLength: 1024,
      mediaKind: "image",
      mediaType: "image/png",
      createdAt: 1,
    })
    .run();
}

function characterSpec(canonicalName = "Lin"): AssetVisualSpec {
  return {
    version: 1,
    kind: "character",
    canonicalName,
    aliases: [],
    sourceRefs: [],
    lockedFields: [],
    negativeTraits: [],
    immutableTraits: ["scar over the left brow"],
    defaultCostume: ["grey travel coat"],
    signatureMarks: ["silver earring"],
  };
}

function sceneSpec(canonicalName = "Alley"): AssetVisualSpec {
  return {
    version: 1,
    kind: "scene",
    canonicalName,
    aliases: [],
    sourceRefs: [],
    lockedFields: [],
    negativeTraits: [],
    anchors: ["red door"],
    zones: [],
    entrances: ["north stair"],
    cameraAxes: [],
  };
}

function seedAsset(
  db: MuvkaDb,
  input: {
    id: string;
    type: string;
    name: string;
    imagePath?: string | null;
    hash?: string | null;
    visualSpec?: AssetVisualSpec | null;
    projectId?: string;
    /** 保留当前图片但删掉它的媒体版本行，让哈希无法证明。 */
    hashIndexed?: boolean;
  },
): void {
  const projectId = input.projectId ?? "prj_1";
  const imagePath = input.imagePath === undefined ? `/media/${input.id}.png` : input.imagePath;
  db.insert(assets)
    .values({
      id: input.id,
      projectId,
      type: input.type,
      name: input.name,
      generatedImagePath: imagePath,
      sheetConfirmedImagePath: imagePath,
      structured: input.visualSpec ? { visualSpec: input.visualSpec } : {},
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  if (imagePath && input.hash && input.hashIndexed !== false) {
    seedMediaVersion(db, imagePath, input.hash);
  }
}

function seedDerivedAsset(
  db: MuvkaDb,
  input: { id: string; baseAssetId: string; imagePath?: string | null; hash?: string | null },
): void {
  db.insert(derivedAssets)
    .values({
      id: input.id,
      projectId: "prj_1",
      baseAssetId: input.baseAssetId,
      kind: "costume",
      name: `Derived ${input.id}`,
      generatedImagePath: input.imagePath ?? null,
      generationState: "succeeded",
      createdAt: 1,
    })
    .run();
  if (input.imagePath && input.hash) seedMediaVersion(db, input.imagePath, input.hash);
}

function seedStoryboard(
  db: MuvkaDb,
  input: {
    id: string;
    episodeId?: string | null;
    projectId?: string;
    imagePath?: string | null;
    joins?: Array<{ assetId: string; projectId?: string }>;
    continuityState?: boolean;
    /** 镜头声明的连续性状态里的场次/顺序/天气。 */
    sceneNo?: number;
    order?: number;
    weather?: string;
  },
): void {
  db.insert(storyboards)
    .values({
      id: input.id,
      projectId: input.projectId ?? "prj_1",
      scriptEpisodeId: input.episodeId === undefined ? "ep_warn" : input.episodeId,
      episode: 1,
      sceneNo: input.sceneNo ?? 1,
      order: input.order ?? 1,
      visualPrompt: `prompt for ${input.id}`,
      imagePath: input.imagePath === undefined ? SHOT_IMAGE : input.imagePath,
      videoDesc:
        input.continuityState === false
          ? {}
          : {
              continuityState: {
                version: 1,
                timeOfDay: "night",
                weather: input.weather ?? "rain",
                characters: [],
                predecessorStoryboardId: null,
                allowedChanges: [],
              },
            },
      relatedAssetIds: [],
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  (input.joins ?? []).forEach((join, index) => {
    db.insert(storyboardAssets)
      .values({
        id: `sba_${input.id}_${join.assetId}`,
        projectId: join.projectId ?? input.projectId ?? "prj_1",
        storyboardId: input.id,
        assetId: join.assetId,
        assetKind: "asset",
        order: index,
      })
      .run();
  });
}

function seedTrack(
  db: MuvkaDb,
  input: {
    id: string;
    episodeId?: string | null;
    projectId?: string;
    refs?: string[];
  },
): void {
  const projectId = input.projectId ?? "prj_1";
  db.insert(videoTracks)
    .values({
      id: input.id,
      projectId,
      scriptEpisodeId: input.episodeId === undefined ? "ep_warn" : input.episodeId,
      order: 0,
      prompt: `prompt for ${input.id}`,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  (input.refs ?? []).forEach((assetId, order) => {
    db.insert(videoTrackReferences)
      .values({
        id: `vtr_${input.id}_${order}`,
        projectId,
        videoTrackId: input.id,
        sourceKind: "asset",
        sourceId: assetId,
        role: "reference_image",
        order,
      })
      .run();
  });
}

function seedSelectedMediaCandidate(
  db: MuvkaDb,
  input: {
    id: string;
    targetKind: "asset" | "derived_asset" | "storyboard";
    targetId: string;
    projectId?: string;
    filePath?: string | null;
    snapshotRef?: string | null;
    inputFingerprint?: string | null;
    state?: string;
  },
): void {
  db.insert(mediaCandidates)
    .values({
      id: input.id,
      projectId: input.projectId ?? "prj_1",
      targetKind: input.targetKind,
      targetId: input.targetId,
      mediaKind: "image",
      filePath: input.filePath === undefined ? SELECTED_IMAGE : input.filePath,
      state: input.state ?? "succeeded",
      selected: true,
      generationSnapshotRef: input.snapshotRef ?? null,
      inputFingerprint: input.inputFingerprint ?? null,
      createdAt: 1,
      selectedAt: 1,
    })
    .run();
}

function gateFingerprintFor(input: {
  filePath: string | null;
  snapshotRef: string | null;
  inputFingerprint: string | null;
}): string {
  if (input.filePath) {
    const fixturePath = join(fixtureDataRoot, input.filePath);
    mkdirSync(dirname(fixturePath), { recursive: true });
    writeFileSync(fixturePath, "stable gate fixture bytes");
  }
  const bodyHash = mediaCandidateBodyHash({ filePath: input.filePath });
  const { snapshotHash } = readMediaCandidateSnapshotHash({
    generationSnapshotRef: input.snapshotRef,
    inputFingerprint: input.inputFingerprint,
  });
  if (!bodyHash || !snapshotHash) throw new Error("fixture candidate has no gate identity");
  return mediaCandidateEvidenceFingerprint({ bodyHash, snapshotHash });
}

function seedGateRun(
  db: MuvkaDb,
  input: {
    id: string;
    candidateKind: "media_candidate" | "video_candidate";
    candidateId: string;
    status: string;
    filePath: string | null;
    snapshotRef: string | null;
    inputFingerprint: string | null;
    manualDecision?: Record<string, unknown> | null;
  },
): void {
  db.insert(deliveryGateRuns)
    .values({
      id: input.id,
      projectId: "prj_1",
      candidateKind: input.candidateKind,
      candidateId: input.candidateId,
      policyVersion: CONTINUITY_SELECTION_POLICY_VERSION,
      sourceFingerprint: gateFingerprintFor({
        filePath: input.filePath,
        snapshotRef: input.snapshotRef,
        inputFingerprint: input.inputFingerprint,
      }),
      status: input.status,
      manualDecision: input.manualDecision ?? null,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}

/** 生产解析器接纳的 H3 云契约；T035 传入的就是这份 profile。 */
function h3ProfileInput(
  implementedModes: ResolveCapabilityProfileInput["implementedModes"] = [
    "text",
    "first",
    "last",
    "first_last",
    "reference",
  ],
): ResolveCapabilityProfileInput {
  return {
    service: "minimax_h3_v2",
    modelName: "MiniMax-H3",
    accountEnabled: true,
    health: { status: "healthy", checkedAtMs: 1 },
    ...(implementedModes ? { implementedModes } : {}),
  };
}

/**
 * 只有文本的部署。Ark 不带 `exclusiveModePairs`，所以收窄的模式集合在这里仍是合法 profile；
 * H3 契约不同——生产解析器会保留它声明的 reference/帧配对。
 */
function textOnlyProfileInput(): ResolveCapabilityProfileInput {
  return {
    service: "volcengine_ark",
    modelName: "doubao-seedance-2-5-260628",
    accountEnabled: true,
    health: { status: "healthy", checkedAtMs: 1 },
    implementedModes: ["text"],
  };
}

/** 同一份 Ark 契约收窄到只支持首帧：没有任何 reference 载体。 */
function firstFrameOnlyProfileInput(): ResolveCapabilityProfileInput {
  return {
    service: "volcengine_ark",
    modelName: "doubao-seedance-2-5-260628",
    accountEnabled: true,
    health: { status: "healthy", checkedAtMs: 1 },
    implementedModes: ["first"],
  };
}

/** 场景 + 角色 + 道具：都带媒体版本、哈希与规范的 visualSpec。 */
function seedVisualSubjects(db: MuvkaDb): void {
  seedAsset(db, {
    id: "asset_scene",
    type: "scene",
    name: "Alley",
    imagePath: SCENE_IMAGE,
    hash: SCENE_HASH,
    visualSpec: sceneSpec(),
  });
  seedAsset(db, {
    id: "asset_char",
    type: "character",
    name: "Lin",
    imagePath: CHARACTER_IMAGE,
    hash: CHARACTER_HASH,
    visualSpec: characterSpec(),
  });
  seedAsset(db, {
    id: "asset_prop",
    type: "prop",
    name: "Lantern",
    imagePath: PROP_IMAGE,
    hash: PROP_HASH,
  });
}

function admit(
  db: MuvkaDb,
  input: Parameters<typeof admitContinuityGeneration>[1],
): ContinuityGenerationAdmissionResult {
  const result = admitContinuityGeneration(db, input);
  if (!result.ok) throw new Error(`admission failed with ${result.code}: ${result.message}`);
  return result.value;
}

function admitFailure(db: MuvkaDb, input: Parameters<typeof admitContinuityGeneration>[1]) {
  const result = admitContinuityGeneration(db, input);
  if (result.ok) throw new Error("expected the admission to fail");
  return result;
}

function itemsWithCode(items: readonly ContinuityAuditItem[], code: string): ContinuityAuditItem[] {
  return items.filter((item) => item.code === code);
}

const CONFIRMED = { confirmed: true, actor: "user_1", reason: "reviewed the evidence" };

describe("生成入口共享的 continuity admission", () => {
  describe("asset 生成（D-010 preserve / replace / initial）", () => {
    it("preserve_identity：已有 canonical 与 gate pass 时 ready，并规划 reference 载体", () => {
      const db = makeDb();
      seedEpisode(db, "ep_off", "off");
      seedVisualSubjects(db);
      seedSelectedMediaCandidate(db, {
        id: "mcd_char_v2",
        targetKind: "asset",
        targetId: "asset_char",
        filePath: SELECTED_IMAGE,
        snapshotRef: SNAPSHOT_REF,
        inputFingerprint: INPUT_FINGERPRINT,
      });
      seedMediaVersion(db, SELECTED_IMAGE, SELECTED_HASH);
      seedGateRun(db, {
        id: "dgr_pass",
        candidateKind: "media_candidate",
        candidateId: "mcd_char_v2",
        status: "pass",
        filePath: SELECTED_IMAGE,
        snapshotRef: SNAPSHOT_REF,
        inputFingerprint: INPUT_FINGERPRINT,
      });

      const result = admit(db, {
        projectId: "prj_1",
        target: { kind: "asset", assetId: "asset_char" },
        episodeId: "ep_off",
      });

      expect(result.decision).toBe("ready");
      expect(result.code).toBeNull();
      expect(result.requiresConfirmation).toBe(false);
      expect(result.details.stage).toBe("none");
      expect(result.identityPlan?.mode).toBe("preserve_identity");
      expect(result.identityPlan?.manifest.materials).toEqual([
        expect.objectContaining({
          modality: "image",
          semanticRole: "identity",
          contentHash: SELECTED_HASH,
          required: true,
        }),
      ]);
      expect(result.gate).toMatchObject({
        status: "pass",
        stale: false,
        candidateId: "mcd_char_v2",
      });
      expect(result.confirmation).toEqual({
        required: false,
        satisfied: false,
        pending: ["actor", "confirmed", "reason"],
      });
    });

    it("preserve_identity 在 capability 存在时给出 planned reference 载体", () => {
      const db = makeDb();
      seedVisualSubjects(db);
      seedSelectedMediaCandidate(db, {
        id: "mcd_char_v2",
        targetKind: "asset",
        targetId: "asset_char",
        filePath: SELECTED_IMAGE,
        snapshotRef: SNAPSHOT_REF,
        inputFingerprint: INPUT_FINGERPRINT,
      });
      seedMediaVersion(db, SELECTED_IMAGE, SELECTED_HASH);
      seedGateRun(db, {
        id: "dgr_pass",
        candidateKind: "media_candidate",
        candidateId: "mcd_char_v2",
        status: "pass",
        filePath: SELECTED_IMAGE,
        snapshotRef: SNAPSHOT_REF,
        inputFingerprint: INPUT_FINGERPRINT,
      });

      const result = admit(db, {
        projectId: "prj_1",
        target: { kind: "asset", assetId: "asset_char" },
        capabilityProfileInput: h3ProfileInput(),
      });

      expect(result.decision).toBe("ready");
      expect(result.carrierPlan?.mode).toBe("reference");
      expect(result.carrierPlan?.coverage.asset_char).toEqual({
        subjectId: "asset_char",
        kind: "material",
        materialId: "mcd_char_v2",
      });
      expect(result.profile).toMatchObject({
        profileId: "minimax_h3_v2:MiniMax-H3",
        profileVersion: 1,
      });
    });

    it("derive asset 走同一条 identity policy（base 的 visualSpec 与 derived 的 canonical）", () => {
      const db = makeDb();
      seedVisualSubjects(db);
      seedDerivedAsset(db, {
        id: "dva_costume",
        baseAssetId: "asset_char",
        imagePath: "storage/fixtures/costume.png",
        hash: "hash-costume-v1",
      });
      seedSelectedMediaCandidate(db, {
        id: "mcd_costume",
        targetKind: "derived_asset",
        targetId: "dva_costume",
        filePath: "storage/fixtures/costume.png",
        snapshotRef: SNAPSHOT_REF,
        inputFingerprint: INPUT_FINGERPRINT,
      });
      seedGateRun(db, {
        id: "dgr_costume",
        candidateKind: "media_candidate",
        candidateId: "mcd_costume",
        status: "manual",
        filePath: "storage/fixtures/costume.png",
        snapshotRef: SNAPSHOT_REF,
        inputFingerprint: INPUT_FINGERPRINT,
        manualDecision: { decision: "approve", reviewerId: "user_1", reason: "approved by hand" },
      });

      const result = admit(db, {
        projectId: "prj_1",
        target: { kind: "derived_asset", derivedAssetId: "dva_costume" },
      });

      expect(result.decision).toBe("ready");
      expect(result.targetKind).toBe("derived_asset");
      expect(result.identityPlan?.mode).toBe("preserve_identity");
      expect(result.gate).toMatchObject({ status: "manual" });
    });

    it("replace_identity 未确认时 requires_confirmation，绝不 ready", () => {
      const db = makeDb();
      seedVisualSubjects(db);
      seedSelectedMediaCandidate(db, {
        id: "mcd_char_v2",
        targetKind: "asset",
        targetId: "asset_char",
        filePath: SELECTED_IMAGE,
      });

      const result = admit(db, {
        projectId: "prj_1",
        target: {
          kind: "asset",
          assetId: "asset_char",
          requestedMode: "replace_identity",
          expectedSelectedCandidateId: "mcd_char_v2",
        },
      });

      expect(result.decision).toBe("requires_confirmation");
      expect(result.code).toBe("visual_gate_confirmation_required");
      expect(result.details.stage).toBe("identity_policy");
      expect(result.details.identityPolicyFailure).toBe("replace_confirmation_required");
      expect(result.confirmation.pending).toEqual(["actor", "confirmed", "reason"]);
      expect(result.identityPlan).toBeNull();
    });

    it("replace_identity 在 confirmed 为严格 boolean 且 actor/reason 齐备时 ready", () => {
      const db = makeDb();
      seedVisualSubjects(db);
      seedSelectedMediaCandidate(db, {
        id: "mcd_char_v2",
        targetKind: "asset",
        targetId: "asset_char",
        filePath: SELECTED_IMAGE,
      });

      const result = admit(db, {
        projectId: "prj_1",
        target: {
          kind: "asset",
          assetId: "asset_char",
          requestedMode: "replace_identity",
          expectedSelectedCandidateId: "mcd_char_v2",
        },
        ...CONFIRMED,
      });

      expect(result.decision).toBe("ready");
      expect(result.identityPlan?.mode).toBe("replace_identity");
      // replace_identity 通过 visualSpec 携带必需的文本约束。
      expect(result.identityPlan?.textEvidence?.canonicalName).toBe("Lin");
      expect(result.identityPlan?.manifest.materials[0]?.modality).toBe("text");
    });

    it("replace_identity 的 expected candidate 过期时要求重新确认，而不是静默替换", () => {
      const db = makeDb();
      seedVisualSubjects(db);
      seedSelectedMediaCandidate(db, {
        id: "mcd_char_v2",
        targetKind: "asset",
        targetId: "asset_char",
        filePath: SELECTED_IMAGE,
      });

      const result = admit(db, {
        projectId: "prj_1",
        target: {
          kind: "asset",
          assetId: "asset_char",
          requestedMode: "replace_identity",
          expectedSelectedCandidateId: "mcd_char_v1",
        },
        ...CONFIRMED,
      });

      expect(result.decision).toBe("requires_confirmation");
      expect(result.code).toBe("visual_gate_confirmation_required");
      expect(result.details.identityPolicyFailure).toBe("selected_candidate_changed");
      expect(result.confirmation.pending).toEqual(["expectedSelectedCandidateId"]);
    });

    it("initial：没有旧图时以 visualSpec 作为 required 文本约束并通过 text 载体", () => {
      const db = makeDb();
      seedAsset(db, {
        id: "asset_fresh",
        type: "character",
        name: "Fresh",
        imagePath: null,
        visualSpec: characterSpec("Fresh"),
      });

      const result = admit(db, {
        projectId: "prj_1",
        target: { kind: "asset", assetId: "asset_fresh" },
        capabilityProfileInput: h3ProfileInput(),
      });

      expect(result.decision).toBe("ready");
      expect(result.identityPlan?.mode).toBe("initial");
      expect(result.identityPlan?.textEvidence?.canonicalName).toBe("Fresh");
      expect(result.carrierPlan?.mode).toBe("text");
      expect(result.carrierPlan?.selectedMaterialIds).toHaveLength(1);
    });

    it("initial 缺 visualSpec 时为 unverifiable_legacy，确认后才 ready（无 spec 计划留空）", () => {
      const db = makeDb();
      seedAsset(db, { id: "asset_plain", type: "character", name: "Unspecced", imagePath: null });

      const blocked = admit(db, {
        projectId: "prj_1",
        target: { kind: "asset", assetId: "asset_plain" },
      });
      expect(blocked.decision).toBe("requires_confirmation");
      expect(blocked.code).toBe("unverifiable_legacy");
      expect(blocked.details.stage).toBe("identity_policy");
      expect(blocked.details.identityPolicyFailure).toBe("visual_spec_unavailable");

      const confirmed = admit(db, {
        projectId: "prj_1",
        target: { kind: "asset", assetId: "asset_plain" },
        ...CONFIRMED,
      });
      expect(confirmed.decision).toBe("ready");
      expect(confirmed.identityPlan).toBeNull();
    });

    it("preserve_identity 缺 content hash 时为不可绕过的 reference_unavailable", () => {
      const db = makeDb();
      seedVisualSubjects(db);
      // 有规范候选，但没有任何媒体版本能证明它的哈希。
      seedSelectedMediaCandidate(db, {
        id: "mcd_nohash",
        targetKind: "asset",
        targetId: "asset_char",
        filePath: "/media/unhashed.png",
      });

      const result = admit(db, {
        projectId: "prj_1",
        target: { kind: "asset", assetId: "asset_char" },
        ...CONFIRMED,
      });

      expect(result.decision).toBe("blocked");
      expect(result.code).toBe("reference_unavailable");
      expect(result.findings).toContainEqual(
        expect.objectContaining({
          code: "reference_unavailable",
          source: "identity_policy",
          confirmable: false,
          details: expect.objectContaining({ identityPolicy: "preserve_identity" }),
        }),
      );
    });

    it("当前图没有 candidate 行时按 legacy unverifiable 处理，确认后可继续", () => {
      const db = makeDb();
      seedVisualSubjects(db);

      const result = admit(db, {
        projectId: "prj_1",
        target: { kind: "asset", assetId: "asset_prop" },
      });

      expect(result.decision).toBe("requires_confirmation");
      expect(result.code).toBe("unverifiable_legacy");
      expect(result.details.stage).toBe("visual_gate");
      expect(result.details.gateStatus).toBe("legacy_unverifiable");
      expect(result.gate).toBeNull();

      const confirmed = admit(db, {
        projectId: "prj_1",
        target: { kind: "asset", assetId: "asset_prop" },
        ...CONFIRMED,
      });
      expect(confirmed.decision).toBe("ready");
    });
  });

  describe("storyboard 与 video 生成（D-009 前置载体计划）", () => {
    it("storyboard 图：off 策略下 ready 且 reference 载体覆盖全部 required subject", () => {
      const db = makeDb();
      seedEpisode(db, "ep_off", "off");
      seedVisualSubjects(db);
      seedStoryboard(db, {
        id: "sb_1",
        episodeId: "ep_off",
        joins: [{ assetId: "asset_scene" }, { assetId: "asset_char" }, { assetId: "asset_prop" }],
      });

      const result = admit(db, {
        projectId: "prj_1",
        target: { kind: "storyboard", storyboardId: "sb_1" },
        capabilityProfileInput: h3ProfileInput(),
      });

      expect(result.decision).toBe("ready");
      expect(result.code).toBeNull();
      expect(result.carrierPlan?.mode).toBe("reference");
      expect(result.carrierPlan?.keyframeCarrierUsed).toBe(false);
      // 必需视觉参考限 2 个（场景 + 主角色），道具只作文字提及，不占载体。
      expect(Object.keys(result.carrierPlan?.coverage ?? {}).sort()).toEqual([
        "asset_char",
        "asset_scene",
      ]);
      expect(result.carrierPlan?.optionalReductions).toEqual([]);
    });

    it("同一条 storyboard 在 warn 策略下需要严格确认，确认后 ready", () => {
      const db = makeDb();
      seedEpisode(db, "ep_warn", "warn");
      seedVisualSubjects(db);
      seedStoryboard(db, {
        id: "sb_1",
        episodeId: "ep_warn",
        joins: [{ assetId: "asset_scene" }, { assetId: "asset_char" }],
      });

      const pending = admit(db, {
        projectId: "prj_1",
        target: { kind: "storyboard", storyboardId: "sb_1" },
        capabilityProfileInput: h3ProfileInput(),
      });

      expect(pending.decision).toBe("requires_confirmation");
      // warn 新分镜只是天气 / 时间等属性无法核验，不是遗留数据：码与清单必须如实标注。
      expect(pending.code).toBe("unverifiable_attributes");
      expect(pending.details.unverifiableAttributes).toEqual(
        expect.arrayContaining([expect.objectContaining({ attribute: "weather" })]),
      );
      expect(pending.details.stage).toBe("episode_audit");
      expect(pending.episode?.decision).toBe("requires_confirmation");
      expect(pending.episode?.errorCode).toBe("continuity_confirmation_required");
      expect(
        itemsWithCode(pending.episode?.audit.items ?? [], "continuity_weather_unverifiable"),
      ).toHaveLength(1);

      const confirmed = admit(db, {
        projectId: "prj_1",
        target: { kind: "storyboard", storyboardId: "sb_1" },
        capabilityProfileInput: h3ProfileInput(),
        ...CONFIRMED,
      });
      expect(confirmed.decision).toBe("ready");
      expect(confirmed.carrierPlan?.mode).toBe("reference");
    });

    it("block_deterministic 策略下审计 block 不可绕过", () => {
      const db = makeDb();
      seedEpisode(db, "ep_block", "block_deterministic");
      seedVisualSubjects(db);
      seedStoryboard(db, {
        id: "sb_1",
        episodeId: "ep_block",
        joins: [{ assetId: "asset_missing" }],
      });

      const result = admit(db, {
        projectId: "prj_1",
        target: { kind: "storyboard", storyboardId: "sb_1" },
        capabilityProfileInput: h3ProfileInput(),
        ...CONFIRMED,
      });

      expect(result.decision).toBe("blocked");
      expect(result.code).toBe("reference_unavailable");
      expect(result.details.stage).toBe("episode_audit");
      expect(result.episode?.decision).toBe("blocked");
    });

    it("video：无 selected candidate 时 ready 并给出 planned reference 载体", () => {
      const db = makeDb();
      seedEpisode(db, "ep_off", "off");
      seedVisualSubjects(db);
      seedTrack(db, {
        id: "track_1",
        episodeId: "ep_off",
        refs: ["asset_scene", "asset_char", "asset_prop"],
      });

      const result = admit(db, {
        projectId: "prj_1",
        target: { kind: "video_track", videoTrackId: "track_1" },
        capabilityProfileInput: h3ProfileInput(),
      });

      expect(result.decision).toBe("ready");
      expect(result.episodeId).toBe("ep_off");
      expect(result.carrierPlan?.mode).toBe("reference");
      expect(result.carrierPlan?.selectedMaterialIds).toHaveLength(3);
      expect(result.gate).toBeNull();
    });

    it("video：合格 keyframe 覆盖 required subject 时使用 frame 载体并记录 discharge", () => {
      const db = makeDb();
      seedEpisode(db, "ep_off", "off");
      seedVisualSubjects(db);
      seedTrack(db, {
        id: "track_1",
        episodeId: "ep_off",
        refs: ["asset_scene", "asset_char", "asset_prop"],
      });
      const keyframe: ContinuityKeyframeCandidate = {
        storyboardId: "sb_1",
        contentHash: "hash-keyframe-v1",
        subjectIds: ["asset_scene", "asset_char", "asset_prop"],
        gatePassed: true,
      };

      // 只有 profile 未声明 reference 模式时才会走到首帧路径：已声明的 reference 载体在规划顺序里优先。
      const result = admit(db, {
        projectId: "prj_1",
        target: { kind: "video_track", videoTrackId: "track_1" },
        capabilityProfileInput: firstFrameOnlyProfileInput(),
        keyframe,
      });

      expect(result.decision).toBe("ready");
      expect(result.carrierPlan?.mode).toBe("first");
      expect(result.carrierPlan?.keyframeCarrierUsed).toBe(true);
      expect(result.carrierPlan?.keyframeCarrier?.storyboardId).toBe("sb_1");
      expect(result.carrierPlan?.dischargedByKeyframe).toHaveLength(3);
      expect(
        Object.values(result.carrierPlan?.coverage ?? {}).every(
          (entry) => entry.kind === "keyframe",
        ),
      ).toBe(true);
    });

    it("video：当前候选 gate fail 时 blocked，且 confirmed 无法绕过", () => {
      const db = makeDb();
      seedEpisode(db, "ep_off", "off");
      seedVisualSubjects(db);
      seedTrack(db, { id: "track_1", episodeId: "ep_off", refs: ["asset_char"] });
      db.insert(videoCandidates)
        .values({
          id: "vcd_1",
          projectId: "prj_1",
          trackId: "track_1",
          filePath: "storage/fixtures/track-1.mp4",
          state: "succeeded",
          generationSnapshotRef: SNAPSHOT_REF,
          inputFingerprint: INPUT_FINGERPRINT,
          durationSec: 3,
          createdAt: 1,
        })
        .run();
      db.update(videoTracks).set({ selectedCandidateId: "vcd_1" }).run();
      seedGateRun(db, {
        id: "dgr_fail",
        candidateKind: "video_candidate",
        candidateId: "vcd_1",
        status: "fail",
        filePath: "storage/fixtures/track-1.mp4",
        snapshotRef: SNAPSHOT_REF,
        inputFingerprint: INPUT_FINGERPRINT,
      });

      const result = admit(db, {
        projectId: "prj_1",
        target: { kind: "video_track", videoTrackId: "track_1" },
        capabilityProfileInput: h3ProfileInput(),
        ...CONFIRMED,
      });

      expect(result.decision).toBe("blocked");
      expect(result.code).toBe("candidate_visual_mismatch");
      expect(result.details.stage).toBe("visual_gate");
      expect(result.details.gateStatus).toBe("fail");
      expect(result.requiresConfirmation).toBe(false);
      expect(result.findings).toContainEqual(
        expect.objectContaining({ code: "candidate_visual_mismatch", confirmable: false }),
      );
    });

    it("storyboard 当前候选 gate warn 时需确认，确认后 ready", () => {
      const db = makeDb();
      seedEpisode(db, "ep_off", "off");
      seedVisualSubjects(db);
      seedStoryboard(db, {
        id: "sb_1",
        episodeId: "ep_off",
        joins: [{ assetId: "asset_char" }],
      });
      seedSelectedMediaCandidate(db, {
        id: "mcd_shot",
        targetKind: "storyboard",
        targetId: "sb_1",
        filePath: SHOT_IMAGE,
        snapshotRef: SNAPSHOT_REF,
        inputFingerprint: INPUT_FINGERPRINT,
      });
      seedGateRun(db, {
        id: "dgr_warn",
        candidateKind: "media_candidate",
        candidateId: "mcd_shot",
        status: "unchecked",
        filePath: SHOT_IMAGE,
        snapshotRef: SNAPSHOT_REF,
        inputFingerprint: INPUT_FINGERPRINT,
      });

      const pending = admit(db, {
        projectId: "prj_1",
        target: { kind: "storyboard", storyboardId: "sb_1" },
        capabilityProfileInput: h3ProfileInput(),
      });
      expect(pending.decision).toBe("requires_confirmation");
      expect(pending.code).toBe("visual_gate_confirmation_required");
      expect(pending.details.gateStatus).toBe("warn");
      expect(pending.confirmation.required).toBe(true);

      const confirmed = admit(db, {
        projectId: "prj_1",
        target: { kind: "storyboard", storyboardId: "sb_1" },
        capabilityProfileInput: h3ProfileInput(),
        ...CONFIRMED,
      });
      expect(confirmed.decision).toBe("ready");
    });

    it("未声明的天气跳变：warn 下可严格确认，block_deterministic 下不可绕过", () => {
      const db = makeDb();
      seedEpisode(db, "ep_warn", "warn");
      seedEpisode(db, "ep_block", "block_deterministic");
      seedVisualSubjects(db);
      seedStoryboard(db, {
        id: "shot_1",
        episodeId: "ep_warn",
        sceneNo: 1,
        order: 1,
        joins: [{ assetId: "asset_char" }],
        weather: "rain",
      });
      seedStoryboard(db, {
        id: "shot_2",
        episodeId: "ep_warn",
        sceneNo: 1,
        order: 2,
        joins: [{ assetId: "asset_char" }],
        weather: "clear",
      });

      const pending = admit(db, {
        projectId: "prj_1",
        target: { kind: "storyboard", storyboardId: "shot_2" },
        capabilityProfileInput: h3ProfileInput(),
      });
      expect(pending.decision).toBe("requires_confirmation");
      expect(pending.code).toBe("continuity_state_conflict");
      expect(pending.details.stage).toBe("episode_audit");
      expect(pending.details.auditStatus).toBe("blocked");
      expect(pending.details.dominantAuditItem).toMatchObject({
        code: "continuity_state_conflict",
        status: "blocked",
      });

      const confirmed = admit(db, {
        projectId: "prj_1",
        target: { kind: "storyboard", storyboardId: "shot_2" },
        capabilityProfileInput: h3ProfileInput(),
        ...CONFIRMED,
      });
      expect(confirmed.decision).toBe("ready");

      db.update(scriptEpisodes).set({ continuityEnforcement: "block_deterministic" }).run();
      const blocked = admit(db, {
        projectId: "prj_1",
        target: { kind: "storyboard", storyboardId: "shot_2" },
        capabilityProfileInput: h3ProfileInput(),
        ...CONFIRMED,
      });
      expect(blocked.decision).toBe("blocked");
      expect(blocked.code).toBe("continuity_state_conflict");
      expect(blocked.requiresConfirmation).toBe(false);
    });

    it("profile 无 reference 容量时为 blocked reference_capacity_insufficient", () => {
      const db = makeDb();
      seedEpisode(db, "ep_off", "off");
      seedVisualSubjects(db);
      seedStoryboard(db, {
        id: "sb_1",
        episodeId: "ep_off",
        joins: [{ assetId: "asset_char" }],
      });

      const result = admit(db, {
        projectId: "prj_1",
        target: { kind: "storyboard", storyboardId: "sb_1" },
        capabilityProfileInput: textOnlyProfileInput(),
        ...CONFIRMED,
      });

      expect(result.decision).toBe("blocked");
      expect(result.code).toBe("reference_capacity_insufficient");
      expect(result.details.stage).toBe("carrier_plan");
      expect(result.details.plannerCode).toBe("reference_capacity_insufficient");
      expect(result.carrierPlan).toBeNull();
      expect(result.profile?.modes).toEqual(["text"]);
    });

    it("自相矛盾的 profile 声明（exclusiveModePairs 引用未声明 mode）也 fail closed", () => {
      const db = makeDb();
      seedEpisode(db, "ep_off", "off");
      seedVisualSubjects(db);
      seedStoryboard(db, {
        id: "sb_1",
        episodeId: "ep_off",
        joins: [{ assetId: "asset_char" }],
      });

      // 即使 implementedModes 收窄到只剩 text，生产解析器仍保留 H3 的 reference/帧互斥声明。
      const result = admit(db, {
        projectId: "prj_1",
        target: { kind: "storyboard", storyboardId: "sb_1" },
        capabilityProfileInput: h3ProfileInput(["text"]),
      });

      expect(result.decision).toBe("blocked");
      expect(result.code).toBe("reference_capacity_insufficient");
      expect(result.details.admissionStage).toBe("capability_profile");
      expect(result.details.profileInvalid).toBe(true);
      expect(result.details.declaredModes).toEqual(["text"]);
    });

    it("未获准入的 deployment 也是 blocked reference_capacity_insufficient", () => {
      const db = makeDb();
      seedEpisode(db, "ep_off", "off");
      seedVisualSubjects(db);
      seedStoryboard(db, {
        id: "sb_1",
        episodeId: "ep_off",
        joins: [{ assetId: "asset_char" }],
      });

      const result = admit(db, {
        projectId: "prj_1",
        target: { kind: "storyboard", storyboardId: "sb_1" },
        capabilityProfileInput: {
          service: "minimax_h3_v2",
          modelName: "MiniMax-H3",
          accountEnabled: false,
        },
      });

      expect(result.decision).toBe("blocked");
      expect(result.code).toBe("reference_capacity_insufficient");
      expect(result.details.admissionStage).toBe("capability_profile");
      expect(result.details.profileGaps).toContain("account_not_configured");
    });

    it("required material 缺 hash 时为 blocked reference_unavailable（off 策略下也不例外）", () => {
      const db = makeDb();
      seedEpisode(db, "ep_off", "off");
      seedVisualSubjects(db);
      // 道具图片在，但没有媒体版本能证明它的哈希。
      db.delete(mediaAssetVersions).where(eq(mediaAssetVersions.sha256, PROP_HASH)).run();
      seedStoryboard(db, {
        id: "sb_1",
        episodeId: "ep_off",
        joins: [{ assetId: "asset_prop" }],
      });

      const result = admit(db, {
        projectId: "prj_1",
        target: { kind: "storyboard", storyboardId: "sb_1" },
        capabilityProfileInput: h3ProfileInput(),
      });

      expect(result.decision).toBe("blocked");
      expect(result.code).toBe("reference_unavailable");
      expect(result.details.stage).toBe("carrier_plan");
      expect(result.details.plannerCode).toBe("reference_unavailable");
    });
  });

  describe("unavailable 与 legacy 旧数据", () => {
    it("新提取资产（当前版本 visualSpec、没有图片与候选）是待验证：准入不要求 confirmed", () => {
      const db = makeDb();
      seedAsset(db, {
        id: "asset_fresh",
        type: "character",
        name: "Lin",
        imagePath: null,
        visualSpec: characterSpec(),
      });

      const result = admit(db, {
        projectId: "prj_1",
        target: { kind: "asset", assetId: "asset_fresh" },
      });

      expect(result.decision).toBe("ready");
      expect(result.code).toBeNull();
      expect(result.requiresConfirmation).toBe(false);
      expect(result.findings).toEqual([]);
    });

    it("旧版本 visualSpec 的资产仍是 legacy：要求确认并给出 unverifiable_legacy", () => {
      const db = makeDb();
      seedAsset(db, {
        id: "asset_old",
        type: "character",
        name: "Lin",
        imagePath: null,
        visualSpec: { ...characterSpec(), version: 2 } as unknown as AssetVisualSpec,
      });

      const result = admit(db, {
        projectId: "prj_1",
        target: { kind: "asset", assetId: "asset_old" },
      });

      expect(result.decision).toBe("requires_confirmation");
      expect(result.code).toBe("unverifiable_legacy");
      expect(result.details.identityPolicyFailure).toBe("visual_spec_unavailable");
    });

    it("track 没有 episode 时 unavailable，确认也不会 ready", () => {
      const db = makeDb();
      seedTrack(db, { id: "track_orphan", episodeId: null });

      const result = admit(db, {
        projectId: "prj_1",
        target: { kind: "video_track", videoTrackId: "track_orphan" },
        capabilityProfileInput: h3ProfileInput(),
        ...CONFIRMED,
      });

      expect(result.decision).toBe("unavailable");
      expect(result.code).toBe("unverifiable_legacy");
      expect(result.details.stage).toBe("episode_unresolved");
      expect(result.details.readModelReason).toBe("target_has_no_episode");
      expect(result.episode).toBeNull();
      expect(result.requiresConfirmation).toBe(false);
    });

    it("storyboard 指向不存在的 episode 时审计不可读，永不 ready", () => {
      const db = makeDb();
      seedVisualSubjects(db);
      seedStoryboard(db, {
        id: "sb_ghost",
        episodeId: "ep_ghost",
        joins: [{ assetId: "asset_char" }],
      });

      const result = admit(db, {
        projectId: "prj_1",
        target: { kind: "storyboard", storyboardId: "sb_ghost" },
        capabilityProfileInput: h3ProfileInput(),
        ...CONFIRMED,
      });

      expect(result.decision).toBe("unavailable");
      expect(result.code).toBe("unverifiable_legacy");
      expect(result.details.stage).toBe("episode_read_model");
      expect(result.details.readModelReason).toBe("audit_unavailable");
    });
  });

  describe("strict boolean 确认契约与项目边界", () => {
    it.each([
      ["字符串 true", "true"],
      ["数字 1", 1],
      ["对象", {}],
      ["数组", []],
    ] as const)("confirmed 为%s 时不算确认", (_label, confirmed) => {
      const db = makeDb();
      seedEpisode(db, "ep_warn", "warn");
      seedVisualSubjects(db);
      seedStoryboard(db, { id: "sb_1", episodeId: "ep_warn", joins: [{ assetId: "asset_char" }] });

      const result = admit(db, {
        projectId: "prj_1",
        target: { kind: "storyboard", storyboardId: "sb_1" },
        capabilityProfileInput: h3ProfileInput(),
        confirmed,
        actor: "user_1",
        reason: "reviewed",
      });

      expect(result.decision).toBe("requires_confirmation");
      expect(result.confirmation.pending).toContain("confirmed");
      expect(result.confirmation.satisfied).toBe(false);
      expect(result.details.invalidConfirmationInputs).toEqual(["confirmed"]);
    });

    it("confirmed=true 但缺 actor/reason 时仍要求确认，并列出所缺输入", () => {
      const db = makeDb();
      seedEpisode(db, "ep_warn", "warn");
      seedVisualSubjects(db);
      seedStoryboard(db, { id: "sb_1", episodeId: "ep_warn", joins: [{ assetId: "asset_char" }] });

      const result = admit(db, {
        projectId: "prj_1",
        target: { kind: "storyboard", storyboardId: "sb_1" },
        capabilityProfileInput: h3ProfileInput(),
        confirmed: true,
      });

      expect(result.decision).toBe("requires_confirmation");
      expect(result.confirmation.pending).toEqual(["actor", "reason"]);
    });

    it("blank actor/reason 不算确认", () => {
      const db = makeDb();
      seedEpisode(db, "ep_warn", "warn");
      seedVisualSubjects(db);
      seedStoryboard(db, { id: "sb_1", episodeId: "ep_warn", joins: [{ assetId: "asset_char" }] });

      const result = admit(db, {
        projectId: "prj_1",
        target: { kind: "storyboard", storyboardId: "sb_1" },
        capabilityProfileInput: h3ProfileInput(),
        confirmed: true,
        actor: "   ",
        reason: "  ",
      });

      expect(result.decision).toBe("requires_confirmation");
      expect(result.confirmation.pending).toEqual(["actor", "reason"]);
      expect(result.details.invalidConfirmationInputs).toEqual(["actor", "reason"]);
    });

    it("跨项目 target 一律 not_found，不泄漏其他项目的对象", () => {
      const db = makeDb();
      seedEpisode(db, "ep_other", "off", "prj_2");
      seedAsset(db, {
        id: "asset_other",
        type: "character",
        name: "Other",
        projectId: "prj_2",
        visualSpec: characterSpec("Other"),
      });
      seedStoryboard(db, { id: "sb_other", episodeId: "ep_other", projectId: "prj_2" });

      expect(
        admitFailure(db, { projectId: "prj_1", target: { kind: "asset", assetId: "asset_other" } })
          .code,
      ).toBe("not_found");
      expect(
        admitFailure(db, {
          projectId: "prj_1",
          target: { kind: "storyboard", storyboardId: "sb_other" },
        }).code,
      ).toBe("not_found");
      expect(
        admitFailure(db, {
          projectId: "prj_1",
          target: { kind: "asset", assetId: "asset_other" },
          episodeId: "ep_other",
        }).code,
      ).toBe("not_found");
      expect(
        admitFailure(db, {
          projectId: "prj_1",
          target: { kind: "asset", assetId: "missing_asset" },
        }).code,
      ).toBe("not_found");
    });

    it("显式 episode 必须拥有该 target", () => {
      const db = makeDb();
      seedEpisode(db, "ep_off", "off");
      seedEpisode(db, "ep_2", "off");
      seedVisualSubjects(db);
      seedStoryboard(db, { id: "sb_1", episodeId: "ep_off", joins: [{ assetId: "asset_char" }] });

      expect(
        admitFailure(db, {
          projectId: "prj_1",
          target: { kind: "storyboard", storyboardId: "sb_1" },
          episodeId: "ep_2",
        }).code,
      ).toBe("invalid_relation");
    });

    it("同时给出 profile input 与已解析 profile 时拒绝歧义输入", () => {
      const db = makeDb();
      seedEpisode(db, "ep_off", "off");
      seedVisualSubjects(db);
      seedStoryboard(db, { id: "sb_1", episodeId: "ep_off", joins: [{ assetId: "asset_char" }] });
      const admitted = resolveCapabilityProfile(h3ProfileInput());
      if (admitted.status !== "available" || admitted.profile === null) {
        throw new Error("fixture profile is not admitted");
      }

      expect(
        admitFailure(db, {
          projectId: "prj_1",
          target: { kind: "storyboard", storyboardId: "sb_1" },
          capabilityProfileInput: h3ProfileInput(),
          capabilityProfile: admitted.profile,
        }).code,
      ).toBe("invalid_input");

      // 只给一份已经准入过的 profile 就足以规划载体。
      const planned = admit(db, {
        projectId: "prj_1",
        target: { kind: "storyboard", storyboardId: "sb_1" },
        capabilityProfile: admitted.profile,
      });
      expect(planned.decision).toBe("ready");
      expect(planned.carrierPlan?.mode).toBe("reference");
      expect(planned.profile?.profileId).toBe("minimax_h3_v2:MiniMax-H3");
    });

    it("admission 不写库：不创建 task、candidate 或 gate 行", () => {
      const db = makeDb();
      seedEpisode(db, "ep_warn", "warn");
      seedVisualSubjects(db);
      seedStoryboard(db, { id: "sb_1", episodeId: "ep_warn", joins: [{ assetId: "asset_char" }] });
      seedStoryboard(db, {
        id: "sb_blocked",
        episodeId: "ep_warn",
        joins: [{ assetId: "asset_prop" }],
      });
      // 道具图片在，但没有媒体版本能证明它的哈希。
      db.delete(mediaAssetVersions).where(eq(mediaAssetVersions.sha256, PROP_HASH)).run();
      const countsBefore = tableCounts(db);

      const blocked = admit(db, {
        projectId: "prj_1",
        target: { kind: "storyboard", storyboardId: "sb_blocked" },
        capabilityProfileInput: h3ProfileInput(),
        ...CONFIRMED,
      });
      const confirmed = admit(db, {
        projectId: "prj_1",
        target: { kind: "storyboard", storyboardId: "sb_1" },
        capabilityProfileInput: h3ProfileInput(),
        ...CONFIRMED,
      });

      expect(blocked.decision).toBe("blocked");
      expect(blocked.code).toBe("reference_unavailable");
      expect(confirmed.decision).toBe("ready");
      expect(tableCounts(db)).toEqual(countsBefore);
    });
  });
});

function tableCounts(db: MuvkaDb): Record<string, number> {
  return {
    tasks: db.select({ id: tasks.id }).from(tasks).all().length,
    mediaCandidates: db.select({ id: mediaCandidates.id }).from(mediaCandidates).all().length,
    videoCandidates: db.select({ id: videoCandidates.id }).from(videoCandidates).all().length,
    deliveryGateRuns: db.select({ id: deliveryGateRuns.id }).from(deliveryGateRuns).all().length,
    storyboards: db.select({ id: storyboards.id }).from(storyboards).all().length,
    assets: db.select({ id: assets.id }).from(assets).all().length,
  };
}

// 回归：docs/fixlog/2026-10-20-连贯性警告明细与重复确认.md。
it("regression: 重跑同一视觉警告不因检查记录 id 改变而再次确认（2026-10-20）", () => {
  const db = makeDb();
  seedVisualSubjects(db);
  seedSelectedMediaCandidate(db, {
    id: "mcd_repeat",
    targetKind: "asset",
    targetId: "asset_char",
    filePath: SELECTED_IMAGE,
    snapshotRef: SNAPSHOT_REF,
    inputFingerprint: INPUT_FINGERPRINT,
  });
  seedMediaVersion(db, SELECTED_IMAGE, SELECTED_HASH);
  seedGateRun(db, {
    id: "dgr_repeat",
    candidateKind: "media_candidate",
    candidateId: "mcd_repeat",
    status: "warn",
    filePath: SELECTED_IMAGE,
    snapshotRef: SNAPSHOT_REF,
    inputFingerprint: INPUT_FINGERPRINT,
  });
  const input = { projectId: "prj_1", target: { kind: "asset" as const, assetId: "asset_char" } };
  const before = admit(db, input);
  db.update(deliveryGateRuns)
    .set({ id: "dgr_repeat_new" })
    .where(eq(deliveryGateRuns.id, "dgr_repeat"))
    .run();
  const after = admit(db, input);
  expect(after.details.confirmationFingerprint).toBe(before.details.confirmationFingerprint);
  db.update(deliveryGateRuns)
    .set({ status: "fail" })
    .where(eq(deliveryGateRuns.id, "dgr_repeat_new"))
    .run();
  const failed = admit(db, input);
  expect(failed.decision).toBe("blocked");
  expect(failed.details.confirmationFingerprint).not.toBe(before.details.confirmationFingerprint);
});
