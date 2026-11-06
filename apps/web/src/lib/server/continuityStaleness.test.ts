/**
 * 连续性新鲜度（staleness）读取模型的契约回归：冻结快照与当前闭包比对、最小重生成前沿、
 * 以及各种「不可判定」状态。
 *
 * 跨层：`resolveContinuityStaleness` 与 `compareContinuitySnapshot` → `continuityMaterialCompiler`
 * 的素材派生 → `dataObjects/generationStateTransitions` 的冻结写入器 → 真实 sqlite。
 * 真实依赖：真实迁移与真实表；场景 fixture 来自 `__fixtures__/visualContinuityNovel`（两集小说）。
 * 替身：无 mock；「旧写入器写坏的快照行」用手工拼出的 JSON body 复现，不依赖历史数据。
 * 时间控制：行时间戳固定为 1/2/3/5，另有专门用例证明只有内容哈希变化才算 stale，
 * 只改别名、文案或 `updatedAt` 不算。
 */
import {
  type MuvkaDb,
  assets,
  derivedAssets,
  episodeCharacterBindings,
  mediaAssetVersions,
  mediaCandidates,
  storyboardAssets,
  storyboards,
  videoCandidates,
  videoTracks,
} from "@muvka/db";
import { type GenerationSnapshot, computeSnapshotCanonicalHash } from "@muvka/shared";
import { and, eq, inArray, not } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  VISUAL_CONTINUITY_FIXTURE,
  createVisualContinuityNovelFixture,
} from "./__fixtures__/visualContinuityNovel";
import { compileContinuityMaterials } from "./continuityMaterialCompiler";
import {
  type ContinuityCurrentMaterial,
  type ContinuityStalenessNode,
  compareContinuitySnapshot,
  continuityMaterialId,
  resolveContinuityStaleness,
} from "./continuityStaleness";
import { freezeTrackGenerationSnapshot } from "./dataObjects/generationStateTransitions";
import { recordDerivedMediaCandidate, selectMediaCandidate } from "./mediaCandidates";
import { snapshotInputFingerprint } from "./videoRemoteRecovery";

const PROJECT_ID = VISUAL_CONTINUITY_FIXTURE.projectId;
const SHOT_ID = "shot_ep1_01";
const TRACK_ID = VISUAL_CONTINUITY_FIXTURE.trackId;
const IMAGE_PROFILE = "image:generic-image:test-image-model";
const IMAGE_WORKFLOW = "workflow:image:v1";

function registerFixtureMedia(db: MuvkaDb): void {
  db.insert(mediaAssetVersions)
    .values(
      Object.values(VISUAL_CONTINUITY_FIXTURE.images).map((dataRef, index) => ({
        id: `media-${index}`,
        ownerUserId: "usr_visual",
        dataRef,
        sha256: `sha256-${index}`,
        byteLength: 100 + index,
        mediaKind: "image",
        mediaType: "image/png",
        createdAt: 1,
      })),
    )
    .run();
}

/** 换掉资产图片与哈希，但不动 `updatedAt`：用来证明新鲜度只看内容哈希，不看时间戳。 */
function replaceAssetImage(
  db: MuvkaDb,
  target: { kind: "asset" | "derived_asset"; id: string },
  dataRef: string,
  sha256: string,
): void {
  if (target.kind === "asset") {
    db.update(assets).set({ generatedImagePath: dataRef }).where(eq(assets.id, target.id)).run();
    // 角色换图后用户重新确认设定板（U2）：确认绑定的是图片路径，不同步的话新图按未确认处理。
    db.update(assets)
      .set({ sheetConfirmedImagePath: dataRef })
      .where(and(eq(assets.id, target.id), eq(assets.type, "character")))
      .run();
  } else {
    db.update(derivedAssets)
      .set({ generatedImagePath: dataRef })
      .where(eq(derivedAssets.id, target.id))
      .run();
  }
  db.insert(mediaAssetVersions)
    .values({
      id: `media-${dataRef}`,
      ownerUserId: "usr_visual",
      dataRef,
      sha256,
      byteLength: 7,
      mediaKind: "image",
      mediaType: "image/png",
      createdAt: 2,
    })
    .run();
}

/** 冻结图片编译器当时会发出的那份请求身份（手写 snapshot，字段与生产写入器一致）。 */
function freezeStoryboardSnapshot(db: MuvkaDb, storyboardId: string): GenerationSnapshot {
  const compiled = compileContinuityMaterials(db, {
    projectId: PROJECT_ID,
    target: { kind: "storyboard", id: storyboardId },
  });
  if (!compiled.ok) throw new Error(`fixture compile failed: ${compiled.message}`);
  const snapshot: GenerationSnapshot = {
    snapshotId: `snp_${storyboardId}`,
    mode: "reference",
    planRef: { planId: compiled.value.manifest.manifestId, revision: 0 },
    groupId: `group_${storyboardId}`,
    profileRef: { profileId: IMAGE_PROFILE, profileVersion: 1 },
    adapter: "continuityStaleness.test@1",
    workflowHash: IMAGE_WORKFLOW,
    prompt: { stage: "creative_instruction", final: "旧提示词：林砚在站台寻找钥匙" },
    parameters: {
      targetDurationMs: 1,
      providerDurationSec: 1,
      resolution: null,
      aspectRatio: null,
      seed: null,
      generateAudio: false,
      frameCount: null,
    },
    references: compiled.value.manifest.materials
      .filter((material) => material.modality !== "text")
      .map((material) => ({
        materialId: material.materialId,
        contentHash: material.contentHash!,
        semanticRole: material.semanticRole,
        order: material.order,
      })),
    canonicalHash: "",
  };
  snapshot.canonicalHash = computeSnapshotCanonicalHash(snapshot);
  return snapshot;
}

/** 用生产用的 freeze 助手冻结轨道快照，避免手写字段与真实写入器漂移。 */
function freezeTrackSnapshot(db: MuvkaDb, trackId: string): string {
  const compiled = compileContinuityMaterials(db, {
    projectId: PROJECT_ID,
    target: { kind: "video_track", id: trackId },
  });
  if (!compiled.ok) throw new Error(`fixture compile failed: ${compiled.message}`);
  return freezeTrackGenerationSnapshot({
    snapshotId: `snp_${trackId}`,
    mode: "reference",
    planId: compiled.value.manifest.manifestId,
    planRevision: 0,
    groupId: trackId,
    profileId: "minimax.h3:video",
    profileVersion: 2,
    adapter: "vendorVideo@test",
    workflowHash: "workflow:video:v1",
    track: {
      prompt: "林砚与乔在旧站台寻找黄铜钥匙",
      // 可选字段显式传进来：`freezeTrackGenerationSnapshot` 会把值为 undefined 的键写进快照体，
      // 而 `canonicalSnapshotJson` 把它们渲染成字面量 `undefined`，JSON 往返又会丢掉——
      // 见下方专门的回归用例。
      negativePrompt: "文字水印, 变形",
      durationSec: 6,
      model: "MiniMax-H3",
      resolution: null,
      aspectRatio: null,
      generateAudio: false,
      references: compiled.value.manifest.materials
        .filter((material) => material.modality !== "text")
        .map((material) => ({
          materialId: material.materialId,
          contentHash: material.contentHash!,
          semanticRole: material.semanticRole,
          providerRole:
            material.semanticRole === "first_frame" || material.semanticRole === "last_frame"
              ? material.semanticRole
              : "reference_image",
          order: material.order,
        })),
    },
  });
}

function storeStoryboardCandidate(
  db: MuvkaDb,
  input: {
    id: string;
    storyboardId: string;
    snapshot: GenerationSnapshot | null;
    selected?: boolean;
    state?: string;
    inputFingerprint?: string | null;
  },
): void {
  db.insert(mediaCandidates)
    .values({
      id: input.id,
      projectId: PROJECT_ID,
      targetKind: "storyboard",
      targetId: input.storyboardId,
      mediaKind: "image",
      filePath: VISUAL_CONTINUITY_FIXTURE.images.shotEp1_01,
      state: input.state ?? "succeeded",
      selected: input.selected ?? true,
      prompt: "旧提示词：林砚在站台寻找钥匙",
      model: "test-image-model",
      // 对齐图片 worker 的写法：冻结体里带着投影诊断字段，而严格的 snapshot schema 不认识它们。
      generationSnapshotRef:
        input.snapshot === null
          ? null
          : JSON.stringify({ ...input.snapshot, projectionDiagnostics: [] }),
      inputFingerprint: input.inputFingerprint ?? null,
      createdAt: 5,
      selectedAt: input.selected === false ? null : 5,
    })
    .run();
}

function storeVideoCandidate(
  db: MuvkaDb,
  input: { id: string; snapshotJson: string; state?: string; inputFingerprint?: string | null },
): void {
  db.insert(videoCandidates)
    .values({
      id: input.id,
      projectId: PROJECT_ID,
      trackId: TRACK_ID,
      state: input.state ?? "succeeded",
      durationSec: 6,
      remoteModel: "MiniMax-H3",
      generationSnapshotRef: input.snapshotJson,
      inputFingerprint: input.inputFingerprint ?? null,
      createdAt: 6,
    })
    .run();
}

function setup(options: { candidateId?: string | null; prepare?: (db: MuvkaDb) => void } = {}): {
  db: MuvkaDb;
  snapshot: GenerationSnapshot;
} {
  const db = createVisualContinuityNovelFixture();
  registerFixtureMedia(db);
  options.prepare?.(db);
  const snapshot = freezeStoryboardSnapshot(db, SHOT_ID);
  if (options.candidateId !== null) {
    storeStoryboardCandidate(db, {
      id: options.candidateId ?? "cand_shot_ep1_01",
      storyboardId: SHOT_ID,
      snapshot,
    });
  }
  return { db, snapshot };
}

function storyboardResult(db: MuvkaDb, storyboardId = SHOT_ID) {
  return resolveContinuityStaleness(db, {
    projectId: PROJECT_ID,
    target: { kind: "storyboard", storyboardId },
  });
}

/** 当前闭包素材，直接取自编译器自己的 manifest，保证与生产派生同一口径。 */
function compilerClosure(db: MuvkaDb, storyboardId: string): ContinuityCurrentMaterial[] {
  const compiled = compileContinuityMaterials(db, {
    projectId: PROJECT_ID,
    target: { kind: "storyboard", id: storyboardId },
  });
  if (!compiled.ok) throw new Error(`fixture compile failed: ${compiled.message}`);
  return compiled.value.manifest.materials.map((material) => ({
    materialId: material.materialId,
    contentHash: material.contentHash ?? null,
    modality: material.modality,
    semanticRole: material.semanticRole,
    order: material.order,
    required: material.required,
    source: { kind: "asset", id: material.assetId ?? "unknown" } as ContinuityStalenessNode,
  }));
}

/** 经分镜行换图（分镜图是首帧来源）；同时补一行媒体版本记录。 */
function replaceAssetImagePath(db: MuvkaDb, dataRef: string, sha256: string): void {
  db.update(storyboards)
    .set({ imagePath: dataRef })
    .where(and(eq(storyboards.projectId, PROJECT_ID), eq(storyboards.id, SHOT_ID)))
    .run();
  db.insert(mediaAssetVersions)
    .values({
      id: `media-${dataRef}`,
      ownerUserId: "usr_visual",
      dataRef,
      sha256,
      byteLength: 9,
      mediaKind: "image",
      mediaType: "image/png",
      createdAt: 3,
    })
    .run();
}

describe("continuity staleness read model", () => {
  it("reports an unchanged frozen storyboard request as fresh", () => {
    const { db } = setup();
    const result = storyboardResult(db);

    expect(result.status).toBe("fresh");
    expect(result.reasons).toEqual([]);
    expect(result.snapshotIntegrity).toBe("verified");
    expect(result.snapshotId).toBe(`snp_${SHOT_ID}`);
    expect(result.frozen).toBe(false);
    expect(result.deltas).toEqual([]);
    expect(result.changedMaterialIds).toEqual([]);
    expect(result.removedMaterialIds).toEqual([]);
    expect(result.addedMaterialIds).toEqual([]);
    expect(result.regenerationFrontier).toEqual([]);
    expect(result.unverifiableMaterialIds).toEqual([]);
    expect(result.requestIdentityCompared).toBe(false);
    // 必需视觉参考限 2 个（场景 + 主角色），其余挂接只作文字提及。
    expect(result.comparedReferenceHashes).toHaveLength(2);
    expect(result.currentComparisonFingerprint).toBe(result.comparisonFingerprint);
  });

  it("marks the storyboard stale when the bound asset image is replaced", () => {
    const { db } = setup();
    replaceAssetImage(
      db,
      { kind: "derived_asset", id: VISUAL_CONTINUITY_FIXTURE.derivedCostumeId },
      "https://assets.test/lin-raincoat-v2.png",
      "sha256-raincoat-v2",
    );

    const result = storyboardResult(db);

    expect(result.status).toBe("stale");
    expect(result.reasons).toContain("material_changed");
    expect(result.changedMaterialIds).toHaveLength(1);
    expect(result.removedMaterialIds).toEqual([]);
    expect(result.addedMaterialIds).toEqual([]);
    const delta = result.deltas[0]!;
    expect(delta).toMatchObject({
      kind: "changed",
      semanticRole: "identity",
      source: { kind: "derived_asset", id: VISUAL_CONTINUITY_FIXTURE.derivedCostumeId },
    });
    expect(delta.snapshotMaterialId).not.toBe(delta.currentMaterialId);
    expect(delta.snapshotContentHash).not.toBe(delta.currentContentHash);
    // 最小重生成前沿：只到发生变更的素材候选，绝不带上消费它的分镜。
    expect(result.regenerationFrontier).toEqual([
      {
        kind: "derived_asset",
        id: VISUAL_CONTINUITY_FIXTURE.derivedCostumeId,
        reason: "material_source",
        materialIds: [delta.currentMaterialId],
        reasons: ["material_changed"],
      },
    ]);
    expect(result.regenerationFrontier.some((node) => node.kind === "storyboard")).toBe(false);

    // 当前侧的 id 就是编译器自己算出的 id，说明两侧派生口径一致。
    const compiled = compileContinuityMaterials(db, {
      projectId: PROJECT_ID,
      target: { kind: "storyboard", id: SHOT_ID },
    });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const identityIds = compiled.value.manifest.materials
      .filter((material) => material.semanticRole === "identity")
      .map((material) => material.materialId);
    expect(identityIds).toContain(delta.currentMaterialId);
  });

  it("marks the storyboard stale when the effective episode binding changes", () => {
    const { db } = setup();
    db.update(episodeCharacterBindings)
      .set({ boundAssetKind: "asset", boundAssetId: "char_lin" })
      .where(eq(episodeCharacterBindings.id, "bind_ep1_lin"))
      .run();

    const result = storyboardResult(db);

    expect(result.status).toBe("stale");
    expect(result.changedMaterialIds).toHaveLength(1);
    expect(result.deltas[0]).toMatchObject({
      kind: "changed",
      semanticRole: "identity",
      source: { kind: "asset", id: "char_lin" },
    });
    expect(result.regenerationFrontier.map((node) => node.id)).toEqual(["char_lin"]);
  });

  it("stays fresh when only the scene body changes: with two characters in frame the scene is a text mention (D-313)", () => {
    const { db } = setup();
    replaceAssetImage(
      db,
      { kind: "asset", id: "scene_station_day" },
      "https://assets.test/station-day-v2.png",
      "sha256-station-day-v2",
    );

    expect(storyboardResult(db).status).toBe("fresh");
  });

  it("a replaced character image that was not re-confirmed is unavailable, not silently fresh (U2)", () => {
    const { db } = setup();
    db.update(assets)
      .set({ generatedImagePath: "https://assets.test/qiao-unconfirmed.png" })
      .where(eq(assets.id, "char_qiao"))
      .run();

    const result = storyboardResult(db);

    expect(result.status).toBe("stale");
    expect(result.reasons).toContain("current_hash_unavailable");
  });

  it("marks the storyboard stale when the second character body changes", () => {
    const { db } = setup();
    replaceAssetImage(
      db,
      { kind: "asset", id: "char_qiao" },
      "https://assets.test/qiao-v2.png",
      "sha256-qiao-v2",
    );

    const result = storyboardResult(db);

    expect(result.status).toBe("stale");
    expect(result.deltas).toEqual([
      expect.objectContaining({
        kind: "changed",
        semanticRole: "identity",
        source: { kind: "asset", id: "char_qiao" },
      }),
    ]);
    expect(result.reasons).toEqual(["material_changed"]);
    expect(result.regenerationFrontier[0]).toMatchObject({
      kind: "asset",
      id: "char_qiao",
      reason: "material_source",
    });
  });

  it("stays fresh when only a mentioned prop body changes", () => {
    const { db } = setup();
    replaceAssetImage(
      db,
      { kind: "asset", id: "prop_brass_key" },
      "https://assets.test/brass-key-v2.png",
      "sha256-brass-key-v2",
    );

    const result = storyboardResult(db);

    // 道具排在前 2 位之外，只以文字进入提示词，换图不让分镜图过期。
    expect(result.status).toBe("fresh");
    expect(result.deltas).toEqual([]);
  });

  it("marks the storyboard stale when a required prop body changes", () => {
    const { db } = setup({
      prepare: (prepared) => {
        prepared
          .delete(storyboardAssets)
          .where(
            and(
              eq(storyboardAssets.storyboardId, SHOT_ID),
              inArray(storyboardAssets.assetId, ["scene_station_day", "char_qiao"]),
            ),
          )
          .run();
      },
    });
    replaceAssetImage(
      db,
      { kind: "asset", id: "prop_brass_key" },
      "https://assets.test/brass-key-v2.png",
      "sha256-brass-key-v2",
    );

    const result = storyboardResult(db);

    expect(result.status).toBe("stale");
    expect(result.deltas).toEqual([
      expect.objectContaining({
        kind: "changed",
        semanticRole: "prop",
        source: { kind: "asset", id: "prop_brass_key" },
      }),
    ]);
    expect(result.regenerationFrontier).toEqual([
      expect.objectContaining({ kind: "asset", id: "prop_brass_key" }),
    ]);
  });

  it("stays fresh when only aliases, visualSpec prose and updatedAt change", () => {
    const { db } = setup();
    const row = db.select().from(assets).where(eq(assets.id, "char_lin")).get()!;
    const structured = row.structured as { visualSpec?: Record<string, unknown> } | null;
    db.update(assets)
      .set({
        updatedAt: 9_999,
        structured: {
          ...structured,
          visualSpec: {
            ...structured?.visualSpec,
            canonicalName: "林砚（改）",
            aliases: ["改后的别名", "Lin Yan v2"],
          },
        },
      })
      .where(eq(assets.id, "char_lin"))
      .run();
    db.update(derivedAssets)
      .set({ name: "林砚·黄色雨衣（改名）" })
      .where(eq(derivedAssets.id, VISUAL_CONTINUITY_FIXTURE.derivedCostumeId))
      .run();

    const result = storyboardResult(db);

    expect(result.status).toBe("fresh");
    expect(result.reasons).toEqual([]);
    expect(result.deltas).toEqual([]);
    expect(result.regenerationFrontier).toEqual([]);
  });

  it("marks a required material added to the closure stale", () => {
    // 冻结时只挂一个角色（必需参考不足 2 个），之后补挂场景才算新增必需素材。
    const { db } = setup({
      prepare: (prepared) => {
        prepared
          .delete(storyboardAssets)
          .where(
            and(
              eq(storyboardAssets.storyboardId, SHOT_ID),
              not(eq(storyboardAssets.assetId, "char_lin")),
            ),
          )
          .run();
      },
    });
    db.insert(storyboardAssets)
      .values({
        id: "sba_shot_ep1_01_extra",
        projectId: PROJECT_ID,
        storyboardId: SHOT_ID,
        assetId: "scene_station_night",
        assetKind: "asset",
        order: 4,
      })
      .run();

    const result = storyboardResult(db);

    expect(result.status).toBe("stale");
    expect(result.reasons).toEqual(["material_added"]);
    expect(result.addedMaterialIds).toHaveLength(1);
    expect(result.changedMaterialIds).toEqual([]);
    expect(result.deltas).toEqual([
      expect.objectContaining({
        kind: "added",
        semanticRole: "scene",
        source: { kind: "asset", id: "scene_station_night" },
      }),
    ]);
    expect(result.regenerationFrontier).toEqual([
      expect.objectContaining({
        kind: "asset",
        id: "scene_station_night",
        reason: "material_source",
      }),
    ]);
  });

  it("marks a material removed from the closure stale and points the frontier at the target", () => {
    // 冻结时必需参考是 场景 + 林；移走林后没有别的角色顶上，才是纯移除。
    const { db } = setup({
      prepare: (prepared) => {
        prepared
          .delete(storyboardAssets)
          .where(
            and(
              eq(storyboardAssets.storyboardId, SHOT_ID),
              inArray(storyboardAssets.assetId, ["char_qiao", "prop_brass_key"]),
            ),
          )
          .run();
      },
    });
    db.delete(storyboardAssets)
      .where(
        and(eq(storyboardAssets.storyboardId, SHOT_ID), eq(storyboardAssets.assetId, "char_lin")),
      )
      .run();

    const result = storyboardResult(db);

    expect(result.status).toBe("stale");
    expect(result.reasons).toEqual(["material_removed"]);
    expect(result.removedMaterialIds).toHaveLength(1);
    expect(result.changedMaterialIds).toEqual([]);
    expect(result.deltas).toEqual([
      expect.objectContaining({
        kind: "removed",
        semanticRole: "identity",
        currentMaterialId: null,
        snapshotContentHash: expect.any(String),
        source: null,
      }),
    ]);
    expect(result.regenerationFrontier).toEqual([
      expect.objectContaining({ kind: "storyboard", id: SHOT_ID, reason: "target" }),
    ]);
  });

  it("marks a candidate stale when the effective profile or workflow identity changed", () => {
    const { db } = setup();
    const result = resolveContinuityStaleness(db, {
      projectId: PROJECT_ID,
      target: { kind: "storyboard", storyboardId: SHOT_ID },
      currentRequestIdentity: {
        mode: "reference",
        profileId: "image:other-provider:other-model",
        profileVersion: 2,
        workflowHash: "workflow:image:v2",
      },
    });

    expect(result.status).toBe("stale");
    expect(result.reasons).toEqual(["profile_changed", "workflow_changed"]);
    expect(result.deltas).toEqual([]);
    expect(result.requestIdentityCompared).toBe(true);
    expect(result.currentComparisonFingerprint).not.toBe(result.comparisonFingerprint);
    expect(result.regenerationFrontier).toEqual([
      {
        kind: "storyboard",
        id: SHOT_ID,
        reason: "target",
        materialIds: [],
        reasons: ["profile_changed", "workflow_changed"],
      },
    ]);
  });

  it("marks a candidate stale when only the generation mode changed", () => {
    const { db } = setup();
    const result = resolveContinuityStaleness(db, {
      projectId: PROJECT_ID,
      target: { kind: "storyboard", storyboardId: SHOT_ID },
      currentRequestIdentity: { mode: "first_last" },
    });

    expect(result.status).toBe("stale");
    expect(result.reasons).toEqual(["mode_changed"]);
    expect(result.deltas).toEqual([]);
  });

  it("keeps a frozen in-flight video candidate on its snapshot while assets mutate", () => {
    const { db } = setup();
    const trackSnapshot = freezeTrackSnapshot(db, TRACK_ID);
    const fingerprint = snapshotInputFingerprint(trackSnapshot, {
      prompt: "",
      durationSec: 6,
      model: "MiniMax-H3",
    })!;
    storeVideoCandidate(db, {
      id: "vcand_inflight",
      snapshotJson: trackSnapshot,
      state: "remote_pending",
      inputFingerprint: fingerprint,
    });

    const before = resolveContinuityStaleness(db, {
      projectId: PROJECT_ID,
      target: { kind: "video_candidate", candidateId: "vcand_inflight" },
    });
    expect(before.status).toBe("fresh");
    expect(before.frozen).toBe(true);
    expect(before.snapshotIntegrity).toBe("verified");
    expect(before.inputFingerprintMatches).toBe(true);
    expect(before.target).toEqual({ kind: "video_track", id: TRACK_ID });

    replaceAssetImage(
      db,
      { kind: "derived_asset", id: VISUAL_CONTINUITY_FIXTURE.derivedCostumeId },
      "https://assets.test/lin-raincoat-v3.png",
      "sha256-raincoat-v3",
    );

    const after = resolveContinuityStaleness(db, {
      projectId: PROJECT_ID,
      target: { kind: "video_candidate", candidateId: "vcand_inflight" },
    });

    expect(after.status).toBe("stale");
    expect(after.frozen).toBe(true);
    expect(after.snapshotIntegrity).toBe("verified");
    // 冻结侧不受本次改动影响：变的只有当前闭包，已存快照从未被改写。
    expect(after.comparedReferenceHashes).toEqual(before.comparedReferenceHashes);
    expect(after.currentReferenceHashes).not.toEqual(before.currentReferenceHashes);
    expect(
      db
        .select({ ref: videoCandidates.generationSnapshotRef })
        .from(videoCandidates)
        .where(eq(videoCandidates.id, "vcand_inflight"))
        .get()?.ref,
    ).toBe(trackSnapshot);
  });

  it("uses the track's own frozen snapshot when no candidate row exists", () => {
    const { db } = setup({ candidateId: null });
    const trackSnapshot = freezeTrackSnapshot(db, TRACK_ID);
    db.update(videoTracks)
      .set({ generationSnapshotRef: trackSnapshot, state: "generating" })
      .where(eq(videoTracks.id, TRACK_ID))
      .run();

    const result = resolveContinuityStaleness(db, {
      projectId: PROJECT_ID,
      target: { kind: "video_track", videoTrackId: TRACK_ID },
    });

    expect(result).toMatchObject({
      status: "fresh",
      frozen: true,
      snapshotIntegrity: "verified",
      snapshotId: `snp_${TRACK_ID}`,
      target: { kind: "video_track", id: TRACK_ID },
    });
  });

  it("points the frontier at the frame source storyboard, not the track", () => {
    const { db } = setup({ candidateId: null });
    const trackSnapshot = freezeTrackSnapshot(db, TRACK_ID);
    storeVideoCandidate(db, { id: "vcand_done", snapshotJson: trackSnapshot });
    db.update(videoTracks)
      .set({ selectedCandidateId: "vcand_done", generationSnapshotRef: trackSnapshot })
      .where(eq(videoTracks.id, TRACK_ID))
      .run();
    replaceAssetImagePath(db, "https://assets.test/shot-ep1-01-v2.png", "sha256-shot-ep1-01-v2");

    const result = resolveContinuityStaleness(db, {
      projectId: PROJECT_ID,
      target: { kind: "video_track", videoTrackId: TRACK_ID },
    });

    expect(result.status).toBe("stale");
    expect(result.changedMaterialIds).toHaveLength(1);
    expect(result.deltas[0]).toMatchObject({
      kind: "changed",
      semanticRole: "first_frame",
      source: { kind: "storyboard", id: SHOT_ID },
    });
    expect(result.regenerationFrontier).toEqual([
      {
        kind: "storyboard",
        id: SHOT_ID,
        reason: "material_source",
        materialIds: [result.deltas[0]!.currentMaterialId],
        reasons: ["material_changed"],
      },
    ]);
    expect(result.regenerationFrontier.some((node) => node.kind === "video_track")).toBe(false);
  });

  it("reports a legacy candidate without a snapshot as unverifiable", () => {
    const { db } = setup({ candidateId: null });
    storeStoryboardCandidate(db, { id: "cand_legacy", storyboardId: SHOT_ID, snapshot: null });

    const result = resolveContinuityStaleness(db, {
      projectId: PROJECT_ID,
      target: { kind: "media_candidate", candidateId: "cand_legacy" },
    });

    expect(result).toMatchObject({
      status: "unverifiable",
      reasons: ["no_snapshot"],
      snapshotIntegrity: "legacy_unverifiable",
      snapshotId: null,
      comparisonFingerprint: null,
      currentComparisonFingerprint: null,
      frozen: false,
    });
    expect(result.changedMaterialIds).toEqual([]);
    expect(result.regenerationFrontier).toEqual([]);
  });

  it("reports a storyboard with no candidate at all as unverifiable", () => {
    const { db } = setup({ candidateId: null });
    const result = storyboardResult(db, "shot_ep1_02");
    expect(result).toMatchObject({
      status: "unverifiable",
      reasons: ["no_snapshot"],
      target: { kind: "storyboard", id: "shot_ep1_02" },
    });
    expect(result.status).not.toBe("fresh");
  });

  it("reports a tampered or unparseable snapshot as unverifiable, never fresh", () => {
    const { db, snapshot } = setup({ candidateId: null });
    const tampered = { ...snapshot, canonicalHash: "deadbeef" };
    storeStoryboardCandidate(db, {
      id: "cand_tampered",
      storyboardId: SHOT_ID,
      snapshot: tampered,
    });

    const tamperedResult = resolveContinuityStaleness(db, {
      projectId: PROJECT_ID,
      target: { kind: "storyboard", storyboardId: SHOT_ID },
    });
    expect(tamperedResult).toMatchObject({
      status: "unverifiable",
      reasons: ["snapshot_unverifiable"],
      snapshotIntegrity: "snapshot_unverifiable",
    });

    db.update(mediaCandidates)
      .set({ generationSnapshotRef: "{not json" })
      .where(eq(mediaCandidates.id, "cand_tampered"))
      .run();
    expect(storyboardResult(db).status).toBe("unverifiable");
    expect(storyboardResult(db).reasons).toEqual(["snapshot_unverifiable"]);
  });

  it("reports asset and image-flow candidates as unverifiable (no upstream closure)", () => {
    const { db, snapshot } = setup({ candidateId: null });
    db.insert(mediaCandidates)
      .values({
        id: "cand_asset",
        projectId: PROJECT_ID,
        targetKind: "asset",
        targetId: "char_lin",
        mediaKind: "image",
        filePath: VISUAL_CONTINUITY_FIXTURE.images.lin,
        state: "succeeded",
        selected: true,
        generationSnapshotRef: JSON.stringify(snapshot),
        createdAt: 8,
      })
      .run();

    const result = resolveContinuityStaleness(db, {
      projectId: PROJECT_ID,
      target: { kind: "media_candidate", candidateId: "cand_asset" },
    });

    expect(result).toMatchObject({
      status: "unverifiable",
      reasons: ["closure_unavailable"],
      snapshotIntegrity: "verified",
      snapshotId: `snp_${SHOT_ID}`,
      target: { kind: "asset", id: "char_lin" },
    });
  });

  it("scopes every lookup to the requested project", () => {
    const { db } = setup();
    const foreign = resolveContinuityStaleness(db, {
      projectId: "prj_other",
      target: { kind: "media_candidate", candidateId: "cand_shot_ep1_01" },
    });
    expect(foreign).toMatchObject({
      status: "unverifiable",
      reasons: ["target_not_found"],
      target: { kind: "candidate", id: "cand_shot_ep1_01" },
    });
    const missingTrack = resolveContinuityStaleness(db, {
      projectId: "prj_other",
      target: { kind: "video_track", videoTrackId: TRACK_ID },
    });
    expect(missingTrack).toMatchObject({
      status: "unverifiable",
      reasons: ["target_not_found"],
      target: { kind: "video_track", id: TRACK_ID },
    });
  });

  it("is read-only and deterministic: repeated calls match and no row changes", () => {
    const { db } = setup();
    replaceAssetImage(
      db,
      { kind: "asset", id: "char_qiao" },
      "https://assets.test/qiao-v2.png",
      "sha256-qiao-v2",
    );
    const candidatesBefore = db.select().from(mediaCandidates).all();
    const assetsBefore = db.select().from(assets).all();

    const first = storyboardResult(db);
    const second = storyboardResult(db);
    const third = resolveContinuityStaleness(db, {
      projectId: PROJECT_ID,
      target: { kind: "media_candidate", candidateId: "cand_shot_ep1_01" },
    });

    expect(first.status).toBe("stale");
    expect(second).toEqual(first);
    expect(third).toEqual(first);
    expect(Object.isFrozen(first)).toBe(true);
    expect(db.select().from(mediaCandidates).all()).toEqual(candidatesBefore);
    expect(db.select().from(assets).all()).toEqual(assetsBefore);
  });

  it("never treats a text material change as staleness", () => {
    const { db, snapshot } = setup({ candidateId: null });
    const closure = compilerClosure(db, SHOT_ID);
    const target: ContinuityStalenessNode = { kind: "storyboard", id: SHOT_ID };

    const withRewrittenProse: ContinuityCurrentMaterial[] = [
      ...closure,
      {
        materialId: "mat_text_only",
        contentHash: "sha256-rewritten-visual-spec-prose",
        modality: "text",
        semanticRole: "identity",
        order: 9,
        required: true,
        source: { kind: "asset", id: "char_lin" },
      },
    ];

    const rewritten = compareContinuitySnapshot({
      snapshot,
      currentMaterials: withRewrittenProse,
      target,
    });
    expect(rewritten.status).toBe("fresh");
    expect(rewritten.deltas).toEqual([]);

    const withChangedBody: ContinuityCurrentMaterial[] = closure.map((material) =>
      material.materialId === closure.find((item) => item.semanticRole === "identity")!.materialId
        ? { ...material, materialId: "mat_rebuilt_identity", contentHash: "sha256-new-face" }
        : material,
    );
    const swapped = compareContinuitySnapshot({
      snapshot,
      currentMaterials: withChangedBody,
      target,
    });
    expect(swapped.status).toBe("stale");
    expect(swapped.changedMaterialIds).toHaveLength(1);
    expect(swapped.deltas[0]!.semanticRole).toBe("identity");
  });

  it("derives material ids the compiler can reproduce", () => {
    const { db, snapshot } = setup({ candidateId: null });
    const closure = compilerClosure(db, SHOT_ID);
    const compiled = compileContinuityMaterials(db, {
      projectId: PROJECT_ID,
      target: { kind: "storyboard", id: SHOT_ID },
    });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    expect(closure.map((material) => material.materialId)).toEqual(
      compiled.value.manifest.materials.map((material) => material.materialId),
    );
    // 快照只冻结发出去的图参考；提及（文字素材）不进快照。
    expect(
      closure
        .filter((material) => material.modality !== "text")
        .map((material) => material.materialId),
    ).toEqual(snapshot.references.map((reference) => reference.materialId));
    // 第二个角色是必需图参考（场景在 D-313 后是文字提及），它的 id 必须能由五个字段复现。
    const qiao = compiled.value.manifest.materials.find(
      (item) => item.modality !== "text" && item.subjectIds[0] === "char_qiao",
    )!;
    expect(
      continuityMaterialId({
        sourceKind: "asset",
        sourceId: "char_qiao",
        revision: qiao.revision ?? 0,
        contentHash: qiao.contentHash ?? null,
        semanticRole: "identity",
      }),
    ).toBe(qiao.materialId);
  });

  it("reports a stored snapshot whose hash does not survive its own JSON body as unverifiable", () => {
    // 已落库行的回归钉：旧冻结写入器把缺失的可选字段写成值为 undefined 的键，
    // `canonicalSnapshotJson` 渲染成字面量 `undefined`，JSON 往返又把它丢掉，
    // 于是存下来的哈希永远对不上自己序列化后的内容。写入器现在会省略缺失的可选字段
    // （见 `dataObjects/generationStateTransitions.test.ts` 的往返用例），所以这里手工拼出
    // 旧形状：已经这样写进库的行必须继续报 unverifiable，绝不能被当成 fresh。
    const { db } = setup({ candidateId: null });
    const compiled = compileContinuityMaterials(db, {
      projectId: PROJECT_ID,
      target: { kind: "video_track", id: TRACK_ID },
    });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const legacySnapshot: GenerationSnapshot = {
      snapshotId: "snp_defective",
      mode: "reference",
      planRef: { planId: compiled.value.manifest.manifestId, revision: 0 },
      groupId: TRACK_ID,
      profileRef: { profileId: "minimax.h3:video", profileVersion: 2 },
      adapter: "vendorVideo@test",
      workflowHash: "workflow:video:v1",
      prompt: {
        stage: "creative_instruction",
        final: "林砚与乔在旧站台寻找黄铜钥匙",
        negative: undefined,
      },
      parameters: {
        targetDurationMs: 6000,
        providerDurationSec: 6,
        resolution: null,
        aspectRatio: null,
        seed: null,
        generateAudio: false,
        frameCount: null,
      },
      references: compiled.value.manifest.materials.map((material) => ({
        materialId: material.materialId,
        contentHash: material.contentHash!,
        semanticRole: material.semanticRole,
        providerRole: undefined,
        order: material.order,
      })),
      canonicalHash: "",
    };
    legacySnapshot.canonicalHash = computeSnapshotCanonicalHash(legacySnapshot);
    const defectiveSnapshot = JSON.stringify(legacySnapshot);
    storeVideoCandidate(db, { id: "vcand_defective", snapshotJson: defectiveSnapshot });

    const result = resolveContinuityStaleness(db, {
      projectId: PROJECT_ID,
      target: { kind: "video_candidate", candidateId: "vcand_defective" },
    });

    expect(result).toMatchObject({
      status: "unverifiable",
      reasons: ["snapshot_unverifiable"],
      snapshotIntegrity: "snapshot_unverifiable",
    });
    expect(result.changedMaterialIds).toEqual([]);
  });

  it("reports an unhashable current material as unavailable rather than fresh", () => {
    const { db, snapshot } = setup({ candidateId: null });
    const closure = compilerClosure(db, SHOT_ID);
    const stripped = closure.map((material) =>
      material.source?.id === "char_qiao"
        ? { ...material, contentHash: null, materialId: "mat_unhashable_scene" }
        : material,
    );

    const result = compareContinuitySnapshot({
      snapshot,
      currentMaterials: stripped,
      target: { kind: "storyboard", id: SHOT_ID },
    });

    expect(result.status).toBe("stale");
    expect(result.reasons).toContain("current_hash_unavailable");
    expect(result.unverifiableMaterialIds).toEqual(["mat_unhashable_scene"]);
    expect(result.deltas[0]).toMatchObject({
      kind: "changed",
      semanticRole: "identity",
      currentContentHash: null,
    });
  });

  describe("keyframe-discharged materials", () => {
    /**
     * 复现真实 EP2 视频轨：冻结时只发了分镜首帧，场景与角色图由关键帧承载（`dischargedByKeyframe`），
     * 而当前闭包里仍按必填列着这两张资产图。角色资产的 `updatedAt` 在生成后动过（revision 变），所以
     * 它的 material id 已经不等于当年登记的 id。
     */
    const FRAME_HASH = "frame-hash";
    const SCENE_HASH = "scene-hash";
    const CHAR_HASH = "char-hash";

    function keyframeSnapshot(): GenerationSnapshot {
      const snapshot: GenerationSnapshot = {
        snapshotId: "snp_keyframe_track",
        mode: "first",
        planRef: { planId: "plan_keyframe", revision: 0 },
        groupId: "trk_keyframe:shot:0",
        profileRef: { profileId: "video:test:i2v", profileVersion: 1 },
        adapter: "continuityStaleness.test@1",
        workflowHash: "workflow:video:v1",
        prompt: { stage: "creative_instruction", final: "旧提示词" },
        parameters: {
          targetDurationMs: 5000,
          providerDurationSec: 5,
          resolution: null,
          aspectRatio: null,
          seed: null,
          generateAudio: false,
          frameCount: null,
        },
        references: [
          {
            materialId: "mat_frame",
            contentHash: FRAME_HASH,
            semanticRole: "first_frame",
            providerRole: "first_frame",
            subjectIds: ["scene_a", "char_a"],
            order: 2,
          },
        ],
        continuity: {
          source: "carrier_plan",
          requiredSubjects: ["scene_a", "char_a"],
          coverage: [
            { subjectId: "scene_a", kind: "keyframe", keyframeId: "sb_1", materialId: "mat_frame" },
            { subjectId: "char_a", kind: "keyframe", keyframeId: "sb_1", materialId: "mat_frame" },
          ],
          dischargedByKeyframe: ["mat_scene_old", "mat_char_old"],
          keyframeCarrier: {
            storyboardId: "sb_1",
            role: "first_frame",
            contentHash: FRAME_HASH,
            subjectIds: ["scene_a", "char_a"],
            materialId: "mat_frame",
          },
          optionalReductions: [],
        },
        canonicalHash: "",
      };
      snapshot.canonicalHash = computeSnapshotCanonicalHash(snapshot);
      return snapshot;
    }

    function material(
      overrides: Partial<ContinuityCurrentMaterial> & { subjectIds?: string[] },
    ): ContinuityCurrentMaterial {
      return {
        materialId: "mat_x",
        contentHash: "hash-x",
        modality: "image",
        semanticRole: "scene",
        order: 0,
        required: true,
        source: null,
        ...overrides,
      } as ContinuityCurrentMaterial;
    }

    const closure = (frameHash = FRAME_HASH) => [
      material({
        materialId: "mat_scene_old",
        contentHash: SCENE_HASH,
        semanticRole: "scene",
        subjectIds: ["scene_a"],
        source: { kind: "asset", id: "scene_a" },
      }),
      // revision 变了：id 与冻结时登记的 `mat_char_old` 不同，正文哈希没变。
      material({
        materialId: "mat_char_new_revision",
        contentHash: CHAR_HASH,
        semanticRole: "identity",
        order: 1,
        subjectIds: ["char_a"],
        source: { kind: "asset", id: "char_a" },
      }),
      material({
        materialId: "mat_frame",
        contentHash: frameHash,
        semanticRole: "first_frame",
        order: 2,
        subjectIds: ["scene_a", "char_a"],
        source: { kind: "storyboard", id: "sb_1" },
      }),
    ];

    it("stays fresh when the closure only lists assets the keyframe already carried", () => {
      const result = compareContinuitySnapshot({
        snapshot: keyframeSnapshot(),
        currentMaterials: closure(),
        target: { kind: "video_track", id: "trk_keyframe" },
      });

      expect(result.status).toBe("fresh");
      expect(result.reasons).toEqual([]);
      expect(result.addedMaterialIds).toEqual([]);
      expect(result.deltas).toEqual([]);
    });

    it("is stale when the carrying keyframe itself changed", () => {
      const result = compareContinuitySnapshot({
        snapshot: keyframeSnapshot(),
        currentMaterials: closure("frame-hash-regenerated"),
        target: { kind: "video_track", id: "trk_keyframe" },
      });

      expect(result.status).toBe("stale");
      expect(result.reasons).toEqual(["material_changed"]);
    });

    it("is still stale when a required material for an uncarried subject appears", () => {
      const result = compareContinuitySnapshot({
        snapshot: keyframeSnapshot(),
        currentMaterials: [
          ...closure(),
          material({
            materialId: "mat_prop_new",
            contentHash: "prop-hash",
            semanticRole: "prop",
            order: 3,
            subjectIds: ["prop_a"],
            source: { kind: "asset", id: "prop_a" },
          }),
        ],
        target: { kind: "video_track", id: "trk_keyframe" },
      });

      expect(result.status).toBe("stale");
      expect(result.reasons).toEqual(["material_added"]);
    });
  });
});

describe("D-715 精修候选选用后的下游过期判定", () => {
  const INPAINT = {
    kind: "inpaint",
    prompt: "把雨衣改成红色",
    featherPx: 4,
    model: "mock::edit",
  } as const;

  function registerRefinedBytes(db: MuvkaDb, dataRef: string, sha256: string): void {
    db.insert(mediaAssetVersions)
      .values({
        id: `media-${dataRef}`,
        ownerUserId: "usr_visual",
        dataRef,
        sha256,
        byteLength: 9,
        mediaKind: "image",
        mediaType: "image/png",
        createdAt: 3,
      })
      .run();
  }

  function refineAndSelect(
    db: MuvkaDb,
    input: {
      target: { kind: "storyboard" | "derived_asset"; id: string };
      parentId: string;
      ref: string;
    },
  ): void {
    const recorded = recordDerivedMediaCandidate(db, {
      projectId: PROJECT_ID,
      targetKind: input.target.kind,
      targetId: input.target.id,
      mediaKind: "image",
      filePath: input.ref,
      derivation: { params: INPAINT, key: `refine:${input.target.id}` },
      sources: [
        {
          role: "base",
          sourceCandidateId: input.parentId,
          sourceRef: VISUAL_CONTINUITY_FIXTURE.images.shotEp1_01,
        },
        { role: "mask", sourceCandidateId: null, sourceRef: "storage/images/mask.png" },
      ],
      snapshot: "parent_snapshot",
    });
    if ("error" in recorded) throw new Error(recorded.error);
    const selected = selectMediaCandidate(db, {
      projectId: PROJECT_ID,
      candidateId: recorded.candidate.id,
      // 精修候选的视觉门证据不会是 pass，选用走人工确认覆盖（与界面「确认选用」一致）。
      confirmation: { confirmed: true, actor: "usr_visual", reason: "精修结果已目检" },
    });
    if ("error" in selected) throw new Error(`select failed: ${selected.error}`);
  }

  it("选用分镜精修候选后，引用该分镜的视频轨判 stale，变化材料为该分镜图", () => {
    const { db } = setup({ candidateId: "cand_parent" });
    const trackSnapshot = freezeTrackSnapshot(db, TRACK_ID);
    storeVideoCandidate(db, { id: "vcand_done", snapshotJson: trackSnapshot });
    db.update(videoTracks)
      .set({ selectedCandidateId: "vcand_done", generationSnapshotRef: trackSnapshot })
      .where(eq(videoTracks.id, TRACK_ID))
      .run();
    const refined = "https://assets.test/shot-ep1-01-refined.png";
    registerRefinedBytes(db, refined, "sha256-shot-ep1-01-refined");

    refineAndSelect(db, {
      target: { kind: "storyboard", id: SHOT_ID },
      parentId: "cand_parent",
      ref: refined,
    });

    const result = resolveContinuityStaleness(db, {
      projectId: PROJECT_ID,
      target: { kind: "video_track", videoTrackId: TRACK_ID },
    });
    expect(result.status).toBe("stale");
    expect(result.reasons).toContain("material_changed");
    expect(result.changedMaterialIds).toHaveLength(1);
    expect(result.deltas[0]).toMatchObject({
      kind: "changed",
      semanticRole: "first_frame",
      source: { kind: "storyboard", id: SHOT_ID },
    });
  });

  it("选用资产精修候选后，引用该资产的分镜判 stale", () => {
    const { db } = setup();
    const assetId = VISUAL_CONTINUITY_FIXTURE.derivedCostumeId;
    const refined = "https://assets.test/lin-raincoat-refined.png";
    registerRefinedBytes(db, refined, "sha256-raincoat-refined");
    const parent = db
      .insert(mediaCandidates)
      .values({
        id: "cand_asset_parent",
        projectId: PROJECT_ID,
        targetKind: "derived_asset",
        targetId: assetId,
        mediaKind: "image",
        filePath: VISUAL_CONTINUITY_FIXTURE.images.shotEp1_01,
        state: "succeeded",
        selected: true,
        createdAt: 4,
        selectedAt: 4,
      })
      .returning()
      .get();

    refineAndSelect(db, {
      target: { kind: "derived_asset", id: assetId },
      parentId: parent.id,
      ref: refined,
    });

    const result = storyboardResult(db);
    expect(result.status).toBe("stale");
    expect(result.reasons).toContain("material_changed");
    expect(result.deltas[0]).toMatchObject({
      kind: "changed",
      source: { kind: "derived_asset", id: assetId },
    });
  });
});
