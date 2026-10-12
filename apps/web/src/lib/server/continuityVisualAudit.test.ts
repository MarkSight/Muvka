import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type MarkArtLandDb,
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
} from "@markartland/db";
import {
  type ContinuityAdmissionResult,
  type ContinuityAuditItem,
  type MaterialSemanticRole,
  computeSnapshotCanonicalHash,
} from "@markartland/shared";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { admitEpisodeContinuity } from "./continuityAdmission";
import { auditEpisodeContinuity } from "./continuityAudit";
import { continuityMaterialId } from "./continuityStaleness";
import {
  CONTINUITY_SELECTION_POLICY_VERSION,
  mediaCandidateBodyHash,
  mediaCandidateEvidenceFingerprint,
  readMediaCandidateSnapshotHash,
} from "./mediaCandidates";
import {
  VISUAL_CONTINUITY_DESIGN_CODES,
  type VisualContinuityItemFacts,
  isVisualContinuityDesignCode,
  loadVisualContinuityItems,
  projectVisualContinuityItem,
} from "./visualContinuityView";

/**
 * T-E05-F05-032 —— 视觉闭环审计与准入的强制矩阵。
 *
 * 每个场景都自包含：内存库加隔离的临时 Data Root（放 fixture 字节），不发 provider 请求、
 * 不调视觉模型、不读墙上时钟。审计只读已落库的行，准入决策由审计自己的
 * `deterministic`/`unverifiable` 标记派生：
 *
 * - `off`：除「读模型不可用」外全部放行；
 * - `warn`：确定性阻断与不可判定项都要求确认；
 * - `block_deterministic`：即使已确认也拒绝带 `deterministic` 标记的 blocked 发现，
 *   不可判定的发现仍可确认通过。
 *
 * 跨层：`continuityAudit` 与 `continuityAdmission` → `mediaCandidates` 的快照哈希与证据指纹 →
 * `continuityStaleness` 的素材 id 投影 → 真实 sqlite（跑真实迁移）与临时 Data Root。
 * 替身：无 mock；「视觉判定」只用预算与证据形状表达，因为这里不调用任何外部服务。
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
const SCENE_HASH = "hash-scene-v1";
const CHARACTER_HASH = "hash-character-v1";
const PROP_HASH = "hash-prop-v1";
const fixtureDataRoot = mkdtempSync(join(tmpdir(), "continuity-audit-data-"));
const previousDataRoot = process.env.MARKARTLAND_DATA_DIR;
process.env.MARKARTLAND_DATA_DIR = fixtureDataRoot;

afterAll(() => {
  if (previousDataRoot === undefined) delete process.env.MARKARTLAND_DATA_DIR;
  else process.env.MARKARTLAND_DATA_DIR = previousDataRoot;
  rmSync(fixtureDataRoot, { recursive: true, force: true });
});

function makeDb(): MarkArtLandDb {
  const db = createDb(":memory:");
  runMigrations(db, migrationsDirectory);
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "Novel", createdAt: 1, updatedAt: 1 })
    .run();
  return db;
}

function seedEpisode(
  db: MarkArtLandDb,
  id = "ep_1",
  enforcement: "off" | "warn" | "block_deterministic" = "warn",
): void {
  db.insert(scriptEpisodes)
    .values({
      id,
      projectId: "prj_1",
      episode: 1,
      name: "Episode 1",
      continuityPolicy: "manual",
      continuityEnforcement: enforcement,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}

function seedAsset(
  db: MarkArtLandDb,
  input: { id: string; type: string; name: string; imagePath: string | null; hash?: string },
): void {
  db.insert(assets)
    .values({
      id: input.id,
      projectId: "prj_1",
      type: input.type,
      name: input.name,
      generatedImagePath: input.imagePath,
      sheetConfirmedImagePath: input.imagePath,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  if (input.imagePath && input.hash) seedMediaVersion(db, input.imagePath, input.hash);
}

function seedMediaVersion(db: MarkArtLandDb, dataRef: string, sha256: string): void {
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

/** 每个场景复用的三个视觉主体；图片是否存在由入参决定。 */
function seedSubjects(
  db: MarkArtLandDb,
  options: { propImage?: string | null; sceneImage?: string | null } = {},
): void {
  seedAsset(db, {
    id: "asset_scene",
    type: "scene",
    name: "Alley",
    imagePath: options.sceneImage === undefined ? SCENE_IMAGE : options.sceneImage,
    hash: SCENE_HASH,
  });
  seedAsset(db, {
    id: "asset_char",
    type: "character",
    name: "Lin",
    imagePath: CHARACTER_IMAGE,
    hash: CHARACTER_HASH,
  });
  seedAsset(db, {
    id: "asset_prop",
    type: "prop",
    name: "Lantern",
    imagePath: options.propImage === undefined ? PROP_IMAGE : options.propImage,
    hash: PROP_HASH,
  });
}

function seedTrack(
  db: MarkArtLandDb,
  input: { id: string; model?: string | null; refs?: Array<{ assetId: string; role?: string }> },
): void {
  db.insert(videoTracks)
    .values({
      id: input.id,
      projectId: "prj_1",
      scriptEpisodeId: "ep_1",
      order: 0,
      model: input.model ?? null,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  (input.refs ?? []).forEach((ref, order) => {
    db.insert(videoTrackReferences)
      .values({
        id: `vtr_${input.id}_${order}`,
        projectId: "prj_1",
        videoTrackId: input.id,
        sourceKind: "asset",
        sourceId: ref.assetId,
        role: ref.role ?? "reference_image",
        order,
      })
      .run();
  });
}

function seedStoryboard(
  db: MarkArtLandDb,
  input: {
    id: string;
    sceneNo?: number;
    order?: number;
    imagePath?: string | null;
    joins?: Array<{ assetId: string; assetKind?: "asset" | "derived_asset"; order?: number }>;
    legacyRelatedAssetIds?: string[];
    continuityState?: Record<string, unknown> | null;
  },
): void {
  const state =
    input.continuityState === undefined
      ? {
          version: 1,
          timeOfDay: "night",
          weather: "rain",
          characters: [],
          predecessorStoryboardId: null,
          allowedChanges: [],
        }
      : input.continuityState;
  db.insert(storyboards)
    .values({
      id: input.id,
      projectId: "prj_1",
      scriptEpisodeId: "ep_1",
      episode: 1,
      sceneNo: input.sceneNo ?? 1,
      order: input.order ?? 1,
      visualPrompt: `prompt for ${input.id}`,
      imagePath: input.imagePath === undefined ? `/media/${input.id}.png` : input.imagePath,
      videoDesc: state === null ? {} : { continuityState: state },
      relatedAssetIds: input.legacyRelatedAssetIds ?? [],
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  (input.joins ?? []).forEach((join, index) => {
    db.insert(storyboardAssets)
      .values({
        id: `sba_${input.id}_${join.assetId}_${index}`,
        projectId: "prj_1",
        storyboardId: input.id,
        assetId: join.assetId,
        assetKind: join.assetKind ?? "asset",
        order: join.order ?? index,
      })
      .run();
  });
}

type FrozenReference = {
  materialId: string;
  contentHash: string;
  semanticRole: MaterialSemanticRole;
  order: number;
};

function frozenSnapshot(input: {
  references: FrozenReference[];
  mode?: "reference" | "text";
  final?: string;
}): string {
  const base = {
    snapshotId: "snap_1",
    mode: input.mode ?? ("reference" as const),
    planRef: { planId: "plan_1", revision: 0 },
    groupId: "group_1",
    profileRef: { profileId: "video:hailuo-minimax:MiniMax-H3", profileVersion: 1 },
    adapter: "productionPromptCompiler@1.0.0",
    prompt: { stage: "creative_instruction" as const, final: input.final ?? "shot prompt" },
    parameters: {
      targetDurationMs: 3000,
      providerDurationSec: 3,
      resolution: null,
      aspectRatio: null,
      seed: null,
      generateAudio: false,
      frameCount: null,
    },
    references: input.references,
    canonicalHash: "pending",
  };
  const canonicalHash = computeSnapshotCanonicalHash(base);
  return JSON.stringify({ ...base, canonicalHash });
}

/** 某个角色资产被冻结的身份参考，写法与编译器一致。 */
function characterReference(contentHash = CHARACTER_HASH): FrozenReference {
  return {
    materialId: materialIdFor({
      sourceId: "asset_char",
      contentHash,
      semanticRole: "identity",
    }),
    contentHash,
    semanticRole: "identity",
    order: 0,
  };
}

/** 一条已解析分镜事实的素材 id（与审计同一套投影）。 */
function materialIdFor(input: {
  sourceId: string;
  contentHash: string;
  semanticRole: MaterialSemanticRole;
}): string {
  return continuityMaterialId({
    sourceKind: "asset",
    sourceId: input.sourceId,
    revision: 1,
    contentHash: input.contentHash,
    semanticRole: input.semanticRole,
  });
}

function seedSelectedStoryboardCandidate(
  db: MarkArtLandDb,
  input: {
    id: string;
    storyboardId: string;
    filePath?: string | null;
    snapshotRef?: string | null;
    inputFingerprint?: string | null;
  },
): void {
  db.insert(mediaCandidates)
    .values({
      id: input.id,
      projectId: "prj_1",
      targetKind: "storyboard",
      targetId: input.storyboardId,
      mediaKind: "image",
      filePath:
        input.filePath === undefined ? "storage/fixtures/generated-shot.png" : input.filePath,
      state: "succeeded",
      selected: true,
      generationSnapshotRef: input.snapshotRef ?? null,
      inputFingerprint: input.inputFingerprint ?? null,
      createdAt: 1,
    })
    .run();
}

function seedSelectedVideoCandidate(
  db: MarkArtLandDb,
  input: {
    id: string;
    trackId: string;
    snapshotRef?: string | null;
    inputFingerprint?: string | null;
  },
): void {
  db.insert(videoCandidates)
    .values({
      id: input.id,
      projectId: "prj_1",
      trackId: input.trackId,
      filePath: "storage/fixtures/generated-track.mp4",
      state: "succeeded",
      generationSnapshotRef: input.snapshotRef ?? null,
      inputFingerprint: input.inputFingerprint ?? null,
      durationSec: 3,
      createdAt: 1,
    })
    .run();
  db.update(videoTracks)
    .set({ selectedCandidateId: input.id })
    .where(eq(videoTracks.id, input.trackId))
    .run();
}

function gateFingerprintFor(input: {
  filePath: string | null;
  generationSnapshotRef: string | null;
  inputFingerprint: string | null;
}): string {
  if (input.filePath) {
    const fixturePath = join(fixtureDataRoot, input.filePath);
    mkdirSync(dirname(fixturePath), { recursive: true });
    writeFileSync(fixturePath, "stable gate fixture bytes");
  }
  const bodyHash = mediaCandidateBodyHash({ filePath: input.filePath });
  const { snapshotHash } = readMediaCandidateSnapshotHash({
    generationSnapshotRef: input.generationSnapshotRef,
    inputFingerprint: input.inputFingerprint,
  });
  if (!bodyHash || !snapshotHash) throw new Error("fixture candidate has no gate identity");
  return mediaCandidateEvidenceFingerprint({ bodyHash, snapshotHash });
}

function seedGateRun(
  db: MarkArtLandDb,
  input: {
    id: string;
    candidateKind: "media_candidate" | "video_candidate";
    candidateId: string;
    status: string;
    sourceFingerprint: string;
  },
): void {
  db.insert(deliveryGateRuns)
    .values({
      id: input.id,
      projectId: "prj_1",
      candidateKind: input.candidateKind,
      candidateId: input.candidateId,
      policyVersion: CONTINUITY_SELECTION_POLICY_VERSION,
      sourceFingerprint: input.sourceFingerprint,
      status: input.status,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}

function decide(
  db: MarkArtLandDb,
  episodeId: string,
  enforcement: "off" | "warn" | "block_deterministic",
  confirmed = false,
): ContinuityAdmissionResult {
  db.update(scriptEpisodes)
    .set({ continuityEnforcement: enforcement })
    .where(eq(scriptEpisodes.id, episodeId))
    .run();
  const result = admitEpisodeContinuity(db, { projectId: "prj_1", episodeId, confirmed });
  if (!result.ok) throw new Error(`admission failed with ${result.code}`);
  return result.value;
}

/** 单个剧集的完整强制矩阵：五次准入调用，各看一次决策。 */
function decisionMatrix(
  db: MarkArtLandDb,
  episodeId: string,
): Record<"off" | "warn" | "warnConfirmed" | "block" | "blockConfirmed", string> {
  return {
    off: decide(db, episodeId, "off").decision,
    warn: decide(db, episodeId, "warn").decision,
    warnConfirmed: decide(db, episodeId, "warn", true).decision,
    block: decide(db, episodeId, "block_deterministic").decision,
    blockConfirmed: decide(db, episodeId, "block_deterministic", true).decision,
  };
}

function auditFor(db: MarkArtLandDb, episodeId = "ep_1") {
  return auditEpisodeContinuity(db, { projectId: "prj_1", episodeId });
}

function itemsWithCode(items: readonly ContinuityAuditItem[], code: string): ContinuityAuditItem[] {
  return items.filter((item) => item.code === code);
}

function expectEveryItemTagged(items: readonly ContinuityAuditItem[]): void {
  expect(items.length).toBeGreaterThan(0);
  for (const item of items) {
    expect(["deterministic", "unverifiable"]).toContain(item.determinism);
    expect(item.details === undefined || typeof item.details === "object").toBe(true);
  }
}

const READY_MATRIX = {
  off: "ready",
  warn: "ready",
  warnConfirmed: "ready",
  block: "ready",
  blockConfirmed: "ready",
};

const CONFIRMABLE_BLOCK_MATRIX = {
  off: "ready",
  warn: "requires_confirmation",
  warnConfirmed: "ready",
  block: "requires_confirmation",
  blockConfirmed: "ready",
};

const HARD_BLOCK_MATRIX = {
  off: "ready",
  warn: "requires_confirmation",
  warnConfirmed: "ready",
  block: "blocked",
  blockConfirmed: "blocked",
};

describe("视觉闭包 audit / admission enforcement 矩阵", () => {
  it("完整闭包在 off/warn/block 均为 ready，且每项审计都带 determinism 标签", () => {
    const db = makeDb();
    seedEpisode(db, "ep_1", "warn");
    seedSubjects(db);
    seedTrack(db, {
      id: "track_full",
      model: "MiniMax-H3",
      refs: [{ assetId: "asset_scene" }, { assetId: "asset_char" }, { assetId: "asset_prop" }],
    });

    const audit = auditFor(db);
    expect(audit.status).toBe("pass");
    expect(audit.items).toEqual([]);
    expect(decisionMatrix(db, "ep_1")).toEqual(READY_MATRIX);
    expect(decide(db, "ep_1", "block_deterministic").errorCode).toBeNull();
  });

  it("缺 scene 媒体时为 deterministic block，且不可被 confirm 绕过", () => {
    const db = makeDb();
    seedEpisode(db, "ep_1", "warn");
    seedSubjects(db, { sceneImage: null });
    seedTrack(db, {
      id: "track_scene",
      refs: [{ assetId: "asset_scene" }, { assetId: "asset_char" }],
    });

    const audit = auditFor(db);
    expect(audit.status).toBe("blocked");
    expectEveryItemTagged(audit.items);
    expect(itemsWithCode(audit.items, "reference_unavailable")).toContainEqual(
      expect.objectContaining({
        status: "blocked",
        determinism: "deterministic",
        trackId: "track_scene",
        details: expect.objectContaining({ sourceId: "asset_scene", missing: "media" }),
      }),
    );
    expect(decisionMatrix(db, "ep_1")).toEqual(HARD_BLOCK_MATRIX);
    expect(decide(db, "ep_1", "block_deterministic").errorCode).toBe("continuity_blocked");
    expect(decide(db, "ep_1", "block_deterministic", true).errorCode).toBe("continuity_blocked");
  });

  it("缺 prop hash 时为 deterministic block（不可读 hash 不等于通过）", () => {
    const db = makeDb();
    seedEpisode(db, "ep_1", "warn");
    seedSubjects(db, { propImage: PROP_IMAGE });
    db.delete(mediaAssetVersions).run();
    seedMediaVersion(db, CHARACTER_IMAGE, CHARACTER_HASH);
    seedTrack(db, {
      id: "track_prop",
      refs: [{ assetId: "asset_prop" }, { assetId: "asset_char" }],
    });

    const audit = auditFor(db);
    expect(itemsWithCode(audit.items, "reference_unavailable")).toContainEqual(
      expect.objectContaining({
        status: "blocked",
        determinism: "deterministic",
        details: expect.objectContaining({ sourceId: "asset_prop", missing: "content_hash" }),
      }),
    );
    expect(decisionMatrix(db, "ep_1")).toEqual(HARD_BLOCK_MATRIX);
  });

  it("ambiguous identity（同一角色多个派生 override）为 deterministic block", () => {
    const db = makeDb();
    seedEpisode(db, "ep_1", "warn");
    seedSubjects(db);
    db.insert(derivedAssets)
      .values([
        {
          id: "drv_a",
          projectId: "prj_1",
          baseAssetId: "asset_char",
          kind: "costume",
          name: "Raincoat",
          generatedImagePath: "/media/drv-a.png",
          generationState: "succeeded",
          createdAt: 1,
        },
        {
          id: "drv_b",
          projectId: "prj_1",
          baseAssetId: "asset_char",
          kind: "costume",
          name: "Winter coat",
          generatedImagePath: "/media/drv-b.png",
          generationState: "succeeded",
          createdAt: 1,
        },
      ])
      .run();
    seedStoryboard(db, {
      id: "shot_ambiguous",
      joins: [
        { assetId: "drv_a", assetKind: "derived_asset", order: 0 },
        { assetId: "drv_b", assetKind: "derived_asset", order: 1 },
      ],
    });

    const audit = auditFor(db);
    expect(itemsWithCode(audit.items, "ambiguous_identity")).toContainEqual(
      expect.objectContaining({
        status: "blocked",
        determinism: "deterministic",
        shotId: "shot_ambiguous",
      }),
    );
    expect(decisionMatrix(db, "ep_1")).toEqual(HARD_BLOCK_MATRIX);
  });

  it("未声明天气跳变产生 continuity_state_conflict，block 下不可绕过", () => {
    const db = makeDb();
    seedEpisode(db, "ep_1", "warn");
    seedSubjects(db);
    const state = (weather: string) => ({
      version: 1,
      timeOfDay: "night",
      weather,
      characters: [],
      predecessorStoryboardId: null,
      allowedChanges: [],
    });
    seedStoryboard(db, { id: "shot_a", sceneNo: 3, order: 1, continuityState: state("rain") });
    seedStoryboard(db, { id: "shot_b", sceneNo: 3, order: 2, continuityState: state("clear") });

    const audit = auditFor(db);
    expect(audit.status).toBe("blocked");
    expect(itemsWithCode(audit.items, "continuity_state_conflict")).toContainEqual(
      expect.objectContaining({
        status: "blocked",
        determinism: "deterministic",
        shotId: "shot_b",
        details: expect.objectContaining({ shotIssueCode: "weather_jump" }),
      }),
    );
    expect(decisionMatrix(db, "ep_1")).toEqual(HARD_BLOCK_MATRIX);
  });

  it("carrier 证据显示必需主体被 text 载体发送时为 reference_capacity_insufficient，block 下拒绝", () => {
    const db = makeDb();
    seedEpisode(db, "ep_1", "warn");
    seedSubjects(db);
    seedTrack(db, {
      id: "track_capacity",
      refs: [{ assetId: "asset_scene" }, { assetId: "asset_char" }],
    });
    // 产出该选中输出的冻结请求走的是 `text` 模式，必需的场景/角色闭包从未到达模型。
    seedSelectedVideoCandidate(db, {
      id: "vc_text",
      trackId: "track_capacity",
      snapshotRef: frozenSnapshot({ references: [], mode: "text" }),
    });

    const audit = auditFor(db);
    expect(itemsWithCode(audit.items, "reference_capacity_insufficient")).toContainEqual(
      expect.objectContaining({
        status: "blocked",
        determinism: "deterministic",
        trackId: "track_capacity",
        details: expect.objectContaining({
          carrierMode: "text",
          carrierReferenceCount: 0,
          requiredSubjects: ["asset_char", "asset_scene"],
        }),
      }),
    );
    expect(decisionMatrix(db, "ep_1")).toEqual(HARD_BLOCK_MATRIX);
  });

  it("matching gate fail 产生 candidate_visual_mismatch，block 下不可绕过", () => {
    const db = makeDb();
    seedEpisode(db, "ep_1", "warn");
    seedSubjects(db);
    seedStoryboard(db, { id: "shot_fail", joins: [{ assetId: "asset_char" }] });
    const snapshotRef = frozenSnapshot({ references: [characterReference()] });
    seedSelectedStoryboardCandidate(db, {
      id: "mc_fail",
      storyboardId: "shot_fail",
      snapshotRef,
      inputFingerprint: "fp-fail",
    });
    seedGateRun(db, {
      id: "run_fail",
      candidateKind: "media_candidate",
      candidateId: "mc_fail",
      status: "fail",
      sourceFingerprint: gateFingerprintFor({
        filePath: "storage/fixtures/generated-shot.png",
        generationSnapshotRef: snapshotRef,
        inputFingerprint: "fp-fail",
      }),
    });

    const audit = auditFor(db);
    expect(itemsWithCode(audit.items, "candidate_visual_mismatch")).toContainEqual(
      expect.objectContaining({
        status: "blocked",
        determinism: "deterministic",
        shotId: "shot_fail",
        details: expect.objectContaining({ gateStatus: "fail", candidateId: "mc_fail" }),
      }),
    );
    expect(decisionMatrix(db, "ep_1")).toEqual(HARD_BLOCK_MATRIX);
  });

  it("无 matching gate run 时 gate unavailable 需确认，绝不当作 pass", () => {
    const db = makeDb();
    seedEpisode(db, "ep_1", "warn");
    seedSubjects(db);
    seedStoryboard(db, { id: "shot_gate", joins: [{ assetId: "asset_char" }] });
    const snapshotRef = frozenSnapshot({ references: [characterReference()] });
    seedSelectedStoryboardCandidate(db, {
      id: "mc_gate",
      storyboardId: "shot_gate",
      snapshotRef,
      inputFingerprint: "fp-gate",
    });

    const audit = auditFor(db);
    expect(itemsWithCode(audit.items, "visual_gate_confirmation_required")).toContainEqual(
      expect.objectContaining({
        status: "unverifiable",
        determinism: "unverifiable",
        shotId: "shot_gate",
        details: expect.objectContaining({ gateStatus: "unavailable" }),
      }),
    );
    expect(decisionMatrix(db, "ep_1")).toEqual(CONFIRMABLE_BLOCK_MATRIX);
  });

  it("gate warn 保持 warning 语义：可确认，但不静默视为通过", () => {
    const db = makeDb();
    seedEpisode(db, "ep_1", "warn");
    seedSubjects(db);
    seedTrack(db, {
      id: "track_gate",
      model: "MiniMax-H3",
      refs: [{ assetId: "asset_char" }],
    });
    const snapshotRef = frozenSnapshot({ references: [characterReference()] });
    seedSelectedVideoCandidate(db, { id: "vc_warn", trackId: "track_gate", snapshotRef });
    seedGateRun(db, {
      id: "run_unchecked",
      candidateKind: "video_candidate",
      candidateId: "vc_warn",
      status: "unchecked",
      sourceFingerprint: gateFingerprintFor({
        filePath: "storage/fixtures/generated-track.mp4",
        generationSnapshotRef: snapshotRef,
        inputFingerprint: null,
      }),
    });

    const audit = auditFor(db);
    expect(audit.status).toBe("warning");
    expect(itemsWithCode(audit.items, "visual_gate_confirmation_required")).toContainEqual(
      expect.objectContaining({
        status: "warning",
        determinism: "unverifiable",
        trackId: "track_gate",
        details: expect.objectContaining({ gateStatus: "warn" }),
      }),
    );
    expect(decisionMatrix(db, "ep_1")).toEqual(CONFIRMABLE_BLOCK_MATRIX);
  });

  it("hash 变化后的 frozen snapshot 产生 continuity_stale，并给出最小重生 frontier", () => {
    const db = makeDb();
    seedEpisode(db, "ep_1", "warn");
    seedSubjects(db);
    seedStoryboard(db, { id: "shot_stale", joins: [{ assetId: "asset_char" }] });
    const staleMaterialId = materialIdFor({
      sourceId: "asset_char",
      contentHash: "hash-character-previous",
      semanticRole: "identity",
    });
    expect(staleMaterialId).toContain("mat_");
    const snapshotRef = frozenSnapshot({
      references: [characterReference("hash-character-previous")],
    });
    seedSelectedStoryboardCandidate(db, {
      id: "mc_stale",
      storyboardId: "shot_stale",
      snapshotRef,
      inputFingerprint: "fp-stale",
    });
    db.update(assets)
      .set({ generatedImagePath: CHARACTER_IMAGE, updatedAt: 1 })
      .where(eq(assets.id, "asset_char"))
      .run();

    const audit = auditFor(db);
    expect(itemsWithCode(audit.items, "continuity_stale")).toContainEqual(
      expect.objectContaining({
        status: "warning",
        determinism: "deterministic",
        shotId: "shot_stale",
        details: expect.objectContaining({
          stalenessReasons: ["material_changed"],
          changedMaterialIds: [staleMaterialId],
        }),
      }),
    );
    const stale = itemsWithCode(audit.items, "continuity_stale")[0];
    expect(stale?.details?.regenerationFrontier).toEqual([{ kind: "asset", id: "asset_char" }]);
    // 过期是确定性告警：要求确认但不会变成硬阻断，因为重新生成才是正解。
    expect(decisionMatrix(db, "ep_1")).toEqual(CONFIRMABLE_BLOCK_MATRIX);
  });

  it("legacy 行（无 joins / 无 shot state / 无 snapshot）报告 unverifiable_legacy", () => {
    const db = makeDb();
    seedEpisode(db, "ep_1", "warn");
    seedSubjects(db);
    seedStoryboard(db, {
      id: "shot_legacy",
      legacyRelatedAssetIds: ["asset_char"],
      continuityState: null,
    });
    seedSelectedStoryboardCandidate(db, { id: "mc_legacy", storyboardId: "shot_legacy" });

    const audit = auditFor(db);
    expect(audit.status).toBe("unverifiable");
    expect(itemsWithCode(audit.items, "unverifiable_legacy")).toContainEqual(
      expect.objectContaining({
        status: "unverifiable",
        determinism: "unverifiable",
        shotId: "shot_legacy",
        details: expect.objectContaining({ diagnosticCode: "legacy_storyboard_assets" }),
      }),
    );
    expect(itemsWithCode(audit.items, "unverifiable_legacy")).toContainEqual(
      expect.objectContaining({
        status: "unverifiable",
        determinism: "unverifiable",
        details: expect.objectContaining({ gateStatus: "legacy_unverifiable" }),
      }),
    );
    expectEveryItemTagged(audit.items);
    // `off` 依然是「关闭强制」；其它级别一律要求显式确认，不能把 legacy 数据当成已验证。
    expect(decisionMatrix(db, "ep_1")).toEqual(CONFIRMABLE_BLOCK_MATRIX);
  });

  it("审计 read model 不可用时（缺 episode / 缺 project）任何 enforcement 与 confirm 都不能变为 ready", () => {
    const db = makeDb();
    seedEpisode(db, "ep_1", "warn");

    for (const enforcement of ["off", "warn", "block_deterministic"] as const) {
      db.update(scriptEpisodes)
        .set({ continuityEnforcement: enforcement })
        .where(eq(scriptEpisodes.id, "ep_1"))
        .run();
      for (const confirmed of [false, true]) {
        const missingEpisode = admitEpisodeContinuity(db, {
          projectId: "prj_1",
          episodeId: "ep_missing",
          confirmed,
        });
        expect(missingEpisode.ok && missingEpisode.value).toMatchObject({
          decision: "unavailable",
          requiresConfirmation: false,
          errorCode: "continuity_unavailable",
          audit: {
            status: "unavailable",
            items: [
              expect.objectContaining({
                code: "continuity_audit_unavailable",
                status: "unavailable",
                determinism: "unverifiable",
              }),
            ],
          },
        });

        const foreignProject = admitEpisodeContinuity(db, {
          projectId: "prj_other",
          episodeId: "ep_1",
          confirmed,
        });
        expect(foreignProject.ok && foreignProject.value).toMatchObject({
          decision: "unavailable",
          errorCode: "continuity_unavailable",
        });
      }
    }
  });
});

// ── T-E05-F03-029：读模型里「待验证」与 legacy 的区分、最新结果为准 ──

function seedViewCharacter(
  db: MarkArtLandDb,
  id: string,
  structured: Record<string, unknown>,
): void {
  db.insert(assets)
    .values({
      id,
      projectId: "prj_1",
      type: "character",
      name: `Name ${id}`,
      structured,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}

const viewCurrentVisualSpec = {
  version: 1,
  kind: "character",
  canonicalName: "Lin",
  aliases: [],
  sourceRefs: [],
  lockedFields: [],
  negativeTraits: [],
  immutableTraits: ["scar over the left brow"],
  defaultCostume: ["grey travel coat"],
  signatureMarks: ["silver earring"],
};

function seedViewTask(
  db: MarkArtLandDb,
  input: {
    id: string;
    state: "failed" | "succeeded";
    createdAt: number;
    assetId: string;
    failureReason?: string;
  },
): void {
  db.insert(tasks)
    .values({
      id: input.id,
      projectId: "prj_1",
      type: "asset_image_generation",
      relatedObject: { kind: "asset", id: input.assetId },
      state: input.state,
      failureReason: input.failureReason ?? null,
      createdAt: input.createdAt,
    })
    .run();
}

function loadViewItem(db: MarkArtLandDb, assetId: string) {
  const items = loadVisualContinuityItems(db, {
    projectId: "prj_1",
    targets: [{ kind: "asset", id: assetId }],
  });
  const item = items[0];
  if (!item) throw new Error("expected one item");
  return item;
}

describe("新对象待验证与旧数据 legacy（D-042 / D-056）", () => {
  it("新提取资产（当前版本 visualSpec、还没有候选）是待验证而不是 legacy", () => {
    const db = makeDb();
    seedViewCharacter(db, "asset_new", { visualSpec: viewCurrentVisualSpec });

    const item = loadViewItem(db, "asset_new");

    expect(item.pendingEvidence).toBe(true);
    expect(item.legacy).toBe(false);
    expect(item.repair).toEqual({ available: false, kind: null });
    expect(item.codes).toContain("pending_evidence");
    expect(item.codes).not.toContain("unverifiable_legacy");
    expect(item.codes).not.toContain("repair_available");
  });

  it("旧版本 / 缺失的 visualSpec 仍是 legacy，并保留修复入口", () => {
    const db = makeDb();
    seedViewCharacter(db, "asset_v2", { visualSpec: { ...viewCurrentVisualSpec, version: 2 } });
    seedViewCharacter(db, "asset_missing", {});

    for (const id of ["asset_v2", "asset_missing"]) {
      const item = loadViewItem(db, id);
      expect(item.legacy).toBe(true);
      expect(item.pendingEvidence).toBe(false);
      expect(item.repair).toEqual({ available: true, kind: "legacy_backfill" });
      expect(item.codes).toContain("unverifiable_legacy");
      expect(item.codes).not.toContain("pending_evidence");
    }
  });

  it("纯投影：闭包可用且没有候选为待验证；闭包因别的原因不可用既不是待验证也不是 legacy", () => {
    const base: Omit<VisualContinuityItemFacts, "closure"> = {
      targetKind: "storyboard",
      targetId: "sb_1",
      label: "1-1",
      candidates: [],
      blocked: null,
    };
    const pending = projectVisualContinuityItem({
      ...base,
      closure: { status: "available", materials: [] },
    });
    expect(pending.pendingEvidence).toBe(true);
    expect(pending.legacy).toBe(false);

    const unrelated = projectVisualContinuityItem({
      ...base,
      closure: { status: "unavailable", code: "reference_unavailable", message: "no image" },
    });
    expect(unrelated.pendingEvidence).toBe(false);
    expect(unrelated.legacy).toBe(false);
    expect(unrelated.codes).toContain("closure_unavailable");
    expect(unrelated.codes).toContain("reference_unavailable");

    const legacy = projectVisualContinuityItem({
      ...base,
      closure: { status: "unavailable", code: "visual_spec_unavailable", message: "old" },
    });
    expect(legacy.legacy).toBe(true);
    expect(legacy.repair.available).toBe(true);
  });

  it("pending_evidence 登记在设计码词表里", () => {
    expect(VISUAL_CONTINUITY_DESIGN_CODES).toContain("pending_evidence");
    expect(isVisualContinuityDesignCode("pending_evidence")).toBe(true);
  });
});

describe("最新一次结果为准，旧失败折叠为历史（D-062）", () => {
  it("失败之后又成功：不再显示阻断，旧失败进入 blockedHistory", () => {
    const db = makeDb();
    seedViewCharacter(db, "asset_a", { visualSpec: viewCurrentVisualSpec });
    seedViewTask(db, {
      id: "tsk_old_fail",
      state: "failed",
      createdAt: 10,
      assetId: "asset_a",
      failureReason: "prompt_invalid_asset_aspect: stale aspect words",
    });
    seedViewTask(db, { id: "tsk_new_ok", state: "succeeded", createdAt: 20, assetId: "asset_a" });

    const item = loadViewItem(db, "asset_a");

    expect(item.blocked).toBeNull();
    expect(item.blockedHistory).toEqual({
      code: "prompt_invalid_asset_aspect",
      detail: "prompt_invalid_asset_aspect: stale aspect words",
    });
    expect(item.codes).not.toContain("prompt_invalid_asset_aspect");
  });

  it("成功之后又失败：最新失败仍是当前阻断，没有历史", () => {
    const db = makeDb();
    seedViewCharacter(db, "asset_b", { visualSpec: viewCurrentVisualSpec });
    seedViewTask(db, { id: "tsk_ok", state: "succeeded", createdAt: 10, assetId: "asset_b" });
    seedViewTask(db, {
      id: "tsk_fail",
      state: "failed",
      createdAt: 20,
      assetId: "asset_b",
      failureReason: "reference_unavailable: missing scene image",
    });

    const item = loadViewItem(db, "asset_b");

    expect(item.blocked).toEqual({
      code: "reference_unavailable",
      detail: "reference_unavailable: missing scene image",
    });
    expect(item.blockedHistory).toBeNull();
  });
});
