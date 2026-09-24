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

/**
 * T-E05-F05-032 — visual-closure audit/admission enforcement matrix.
 *
 * Every scenario is deterministic and self-contained: an in-memory database,
 * an isolated temporary Data Root containing fixture bytes, no provider
 * request, no vision call, and no wall clock. The audit reads only persisted
 * rows, and the admission decision is derived from the audit's own
 * `deterministic`/`unverifiable` tags:
 *
 * - `off` admits everything except an `unavailable` read model;
 * - `warn` requires confirmation for deterministic blocks and unverifiable items;
 * - `block_deterministic` refuses a `blocked` finding tagged `deterministic`
 *   even when confirmed, while unverifiable findings stay confirmable.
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

/** The three visual subjects every scenario reuses; image presence is optional. */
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

/** The frozen identity reference of one character asset, as the compiler writes it. */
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

/** Material id of one resolved storyboard fact (same projection as the audit). */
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

/** The full enforcement matrix of one episode: five calls, one audit each. */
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
    // The frozen request that produced the selected output was carried by
    // `text`, so the required scene/character closure never reached the model.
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
    // Stale is a deterministic warning: it requires confirmation but never
    // becomes a hard block, because regeneration is the intended remedy.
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
    // `off` still means "enforcement off"; every other level requires an
    // explicit confirmation instead of showing legacy data as verified.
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
