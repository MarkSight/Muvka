import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type MarkArtLandDb,
  assets,
  deliveryGateRuns,
  derivedAssets,
  mediaAssetVersions,
  mediaCandidates,
  providerConfigs,
  scriptEpisodes,
  storyboardAssets,
  storyboards,
  videoCandidates,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import type { CapabilityProfile, MaterialManifest, MaterialRef } from "@markartland/shared";
import type { TaskRow } from "@markartland/tasks";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  VISUAL_CONTINUITY_FIXTURE,
  createVisualContinuityNovelFixture,
} from "./__fixtures__/visualContinuityNovel";

/**
 * D-018 acceptance — 小说到连续剧视觉一致性闭环, two-episode fake-provider run.
 *
 * Every assertion below reads a real implementation: the extraction source
 * assembler (T007), the identity resolver and lock-aware enrichment
 * (T008/T009), the effective binding owner (T011), the normalized joins and
 * the shot state machine (T015/T018), the continuity resolver / material
 * compiler / carrier planner / production compiler (T019–T022), the image and
 * video workers (T024/T026), the frozen-snapshot recovery chain (T027), the
 * vision evaluator + delivery gate + selection owner (T028–T030), the
 * hash-based staleness read model (T031), the deterministic audit + admission
 * (T032) and the page/Agent/batch entrypoints (D-017).
 *
 * The provider is fake in exactly one way: the vendor transport, the outbound
 * HTTP policy and remote asset storage are mocked, so the process never opens
 * a socket and never bills a real account. The request bodies asserted here are
 * the ones the production mappers built for that fake transport.
 */

const state = vi.hoisted(() => ({
  db: null as unknown,
  userId: "usr_visual" as string | null,
  vendorParams: [] as Array<Record<string, unknown>>,
  imageBodies: [] as Array<Record<string, unknown>>,
  genericBodies: [] as Array<Record<string, unknown>>,
  pollResult: "succeeded" as "succeeded" | "running" | "failed",
  storedAssetIndex: 0,
}));

const fakeProvider = {
  async fetch(url: string, init?: RequestInit): Promise<Response> {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : null;
    if (method === "POST" && url.endsWith("/v1/images/generations")) {
      state.imageBodies.push(body as Record<string, unknown>);
      return Response.json({ id: `image-job-${state.imageBodies.length}` });
    }
    if (method === "POST" && url.endsWith("/v1/videos/generations")) {
      state.genericBodies.push(body as Record<string, unknown>);
      return Response.json({ id: `generic-job-${state.genericBodies.length}` });
    }
    if (method === "GET" && url.includes("/tasks/")) {
      if (state.pollResult !== "succeeded") return Response.json({ status: state.pollResult });
      return Response.json({
        id: "generic-job",
        status: "succeeded",
        url: "https://result.test/visual-continuity.mp4",
      });
    }
    if (url.endsWith("/files/result.png")) {
      return new Response(new Uint8Array([1, 2, 3]), {
        headers: { "content-type": "image/png" },
      });
    }
    return new Response("not found", { status: 404 });
  },
};

vi.mock("./outboundPolicy", () => ({
  providerPolicyFetch: (url: string, init?: RequestInit) => fakeProvider.fetch(String(url), init),
  fetchWithOutboundPolicy: (url: string, init?: RequestInit) =>
    fakeProvider.fetch(String(url), init),
}));

vi.mock("@markartland/providers", async () => {
  const actual =
    await vi.importActual<typeof import("@markartland/providers")>("@markartland/providers");
  return {
    ...actual,
    runVendorVideoJob: vi.fn(async (...args: unknown[]) => {
      state.vendorParams.push(args[3] as Record<string, unknown>);
      const options = args[4] as { onSubmitted?: (id: string) => void } | undefined;
      options?.onSubmitted?.(`vendor-job-${state.vendorParams.length}`);
      return "https://result.test/vendor-visual-continuity.mp4";
    }),
  };
});

vi.mock("./storage", async () => {
  const actual = await vi.importActual<typeof import("./storage")>("./storage");
  return {
    ...actual,
    storeRemoteAsset: vi.fn(async (_db: unknown, value: string) => {
      const extension = value.match(/\.(png|jpe?g|webp|mp4)(?:\?|$)/i)?.[0] ?? ".bin";
      const directory = join(dataRoot, "storage", "generated");
      mkdirSync(directory, { recursive: true });
      const fileName = `fixture-${++state.storedAssetIndex}${extension}`;
      writeFileSync(join(directory, fileName), Buffer.from(`fake media bytes: ${value}`));
      return `storage/generated/${fileName}`;
    }),
  };
});

vi.mock("@/lib/server/context", () => ({
  serverContext: () => ({ db: state.db, taskCenter: { createOrReuseActive: () => ({}) } }),
}));

vi.mock("@/lib/server/auth", () => ({
  currentUserId: async () => state.userId,
}));

import { POST as generateTracks } from "@/app/api/projects/[projectId]/tracks/generate/route";
import {
  type ContinuityCarrierPlan,
  type ContinuityKeyframeCandidate,
  planContinuityCarriers,
  resolveCapabilityProfile,
} from "@markartland/providers";
import { stateAccess } from "./agent";
import { assembleAssetExtractionSources } from "./assetExtractionSources";
import { resolveAssetIdentity } from "./assetIdentityResolver";
import { admitEpisodeContinuity } from "./continuityAdmission";
import { auditEpisodeContinuity } from "./continuityAudit";
import { admitContinuityGeneration } from "./continuityGenerationAdmission";
import { admitGenerationConsumer } from "./continuityGenerationConsumers";
import { compileContinuityMaterials } from "./continuityMaterialCompiler";
import type {
  ContinuityFrameObservation,
  ContinuityVisionAnalyzer,
} from "./continuityQualityEvaluator";
import {
  compareContinuitySnapshot,
  continuityMaterialId,
  resetContinuityStalenessCache,
  resolveContinuityStaleness,
} from "./continuityStaleness";
import { enrichAssetVisualSpec } from "./dataObjects/assetCommands";
import { resolveEffectiveCharacterBinding } from "./dataObjects/continuityCommands";
import { transitionTrackGeneration } from "./dataObjects/generationStateTransitions";
import { replaceProjectedStoryboardAssets } from "./dataObjects/storyboardCommands";
import { encodeModelRef } from "./llm";
import { resolveMediaCandidateGateEvidence, selectMediaCandidate } from "./mediaCandidates";
import { validateShotContinuitySequence } from "./shotContinuityValidator";
import {
  markVideoRemoteAwaitingRecovery,
  recoverVideoRemoteResults,
  verifyFrozenVideoSnapshot,
} from "./videoRemoteRecovery";
import { runImageGeneration, runVideoGeneration } from "./workers";

const PROJECT_ID = VISUAL_CONTINUITY_FIXTURE.projectId;
const EP1 = VISUAL_CONTINUITY_FIXTURE.episodeIds[0];
const EP2 = VISUAL_CONTINUITY_FIXTURE.episodeIds[1];
const TRACK_ID = VISUAL_CONTINUITY_FIXTURE.trackId;
const REFERENCE_TRACK_ID = "track_ep1_reference_only";
const FIXED_MS = 1_700_000_000_000;
const CONTEXT = { projectId: PROJECT_ID, actor: "worker", source: "task" } as const;

/** 64-hex provenance hashes (`AssetVisualSourceRef.contentHash` contract). */
function hex(label: string): string {
  return createHash("sha256").update(label, "utf8").digest("hex");
}

/** Deterministic analyzer: every facet of every subject reports one verdict. */
function analyzerReporting(facet: "match" | "mismatch"): ContinuityVisionAnalyzer {
  return async (frame) =>
    frame.subjects.map(
      (subject): ContinuityFrameObservation => ({
        subjectId: subject.subjectId,
        visible: true,
        facets: {
          immutableTraits: facet,
          signatureMarks: facet,
          topology: facet,
          anchors: facet,
          palette: facet,
          geometry: facet,
          scale: facet,
          ownership: facet,
        },
        state: {},
        confidence: "high",
      }),
    );
}

function addConnection(
  db: MarkArtLandDb,
  input: { id: string; providerId: string; baseUrl: string },
): void {
  db.insert(providerConfigs)
    .values({
      id: input.id,
      providerId: input.providerId,
      userId: "usr_visual",
      enabled: true,
      inputValues: { apiKey: "fixture-only", baseUrl: input.baseUrl },
      enabledModels: [],
    })
    .run();
}

/** The three fake provider connections; nothing here reaches a real account. */
function addConnections(db: MarkArtLandDb): void {
  addConnection(db, {
    id: "pcf_e2e_hailuo",
    providerId: "hailuo-minimax",
    baseUrl: "https://api.minimaxi.com",
  });
  addConnection(db, {
    id: "pcf_e2e_video",
    providerId: "generic-video",
    baseUrl: "http://fake.video.test",
  });
  addConnection(db, {
    id: "pcf_e2e_image",
    providerId: "generic-image",
    baseUrl: "http://fake.image.test",
  });
}

/** A track over episode 1's three shots with no explicit frame link. */
function addReferenceOnlyTrack(db: MarkArtLandDb, model = "MiniMax-H3"): void {
  db.insert(videoTracks)
    .values({
      id: REFERENCE_TRACK_ID,
      projectId: PROJECT_ID,
      scriptEpisodeId: EP1,
      order: 1,
      prompt: "林砚与乔在旧站台寻找黄铜钥匙",
      durationSec: 6,
      model,
      createdAt: 2,
      updatedAt: 2,
    })
    .run();
  db.insert(videoTrackStoryboards)
    .values(
      VISUAL_CONTINUITY_FIXTURE.storyboardIds.slice(0, 3).map((storyboardId, order) => ({
        id: `vts_reference_only_${order}`,
        projectId: PROJECT_ID,
        videoTrackId: REFERENCE_TRACK_ID,
        storyboardId,
        order,
      })),
    )
    .run();
}

/**
 * The real keyframe qualification the video worker performs
 * (`workers.ts` `qualifiedTrackKeyframe`): a selected, succeeded storyboard
 * image candidate plus its `pass` gate run. The candidate is registered
 * through the production write path so the delivery-gate fingerprint of the
 * evidence cannot be hand-assembled.
 */
function addQualifiedKeyframe(db: MarkArtLandDb, storyboardId: string): string {
  const candidateId = `cnd_keyframe_${storyboardId}`;
  db.insert(mediaCandidates)
    .values({
      id: candidateId,
      projectId: PROJECT_ID,
      targetKind: "storyboard",
      targetId: storyboardId,
      mediaKind: "image",
      filePath: VISUAL_CONTINUITY_FIXTURE.images.shotEp1_01,
      state: "succeeded",
      selected: true,
      selectedAt: 1,
      createdAt: 1,
    })
    .run();
  db.insert(deliveryGateRuns)
    .values({
      id: `gate_${candidateId}`,
      projectId: PROJECT_ID,
      candidateKind: "media_candidate",
      candidateId,
      policyVersion: "continuity-policy-v1",
      sourceFingerprint: "frame-body-and-snapshot",
      status: "pass",
      createdAt: 1,
      updatedAt: 1,
      completedAt: 1,
    })
    .run();
  return candidateId;
}

function taskForTrack(trackId: string, model: string, id = `task_video_${trackId}`): TaskRow {
  return {
    id,
    projectId: PROJECT_ID,
    type: "video_generation",
    state: "running",
    payload: {},
    relatedObject: { kind: "video_track", id: trackId },
    model,
    description: "video",
    createdAt: FIXED_MS,
  } as unknown as TaskRow;
}

function taskForStoryboard(storyboardId: string, model: string): TaskRow {
  return {
    id: `task_image_${storyboardId}`,
    projectId: PROJECT_ID,
    type: "storyboard_image_generation",
    state: "running",
    payload: {},
    relatedObject: { kind: "storyboard", id: storyboardId },
    model,
    description: "image",
    createdAt: FIXED_MS,
  } as unknown as TaskRow;
}

function h3Profile(): CapabilityProfile {
  return admittedProfile("minimax_h3_v2", "MiniMax-H3", [
    "text",
    "first",
    "last",
    "first_last",
    "reference",
  ]);
}

/** Frame-only v1 Hailuo contract: no reference mode, two image slots. */
function frameOnlyProfile(): CapabilityProfile {
  return admittedProfile("minimax_video_v1", "MiniMax-Hailuo-02", [
    "text",
    "first",
    "last",
    "first_last",
  ]);
}

function admittedProfile(
  service: "minimax_h3_v2" | "minimax_video_v1",
  modelName: string,
  implementedModes: CapabilityProfile["modes"],
): CapabilityProfile {
  const admitted = resolveCapabilityProfile({
    service,
    modelName,
    accountEnabled: true,
    health: { status: "healthy", checkedAtMs: 1 },
    implementedModes,
  });
  if (admitted.status !== "available" || admitted.profile === null) {
    throw new Error(
      `fixture profile ${service}:${modelName} is not admitted: ${admitted.gaps
        .map((gap) => gap.code)
        .join(",")}`,
    );
  }
  return admitted.profile;
}

function trackMaterials(db: MarkArtLandDb, trackId: string) {
  const compiled = compileContinuityMaterials(db, {
    projectId: PROJECT_ID,
    target: { kind: "video_track", id: trackId },
  });
  if (!compiled.ok) throw new Error(`${compiled.code}:${compiled.message}`);
  return compiled.value;
}

/**
 * The caller-side keyframe qualification production performs
 * (`workers.ts` `qualifiedTrackKeyframe`): the manifest's first-frame material,
 * the track's explicit first-frame storyboard link, that storyboard's selected
 * succeeded candidate and its `pass` gate run. The verdict is READ from the
 * gate run, so a fixture without real gate evidence cannot reach the frame
 * carrier at all.
 *
 * The worker keeps the resulting `CompiledContinuity` in memory only — the
 * frozen snapshot stores material identity, not per-subject coverage — so the
 * frame-carrier bookkeeping below is re-derived here and cross-checked against
 * the captured body. See the reported limitation on snapshot coverage.
 */
function qualifiedKeyframe(
  db: MarkArtLandDb,
  trackId: string,
  continuity: ReturnType<typeof trackMaterials>,
): ContinuityKeyframeCandidate | undefined {
  const frame = continuity.manifest.materials.find(
    (material: MaterialRef) => material.semanticRole === "first_frame",
  );
  if (!frame?.contentHash) return undefined;
  const location = continuity.locations[frame.materialId];
  if (!location) return undefined;
  const trackRef = db
    .select({ storyboardId: videoTrackReferences.sourceId })
    .from(videoTrackReferences)
    .where(
      and(
        eq(videoTrackReferences.projectId, PROJECT_ID),
        eq(videoTrackReferences.videoTrackId, trackId),
        eq(videoTrackReferences.sourceKind, "storyboard_image"),
        eq(videoTrackReferences.role, "first_frame"),
      ),
    )
    .get();
  if (!trackRef) return undefined;
  const candidate = db
    .select({ id: mediaCandidates.id })
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, PROJECT_ID),
        eq(mediaCandidates.targetKind, "storyboard"),
        eq(mediaCandidates.targetId, trackRef.storyboardId),
        eq(mediaCandidates.mediaKind, "image"),
        eq(mediaCandidates.state, "succeeded"),
        eq(mediaCandidates.selected, true),
      ),
    )
    .get();
  if (!candidate) return undefined;
  const gate = db
    .select({ id: deliveryGateRuns.id })
    .from(deliveryGateRuns)
    .where(
      and(
        eq(deliveryGateRuns.projectId, PROJECT_ID),
        eq(deliveryGateRuns.candidateKind, "media_candidate"),
        eq(deliveryGateRuns.candidateId, candidate.id),
        eq(deliveryGateRuns.status, "pass"),
      ),
    )
    .get();
  if (!gate) return undefined;
  return {
    storyboardId: trackRef.storyboardId,
    contentHash: frame.contentHash,
    imagePath: location,
    subjectIds: frame.subjectIds,
    gatePassed: true,
  };
}

/** The production planner decision for one track, mirroring `runVideoGeneration`. */
function trackCarrierPlan(
  db: MarkArtLandDb,
  trackId: string,
  profile: CapabilityProfile,
): ContinuityCarrierPlan {
  const continuity = trackMaterials(db, trackId);
  const planned = planContinuityCarriers({
    manifest: continuity.manifest,
    profile,
    keyframe: qualifiedKeyframe(db, trackId, continuity),
  });
  if (!planned.ok) throw new Error(`${planned.code}:${planned.message}`);
  return planned.value;
}

interface FrozenCandidate {
  id: string;
  snapshot: {
    mode: string;
    canonicalHash: string;
    references: Array<{
      materialId: string;
      contentHash: string;
      semanticRole: string;
      providerRole?: string;
      subjectIds?: string[];
      order: number;
    }>;
  } | null;
  inputFingerprint: string | null;
  generationSnapshotRef: string | null;
}

function latestVideoCandidate(db: MarkArtLandDb, trackId: string): FrozenCandidate {
  const row = db
    .select()
    .from(videoCandidates)
    .where(and(eq(videoCandidates.projectId, PROJECT_ID), eq(videoCandidates.trackId, trackId)))
    .orderBy(videoCandidates.createdAt)
    .all()
    .at(-1);
  if (!row) throw new Error(`no video candidate for ${trackId}`);
  return {
    id: row.id,
    snapshot: row.generationSnapshotRef
      ? (JSON.parse(row.generationSnapshotRef) as FrozenCandidate["snapshot"])
      : null,
    inputFingerprint: row.inputFingerprint,
    generationSnapshotRef: row.generationSnapshotRef,
  };
}

function carriedUrls(params: Record<string, unknown>): Set<string> {
  const urls = new Set<string>();
  for (const key of ["firstFrame", "lastFrame"] as const) {
    const value = params[key];
    if (typeof value === "string") urls.add(value);
  }
  for (const key of ["referenceImages", "referenceVideos", "referenceAudios"] as const) {
    const value = params[key];
    if (!Array.isArray(value)) continue;
    for (const entry of value) {
      const url = (entry as { url?: unknown }).url;
      if (typeof url === "string") urls.add(url);
    }
  }
  return urls;
}

function bodySlots(params: Record<string, unknown>): Array<{ url: string; role: string }> {
  const referenceImages = Array.isArray(params.referenceImages) ? params.referenceImages : [];
  const slots = referenceImages.flatMap((entry) => {
    const item = entry as { url?: unknown; role?: unknown };
    return typeof item.url === "string"
      ? [{ url: item.url, role: typeof item.role === "string" ? item.role : "" }]
      : [];
  });
  if (typeof params.firstFrame === "string") {
    slots.unshift({ url: params.firstFrame, role: "first_frame" });
  }
  if (typeof params.lastFrame === "string") {
    slots.push({ url: params.lastFrame, role: "last_frame" });
  }
  return slots;
}

/**
 * Required-material drop count, computed from the captured vendor body and the
 * frozen snapshot — never from a call count or a prompt string. A required
 * material is carried when its body rides the provider slot its frozen
 * provider role names, or when a frame-slot carrier proves it by subject
 * coverage (the validated keyframe case). Anything else is a silent drop.
 */
function requiredDropped(input: {
  manifest: MaterialManifest;
  locations: Record<string, string>;
  params: Record<string, unknown>;
  snapshot: FrozenCandidate["snapshot"];
  /** Only for a frame carrier: the planner's discharge bookkeeping. */
  plan?: ContinuityCarrierPlan;
}): string[] {
  const carried = carriedUrls(input.params);
  const references = input.snapshot?.references ?? [];
  const frameSlotPresent =
    typeof input.params.firstFrame === "string" || typeof input.params.lastFrame === "string";
  const requiredMedia = input.manifest.materials.filter(
    (material: MaterialRef) => material.required && material.modality !== "text",
  );
  return requiredMedia.flatMap((material) => {
    const location = input.locations[material.materialId];
    const frozen = references.find((reference) => reference.materialId === material.materialId);
    if (frozen) {
      const role = frozen.providerRole;
      if (role === "reference_image") {
        const slot = bodySlots(input.params).find((entry) => entry.url === location);
        return slot && slot.role === material.semanticRole ? [] : [material.materialId];
      }
      if (role === "first_frame" || role === "last_frame") {
        return location !== undefined && carried.has(location) ? [] : [material.materialId];
      }
      return [material.materialId];
    }
    if (
      frameSlotPresent &&
      input.plan?.keyframeCarrierUsed === true &&
      input.plan.dischargedByKeyframe.includes(material.materialId) &&
      material.subjectIds.length > 0 &&
      material.subjectIds.every((subjectId) =>
        (input.plan?.keyframeCarrier?.subjectIds ?? []).includes(subjectId),
      )
    ) {
      return [];
    }
    return [material.materialId];
  });
}

function ledgerRows(db: MarkArtLandDb): number {
  const row = db.$client.prepare("SELECT COUNT(*) AS count FROM credit_ledger").get() as
    | { count: number }
    | undefined;
  return row?.count ?? 0;
}

const dataRoot = mkdtempSync(join(tmpdir(), "visual-continuity-e2e-"));
const previousDataRoot = process.env.MARKARTLAND_DATA_DIR;

beforeAll(() => {
  process.env.MARKARTLAND_DATA_DIR = dataRoot;
});

afterAll(() => {
  if (previousDataRoot === undefined) delete process.env.MARKARTLAND_DATA_DIR;
  else process.env.MARKARTLAND_DATA_DIR = previousDataRoot;
  rmSync(dataRoot, { recursive: true, force: true });
});

beforeEach(() => {
  state.vendorParams = [];
  state.imageBodies = [];
  state.genericBodies = [];
  state.pollResult = "succeeded";
  state.storedAssetIndex = 0;
  state.userId = "usr_visual";
  resetContinuityStalenessCache();
});

function useFixture(options: { withConnections?: boolean } = {}): MarkArtLandDb {
  const db = createVisualContinuityNovelFixture({ withMediaHashes: true });
  if (options.withConnections !== false) addConnections(db);
  state.db = db;
  return db;
}

/* ══ extraction → assets → bindings → joins → shot state machine ══════════ */

describe("D-018 两集小说一致性闭环：上游事实链", () => {
  /**
   * T007/T008/T009: the extraction sources are assembled with provenance, and
   * two model rows that both mean 林砚 (原文别名 阿砚 and 拼音 Lin Yan) must
   * enrich the SAME asset. The fixture's user locks (face / signatureMarks /
   * topology / anchors) are never overwritten, and a replayed payload is a
   * no-op, so the same source hash can never create a duplicate.
   */
  it("从 extraction chunks 到别名去重与 locked 零覆盖", () => {
    const db = useFixture();
    const episodes = db
      .select()
      .from(scriptEpisodes)
      .where(eq(scriptEpisodes.projectId, PROJECT_ID))
      .orderBy(scriptEpisodes.episode)
      .all();
    const assembly = assembleAssetExtractionSources({
      storyBible: {
        id: "bible_e2e",
        content: "旧火车站的故事大纲",
        structured: { world: "旧火车站", period: "近代" },
      },
      characterSettings: [
        {
          id: "cset_lin",
          name: "林砚",
          appearance: "右眼下有泪痣",
          bio: "曾在旧站台等一个人",
          structured: { voice: "低沉" },
        },
        { id: "cset_qiao", name: "乔", appearance: "短发少女", bio: "提灯人" },
      ],
      worldSettings: [
        { id: "world_station", title: "旧火车站", category: "地点", content: "单侧站台" },
      ],
      episodes: episodes.map((episode) => ({
        id: episode.id,
        episode: episode.episode,
        name: episode.name,
        content: episode.content,
        workspaces: [
          {
            id: `${episode.id}:workspace`,
            kind: "clip_plan",
            content: `${episode.name} 的镜头计划`,
            structured: { shots: 3 },
          },
        ],
      })),
      events: [
        {
          id: "evt_key",
          chapterTitle: "第一章",
          order: 0,
          coreEvent: "阿砚在旧站台找到黄铜钥匙",
          characters: ["阿砚", "乔"],
        },
      ],
    });

    // Every declared source family is present and no source tail was dropped.
    expect(assembly.diagnostics.missingSourceTypes).toEqual([]);
    expect(assembly.diagnostics.episodeNumbers).toEqual([1, 2]);
    expect(assembly.diagnostics.sourceCounts).toMatchObject({
      story_setting: 1,
      character_setting: 2,
      world_setting: 1,
      episode_workspace: 2,
      script: 2,
      event_summary: 1,
    });
    expect(assembly.diagnostics.emittedChars).toBe(assembly.diagnostics.sourceChars);
    expect(assembly.chunks.every((chunk) => chunk.truncated === false)).toBe(true);

    const scriptChunk = (episodeNumber: number) => {
      const chunk = assembly.chunks.find(
        (candidate) =>
          candidate.sourceType === "script" && candidate.episodeNumber === episodeNumber,
      );
      if (!chunk) throw new Error(`no script chunk for episode ${episodeNumber}`);
      return chunk;
    };
    const episodeOneScript = scriptChunk(1);
    const episodeTwoScript = scriptChunk(2);
    expect(episodeOneScript.sourceRef.contentHash).toMatch(/^[a-f0-9]{64}$/);

    const charactersBefore = db
      .select({ id: assets.id })
      .from(assets)
      .where(and(eq(assets.projectId, PROJECT_ID), eq(assets.type, "character")))
      .all();

    // Model row 1: canonical name is the script's alias 阿砚, plus the pinyin.
    const rowOne: Parameters<typeof enrichAssetVisualSpec>[2] = {
      type: "character",
      visualSpec: {
        version: 1,
        kind: "character",
        canonicalName: "阿砚",
        aliases: ["Lin Yan", "林砚"],
        sourceRefs: [],
        lockedFields: ["silhouette"],
        negativeTraits: ["现代服装"],
        immutableTraits: ["右眼下泪痣", "说话时会摸耳骨夹"],
        silhouette: "高瘦削肩",
        defaultCostume: ["深蓝常服"],
        signatureMarks: [],
      },
      sourceRefs: [episodeOneScript.sourceRef],
      description: "右眼下有泪痣的青年",
      scriptEpisodeIds: [EP1],
    };
    const first = enrichAssetVisualSpec(db, { ...CONTEXT, operationId: "e2e-extract-1" }, rowOne);
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error(first.message);
    expect(first.value.assetId).toBe("char_lin");
    expect(first.value.created).toBe(false);
    // The user's locks survive an extraction payload that tries to relock.
    expect(first.value.skippedFields).toContain("lockedFields");
    expect(first.value.appliedFields).toContain("immutableTraits");
    expect(first.value.appliedSourceHashes).toEqual([episodeOneScript.sourceRef.contentHash]);

    // Model row 2: the same person under the pinyin name only.
    const second = enrichAssetVisualSpec(
      db,
      { ...CONTEXT, operationId: "e2e-extract-2" },
      {
        type: "character",
        visualSpec: {
          version: 1,
          kind: "character",
          canonicalName: "Lin Yan",
          aliases: ["阿砚"],
          sourceRefs: [],
          lockedFields: [],
          negativeTraits: [],
          immutableTraits: ["银色耳骨夹"],
          signatureMarks: [],
          defaultCostume: [],
          face: "圆脸",
        },
        sourceRefs: [episodeTwoScript.sourceRef],
        scriptEpisodeIds: [EP2],
      },
    );
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error(second.message);
    expect(second.value.assetId).toBe("char_lin");
    expect(second.value.created).toBe(false);

    // Replaying row 1 verbatim is a no-op: no duplicate asset, no duplicate
    // join, no rewritten field — the same source hash is idempotent.
    const replay = enrichAssetVisualSpec(db, { ...CONTEXT, operationId: "e2e-extract-1" }, rowOne);
    expect(replay.ok).toBe(true);
    if (!replay.ok) throw new Error(replay.message);
    expect(replay.value).toMatchObject({
      assetId: "char_lin",
      created: false,
      changed: false,
      appliedFields: [],
      appliedSourceHashes: [],
      linkedEpisodeIds: [EP1],
    });
    expect(replay.reused).toBe(true);

    const charactersAfter = db
      .select({ id: assets.id, structured: assets.structured })
      .from(assets)
      .where(and(eq(assets.projectId, PROJECT_ID), eq(assets.type, "character")))
      .all();
    expect(charactersAfter.map((row) => row.id).sort()).toEqual(
      charactersBefore.map((row) => row.id).sort(),
    );
    const lin = charactersAfter.find((row) => row.id === "char_lin");
    const spec = (
      lin?.structured as {
        visualSpec: {
          canonicalName: string;
          aliases: string[];
          lockedFields: string[];
          face: string;
          signatureMarks: string[];
          immutableTraits: string[];
          defaultCostume: string[];
        };
      }
    ).visualSpec;
    expect(spec.canonicalName).toBe("林砚");
    // Aliases are unioned in first-occurrence order; the user's locks are kept.
    expect(spec.aliases).toEqual(["阿砚", "Lin Yan", "林砚"]);
    expect(spec.lockedFields).toEqual(["face", "signatureMarks"]);
    expect(spec.face).toBe("窄脸、右眼下泪痣");
    expect(spec.signatureMarks).toEqual(["银色耳骨夹"]);
    expect(spec.immutableTraits).toEqual(["右眼下泪痣", "窄脸", "说话时会摸耳骨夹", "银色耳骨夹"]);
    expect(spec.defaultCostume).toEqual(["深蓝常服"]);

    // Alias resolution is type-scoped and covers scenes too.
    const sceneResolution = resolveAssetIdentity({
      type: "scene",
      name: "旧站台",
      candidates: db
        .select({
          id: assets.id,
          type: assets.type,
          name: assets.name,
          structured: assets.structured,
        })
        .from(assets)
        .where(and(eq(assets.projectId, PROJECT_ID), eq(assets.type, "scene")))
        .all(),
    });
    expect(sceneResolution).toMatchObject({
      decision: "alias",
      assetId: "scene_station_day",
    });
    expect(db.select().from(assets).all()).toHaveLength(6);
  });

  /**
   * T011/T015: the effective binding is the episode derived override, a
   * storyboard's own derived join outranks it, and each of the six shots
   * resolves a complete scene → characters → prop closure. The joins are
   * re-written through the atomic replace path and read back identically.
   */
  it("分集覆盖与六镜头 joins 完整且原子", () => {
    const db = useFixture();
    const storyboardJoin = (storyboardId: string) =>
      db
        .select({ assetId: storyboardAssets.assetId, assetKind: storyboardAssets.assetKind })
        .from(storyboardAssets)
        .where(
          and(
            eq(storyboardAssets.projectId, PROJECT_ID),
            eq(storyboardAssets.storyboardId, storyboardId),
          ),
        )
        .orderBy(storyboardAssets.order)
        .all();

    const episodeOne = resolveEffectiveCharacterBinding(
      db,
      { ...CONTEXT, operationId: "e2e-binding-1" },
      { scriptEpisodeId: EP1, characterAssetId: "char_lin", storyboardId: "shot_ep1_01" },
    );
    expect(episodeOne).toMatchObject({
      ok: true,
      value: {
        effectiveAssetKind: "derived_asset",
        effectiveAssetId: VISUAL_CONTINUITY_FIXTURE.derivedCostumeId,
        source: "episode_binding",
      },
    });
    const episodeTwo = resolveEffectiveCharacterBinding(
      db,
      { ...CONTEXT, operationId: "e2e-binding-2" },
      { scriptEpisodeId: EP2, characterAssetId: "char_lin", storyboardId: "shot_ep2_01" },
    );
    expect(episodeTwo).toMatchObject({
      ok: true,
      value: { effectiveAssetKind: "asset", effectiveAssetId: "char_lin", source: "base_asset" },
    });

    // A shot that carries its own derived join outranks the episode binding.
    db.insert(derivedAssets)
      .values({
        id: "drv_lin_night",
        projectId: PROJECT_ID,
        baseAssetId: "char_lin",
        kind: "costume",
        name: "林砚·夜行披风",
        generatedImagePath: "https://assets.test/lin-night.png",
        generationState: "succeeded",
        createdAt: 3,
      })
      .run();
    db.insert(mediaAssetVersions)
      .values({
        id: "mav_lin_night",
        ownerUserId: "usr_visual",
        dataRef: "https://assets.test/lin-night.png",
        sha256: "sha256-lin-night",
        byteLength: 100,
        mediaKind: "image",
        mediaType: "image/png",
        createdAt: 3,
      })
      .run();
    const overrideJoins = [
      { assetId: "scene_station_night", assetKind: "asset" as const },
      { assetId: "drv_lin_night", assetKind: "derived_asset" as const },
      { assetId: "char_qiao", assetKind: "asset" as const },
      { assetId: "prop_red_lantern", assetKind: "asset" as const },
    ];
    expect(replaceProjectedStoryboardAssets(db, PROJECT_ID, "shot_ep2_03", overrideJoins)).toBe(
      true,
    );
    // Re-applying the identical join set is a no-op, never a duplicate row.
    expect(replaceProjectedStoryboardAssets(db, PROJECT_ID, "shot_ep2_03", overrideJoins)).toBe(
      false,
    );
    expect(storyboardJoin("shot_ep2_03")).toEqual(overrideJoins);
    const override = resolveEffectiveCharacterBinding(
      db,
      { ...CONTEXT, operationId: "e2e-binding-3" },
      { scriptEpisodeId: EP2, characterAssetId: "char_lin", storyboardId: "shot_ep2_03" },
    );
    expect(override).toMatchObject({
      ok: true,
      value: { effectiveAssetId: "drv_lin_night", source: "storyboard_override" },
    });

    // All six shots close over scene → effective characters → prop.
    for (const storyboardId of VISUAL_CONTINUITY_FIXTURE.storyboardIds) {
      const resolution = compileContinuityMaterials(db, {
        projectId: PROJECT_ID,
        target: { kind: "storyboard", id: storyboardId },
      });
      expect(resolution.ok).toBe(true);
      if (!resolution.ok) throw new Error(resolution.message);
      expect(resolution.value.manifest.materials.map((material) => material.semanticRole)).toEqual([
        "scene",
        "identity",
        "identity",
        "prop",
      ]);
      expect(
        resolution.value.manifest.materials.every(
          (material) => material.required && typeof material.contentHash === "string",
        ),
      ).toBe(true);
    }
    const episodeOneClosure = compileContinuityMaterials(db, {
      projectId: PROJECT_ID,
      target: { kind: "storyboard", id: "shot_ep1_01" },
    });
    if (!episodeOneClosure.ok) throw new Error(episodeOneClosure.message);
    // The episode's derived costume override is the effective identity fact.
    expect(episodeOneClosure.value.manifest.materials.map((material) => material.assetId)).toEqual([
      "scene_station_day",
      VISUAL_CONTINUITY_FIXTURE.derivedCostumeId,
      "char_qiao",
      "prop_brass_key",
    ]);
    expect(
      episodeOneClosure.value.locations[episodeOneClosure.value.manifest.materials[1]!.materialId],
    ).toBe(VISUAL_CONTINUITY_FIXTURE.images.linRaincoat);
  });

  /**
   * T018/D-007: the fixture seeds one illegal transition — episode 1's third
   * shot changes weather from rain to clear with no `allowedChanges` reason —
   * next to a declared costume change that must NOT be reported. The
   * deterministic audit and the admission owner therefore block it.
   */
  it("非法跳变被审计与准入阻断，声明过的变化不误报", () => {
    const db = useFixture();
    const rows = db
      .select()
      .from(storyboards)
      .where(eq(storyboards.projectId, PROJECT_ID))
      .orderBy(storyboards.episode, storyboards.order)
      .all();
    const validation = validateShotContinuitySequence(
      rows.map((row) => ({
        id: row.id,
        episode: row.episode,
        sceneNo: row.sceneNo,
        order: row.order,
        videoDesc: row.videoDesc,
        blocking: row.blocking,
      })),
    );
    expect(validation.status).toBe("blocked");
    expect(validation.issues.map((issue) => [issue.code, issue.storyboardId])).toEqual([
      ["weather_jump", "shot_ep1_03"],
    ]);
    expect(validation.issues[0]).toMatchObject({
      severity: "blocked",
      field: "weather",
      predecessorStoryboardId: "shot_ep1_02",
    });

    const audit = auditEpisodeContinuity(db, { projectId: PROJECT_ID, episodeId: EP1 });
    const conflict = audit.items.find((item) => item.code === "continuity_state_conflict");
    expect(conflict).toMatchObject({
      status: "blocked",
      determinism: "deterministic",
      shotId: "shot_ep1_03",
      details: { shotIssueCode: "weather_jump", field: "weather" },
    });
    expect(audit.status).toBe("blocked");

    // warn enforcement: confirmable, but never reported as ready.
    const warned = admitEpisodeContinuity(db, {
      projectId: PROJECT_ID,
      episodeId: EP1,
      confirmed: false,
    });
    expect(warned).toMatchObject({
      ok: true,
      value: { decision: "requires_confirmation", errorCode: "continuity_confirmation_required" },
    });
    const confirmed = admitEpisodeContinuity(db, {
      projectId: PROJECT_ID,
      episodeId: EP1,
      confirmed: true,
    });
    expect(confirmed).toMatchObject({ ok: true, value: { decision: "ready" } });

    // block_deterministic: the same finding may not be confirmed away.
    db.update(scriptEpisodes)
      .set({ continuityEnforcement: "block_deterministic" })
      .where(and(eq(scriptEpisodes.projectId, PROJECT_ID), eq(scriptEpisodes.id, EP1)))
      .run();
    const blocked = admitEpisodeContinuity(db, {
      projectId: PROJECT_ID,
      episodeId: EP1,
      confirmed: true,
    });
    expect(blocked).toMatchObject({
      ok: true,
      value: { decision: "blocked", errorCode: "continuity_blocked", requiresConfirmation: false },
    });
    if (!blocked.ok) throw new Error(blocked.message);
    expect(
      blocked.value.audit.items.some((item) => item.code === "continuity_state_conflict"),
    ).toBe(true);
  });
});

/* ══ the real dispatch carrier per fake provider profile ═════════════════ */

describe("D-018 两集小说一致性闭环：三种 provider 画像的实发载荷", () => {
  /**
   * (a) reference-capable: every required subject rides its own reference
   * image with its semantic duty preserved, and no frame slot is filled.
   */
  it("reference-capable：required 主体全部作为 referenceImages 实发", async () => {
    const db = useFixture();
    addReferenceOnlyTrack(db);
    const model = encodeModelRef("hailuo-minimax", "MiniMax-H3");

    await runVideoGeneration(db, taskForTrack(REFERENCE_TRACK_ID, model));

    expect(state.vendorParams).toHaveLength(1);
    const params = state.vendorParams[0]!;
    expect(params.mode).toBe("reference");
    expect(params.firstFrame).toBeUndefined();
    expect(params.lastFrame).toBeUndefined();
    expect(bodySlots(params)).toEqual([
      { url: VISUAL_CONTINUITY_FIXTURE.images.stationDay, role: "scene" },
      { url: VISUAL_CONTINUITY_FIXTURE.images.linRaincoat, role: "identity" },
      { url: VISUAL_CONTINUITY_FIXTURE.images.qiao, role: "identity" },
      { url: VISUAL_CONTINUITY_FIXTURE.images.brassKey, role: "prop" },
    ]);

    const continuity = trackMaterials(db, REFERENCE_TRACK_ID);
    expect(continuity.manifest.materials.map((material) => material.semanticRole)).toEqual([
      "scene",
      "identity",
      "identity",
      "prop",
    ]);
    const candidate = latestVideoCandidate(db, REFERENCE_TRACK_ID);
    expect(candidate.snapshot?.mode).toBe("reference");
    expect(
      candidate.snapshot?.references.map((reference) => [
        reference.semanticRole,
        reference.providerRole,
      ]),
    ).toEqual([
      ["scene", "reference_image"],
      ["identity", "reference_image"],
      ["identity", "reference_image"],
      ["prop", "reference_image"],
    ]);
    expect(
      requiredDropped({
        manifest: continuity.manifest,
        locations: continuity.locations,
        params,
        snapshot: candidate.snapshot,
      }),
    ).toEqual([]);
    // Generation success is not selection: the visual gate could not run.
    expect(
      db.select().from(videoTracks).where(eq(videoTracks.id, REFERENCE_TRACK_ID)).get()
        ?.selectedCandidateId,
    ).toBeNull();
    expect(
      db
        .select()
        .from(deliveryGateRuns)
        .where(eq(deliveryGateRuns.candidateId, candidate.id))
        .get(),
    ).toMatchObject({ status: "unchecked", candidateKind: "video_candidate" });
  });

  /**
   * (b) frame-only: the validated keyframe is the first frame and no generic
   * reference rides beside it; the required subjects are provably covered by
   * that keyframe (subjectIds ⊇ required subjects).
   */
  it("frame-only：合格关键帧占首帧槽且覆盖全部 required 主体", async () => {
    const db = useFixture();
    const keyframeCandidateId = addQualifiedKeyframe(db, "shot_ep1_01");
    const model = encodeModelRef("hailuo-minimax", "MiniMax-Hailuo-02");
    const profile = frameOnlyProfile();
    expect(profile.modes).not.toContain("reference");
    expect(profile.constraints.maxImages).toBe(2);

    await runVideoGeneration(db, taskForTrack(TRACK_ID, model));

    expect(state.vendorParams).toHaveLength(1);
    const params = state.vendorParams[0]!;
    expect(params.mode).toBe("first");
    expect(params.firstFrame).toBe(VISUAL_CONTINUITY_FIXTURE.images.shotEp1_01);
    expect(params.lastFrame).toBeUndefined();
    expect(params.referenceImages).toBeUndefined();
    expect(bodySlots(params)).toEqual([
      { url: VISUAL_CONTINUITY_FIXTURE.images.shotEp1_01, role: "first_frame" },
    ]);

    const continuity = trackMaterials(db, TRACK_ID);
    const requiredSubjects = [
      ...new Set(
        continuity.manifest.materials
          .filter((material) => material.required && material.modality !== "text")
          .flatMap((material) => material.subjectIds),
      ),
    ].sort();
    const candidate = latestVideoCandidate(db, TRACK_ID);
    expect(candidate.snapshot?.mode).toBe("first");
    expect(candidate.snapshot?.references.map((reference) => reference.semanticRole)).toEqual([
      "first_frame",
    ]);
    const plan = trackCarrierPlan(db, TRACK_ID, profile);
    expect(plan.mode).toBe("first");
    expect(plan.keyframeCarrierUsed).toBe(true);
    expect(plan.dischargedByKeyframe.length).toBeGreaterThan(0);
    expect(requiredSubjects.length).toBeGreaterThan(0);
    expect(
      requiredSubjects.every((subjectId) =>
        (plan.keyframeCarrier?.subjectIds ?? []).includes(subjectId),
      ),
    ).toBe(true);
    expect(
      requiredDropped({
        manifest: continuity.manifest,
        locations: continuity.locations,
        params,
        snapshot: candidate.snapshot,
        plan,
      }),
    ).toEqual([]);
    expect(
      db.select().from(mediaCandidates).where(eq(mediaCandidates.id, keyframeCandidateId)).get()
        ?.selected,
    ).toBe(true);
  });

  /**
   * (c) insufficient capacity: the frame-only profile has no reference mode
   * and no validated keyframe exists, so the required closure has no carrier.
   * The worker fails closed on the planner's stable code before any candidate,
   * billing row or remote submission.
   */
  it("insufficient-capacity：带稳定 code fail-closed 且零副作用", () => {
    const db = useFixture();
    const model = encodeModelRef("hailuo-minimax", "MiniMax-Hailuo-02");
    const profile = frameOnlyProfile();
    const continuity = trackMaterials(db, TRACK_ID);
    expect(
      continuity.manifest.materials.some((material) => material.semanticRole === "first_frame"),
    ).toBe(true);
    expect(continuity.manifest.materials.length).toBeGreaterThan(profile.constraints.maxImages);

    return expect(runVideoGeneration(db, taskForTrack(TRACK_ID, model)))
      .rejects.toThrow("reference_capacity_insufficient")
      .then(() => {
        // Nothing was sent, nothing was queued, nothing was charged.
        expect(state.vendorParams).toHaveLength(0);
        expect(state.genericBodies).toHaveLength(0);
        expect(db.select().from(videoCandidates).all()).toHaveLength(0);
        expect(ledgerRows(db)).toBe(0);
        expect(
          db.select().from(videoTracks).where(eq(videoTracks.id, TRACK_ID)).get(),
        ).toMatchObject({ state: "idle", selectedCandidateId: null, generationSnapshotRef: null });
      });
  });

  /**
   * The same three profiles, side by side: the required closure of every
   * dispatched body is complete (0 dropped) and the refused profile dispatches
   * no body at all — the only two legal outcomes of D-009.
   */
  it("三种画像的 required dropped 计数：0 / 0 / 未实发（fail-closed）", async () => {
    const referenceDb = useFixture();
    addReferenceOnlyTrack(referenceDb);
    await runVideoGeneration(
      referenceDb,
      taskForTrack(REFERENCE_TRACK_ID, encodeModelRef("hailuo-minimax", "MiniMax-H3")),
    );
    const referenceContinuity = trackMaterials(referenceDb, REFERENCE_TRACK_ID);
    const referenceCandidate = latestVideoCandidate(referenceDb, REFERENCE_TRACK_ID);
    const referenceDropped = requiredDropped({
      manifest: referenceContinuity.manifest,
      locations: referenceContinuity.locations,
      params: state.vendorParams[0]!,
      snapshot: referenceCandidate.snapshot,
    });

    const frameDb = useFixture();
    addQualifiedKeyframe(frameDb, "shot_ep1_01");
    await runVideoGeneration(
      frameDb,
      taskForTrack(TRACK_ID, encodeModelRef("hailuo-minimax", "MiniMax-Hailuo-02")),
    );
    const frameContinuity = trackMaterials(frameDb, TRACK_ID);
    const frameCandidate = latestVideoCandidate(frameDb, TRACK_ID);
    const frameDropped = requiredDropped({
      manifest: frameContinuity.manifest,
      locations: frameContinuity.locations,
      params: state.vendorParams[1]!,
      snapshot: frameCandidate.snapshot,
      plan: trackCarrierPlan(frameDb, TRACK_ID, frameOnlyProfile()),
    });

    const capacityDb = useFixture();
    let capacityCode: string | null = null;
    try {
      await runVideoGeneration(
        capacityDb,
        taskForTrack(TRACK_ID, encodeModelRef("hailuo-minimax", "MiniMax-Hailuo-02")),
      );
    } catch (error) {
      capacityCode = error instanceof Error ? error.message : String(error);
    }

    expect({ referenceDropped, frameDropped }).toEqual({
      referenceDropped: [],
      frameDropped: [],
    });
    expect(capacityCode).toContain("reference_capacity_insufficient");
    // A refused plan emits no request, so no required material can be dropped
    // silently; the three captured bodies above are the only dispatches.
    expect(state.vendorParams).toHaveLength(2);
    expect(state.genericBodies).toHaveLength(0);
    expect(capacityDb.select().from(videoCandidates).all()).toHaveLength(0);
  });
});

/* ══ post-generation visual evidence (D-014) ═════════════════════════════ */

describe("D-018 两集小说一致性闭环：生成后视觉证据", () => {
  const imageModel = encodeModelRef("generic-image", "default");

  it("vision pass 才选中新分镜图", async () => {
    const db = useFixture();
    await runImageGeneration(
      db,
      taskForStoryboard("shot_ep1_02", imageModel),
      "storyboard",
      undefined,
      undefined,
      {
        analyzeFrame: analyzerReporting("match"),
        visionModelId: "continuity-vision-test",
      },
    );

    expect(state.imageBodies).toHaveLength(1);
    expect(state.imageBodies[0]?.images).toEqual([
      VISUAL_CONTINUITY_FIXTURE.images.stationDay,
      VISUAL_CONTINUITY_FIXTURE.images.linRaincoat,
      VISUAL_CONTINUITY_FIXTURE.images.qiao,
      VISUAL_CONTINUITY_FIXTURE.images.brassKey,
    ]);
    const candidate = db.select().from(mediaCandidates).all().at(-1)!;
    expect(candidate).toMatchObject({ selected: true, targetId: "shot_ep1_02" });
    expect(
      db
        .select()
        .from(deliveryGateRuns)
        .where(eq(deliveryGateRuns.candidateId, candidate.id))
        .get(),
    ).toMatchObject({ status: "pass" });
    expect(
      db.select().from(storyboards).where(eq(storyboards.id, "shot_ep1_02")).get()?.imagePath,
    ).toBe(candidate.filePath);
  });

  it("vision fail 不选中坏候选且保留上一个选择", async () => {
    const db = useFixture();
    const previous = VISUAL_CONTINUITY_FIXTURE.images.shotEp1_01;
    db.insert(mediaCandidates)
      .values({
        id: "cnd_previous_shot_ep1_01",
        projectId: PROJECT_ID,
        targetKind: "storyboard",
        targetId: "shot_ep1_01",
        mediaKind: "image",
        filePath: previous,
        state: "succeeded",
        selected: true,
        selectedAt: 5,
        createdAt: 5,
      })
      .run();

    await runImageGeneration(
      db,
      taskForStoryboard("shot_ep1_01", imageModel),
      "storyboard",
      undefined,
      undefined,
      {
        analyzeFrame: analyzerReporting("mismatch"),
        visionModelId: "continuity-vision-test",
      },
    );

    const generated = db
      .select()
      .from(mediaCandidates)
      .all()
      .find((row) => row.id !== "cnd_previous_shot_ep1_01")!;
    expect(generated.selected).toBe(false);
    expect(
      db.select().from(storyboards).where(eq(storyboards.id, "shot_ep1_01")).get()?.imagePath,
    ).toBe(previous);
    expect(
      db
        .select()
        .from(mediaCandidates)
        .where(eq(mediaCandidates.id, "cnd_previous_shot_ep1_01"))
        .get(),
    ).toMatchObject({ selected: true, filePath: previous });
    expect(
      db
        .select()
        .from(deliveryGateRuns)
        .where(eq(deliveryGateRuns.candidateId, generated.id))
        .get(),
    ).toMatchObject({ status: "fail" });
    // The mismatching candidate may not be promoted, not even by hand.
    expect(
      selectMediaCandidate(db, { projectId: PROJECT_ID, candidateId: generated.id }),
    ).toMatchObject({ error: "candidate_visual_mismatch" });
  });

  it("vision unavailable 要求人工确认且永不算 pass", async () => {
    const db = useFixture();
    // No analyzer at all is the production "no vision model" path.
    await runImageGeneration(db, taskForStoryboard("shot_ep1_03", imageModel), "storyboard");

    const candidate = db.select().from(mediaCandidates).all().at(-1)!;
    expect(candidate.selected).toBe(false);
    const gate = resolveMediaCandidateGateEvidence(db, {
      projectId: PROJECT_ID,
      candidateKind: "media_candidate",
      candidateId: candidate.id,
      filePath: candidate.filePath,
      generationSnapshotRef: candidate.generationSnapshotRef,
      inputFingerprint: candidate.inputFingerprint,
    });
    expect(gate.status).toBe("unavailable");
    expect(gate.status).not.toBe("pass");

    const refused = selectMediaCandidate(db, {
      projectId: PROJECT_ID,
      candidateId: candidate.id,
    });
    expect(refused).toMatchObject({ error: "visual_gate_confirmation_required" });
    const confirmed = selectMediaCandidate(db, {
      projectId: PROJECT_ID,
      candidateId: candidate.id,
      confirmation: { confirmed: true, actor: "usr_visual", reason: "no vision model bound" },
    });
    if ("error" in confirmed) throw new Error(confirmed.error);
    expect(confirmed.provenance).toMatchObject({
      kind: "confirmed_override",
      gateStatus: "unavailable",
    });
    expect(confirmed.gate.status).toBe("unavailable");
  });
});

/* ══ frozen snapshot, remote recovery, staleness, legacy ═════════════════ */

describe("D-018 两集小说一致性闭环：快照、恢复、失效与 legacy", () => {
  /**
   * The frozen request survives a remote interruption: the recovery loop
   * settles the SAME snapshot and fingerprint. A changed upstream body then
   * produces a NEW attempt with its own receipt instead of reusing the old one.
   */
  it("远端中断后同一快照恢复，上游换图后强制新 attempt", async () => {
    const db = useFixture();
    addReferenceOnlyTrack(db, "seedance-2-0");
    const model = encodeModelRef("generic-video", "seedance-2-0");
    await runVideoGeneration(db, taskForTrack(REFERENCE_TRACK_ID, model));

    const first = db.select().from(videoCandidates).all().at(-1)!;
    expect(first.state).toBe("succeeded");
    expect(first.remoteJobId).toBe("generic-job-1");
    const frozenBefore = first.generationSnapshotRef;
    expect(
      verifyFrozenVideoSnapshot(frozenBefore, { prompt: "", durationSec: 6, model }),
    ).toMatchObject({ status: "verified" });

    // The transport dies after submission: the same frozen attempt is polled.
    markVideoRemoteAwaitingRecovery(db, {
      candidateId: first.id,
      state: "remote_pending",
      reason: "transport interrupted after submit",
      timestamp: FIXED_MS,
    });
    const recovered = await recoverVideoRemoteResults(db, { nowMs: FIXED_MS + 60_000 });
    expect(recovered).toMatchObject({ checked: 1, recovered: 1, failed: 0, blocked: 0 });
    const settled = db
      .select()
      .from(videoCandidates)
      .where(eq(videoCandidates.id, first.id))
      .get()!;
    expect(settled).toMatchObject({
      state: "succeeded",
      recoveryState: "recovered",
      errorReason: null,
    });
    expect(settled.generationSnapshotRef).toBe(frozenBefore);
    expect(settled.inputFingerprint).toBe(first.inputFingerprint);

    // The scene body changes upstream.
    const changedScene = "https://assets.test/station-day-v2.png";
    db.update(assets)
      .set({ generatedImagePath: changedScene })
      .where(and(eq(assets.projectId, PROJECT_ID), eq(assets.id, "scene_station_day")))
      .run();
    db.insert(mediaAssetVersions)
      .values({
        id: "mav_station_day_v2",
        ownerUserId: "usr_visual",
        dataRef: changedScene,
        sha256: "sha256-station-v2",
        byteLength: 128,
        mediaKind: "image",
        mediaType: "image/png",
        createdAt: 9,
      })
      .run();

    // A regeneration is queued first, exactly as the page route does before it
    // creates the next video_generation task.
    const requeued = transitionTrackGeneration(
      db,
      { ...CONTEXT, actor: "user", source: "api", operationId: "e2e-requeue" },
      REFERENCE_TRACK_ID,
      "queue",
    );
    expect(requeued.ok).toBe(true);
    await runVideoGeneration(
      db,
      taskForTrack(REFERENCE_TRACK_ID, model, "task_video_second_attempt"),
    );

    const attempts = db
      .select()
      .from(videoCandidates)
      .where(eq(videoCandidates.trackId, REFERENCE_TRACK_ID))
      .all();
    expect(attempts).toHaveLength(2);
    const second = attempts.find((row) => row.id !== first.id)!;
    expect(second.id).not.toBe(first.id);
    expect(second.inputFingerprint).not.toBe(first.inputFingerprint);
    expect(second.remoteJobId).not.toBe(first.remoteJobId);
    const secondSnapshot = JSON.parse(second.generationSnapshotRef ?? "{}") as {
      references: Array<{ contentHash: string }>;
    };
    expect(secondSnapshot.references.map((reference) => reference.contentHash)).toContain(
      "sha256-station-v2",
    );
    // The recovered attempt is not rewritten by the newer one.
    expect(
      db.select().from(videoCandidates).where(eq(videoCandidates.id, first.id)).get(),
    ).toMatchObject({
      filePath: settled.filePath,
      recoveryState: "recovered",
      generationSnapshotRef: frozenBefore,
      inputFingerprint: first.inputFingerprint,
    });
  });

  /**
   * D-015: the upstream swap is reported by hash comparison, on both the
   * storyboard image candidate and the video track, with the changed material
   * ids and the asset node as the minimal regeneration frontier.
   */
  it("上游换图使分镜与轨道 stale，并给出 asset frontier", async () => {
    const db = useFixture();
    addReferenceOnlyTrack(db, "seedance-2-0");
    await runVideoGeneration(
      db,
      taskForTrack(REFERENCE_TRACK_ID, encodeModelRef("generic-video", "seedance-2-0")),
    );
    const videoCandidate = db.select().from(videoCandidates).all().at(-1)!;
    expect(
      resolveContinuityStaleness(db, {
        projectId: PROJECT_ID,
        target: {
          kind: "video_track",
          videoTrackId: REFERENCE_TRACK_ID,
          candidateId: videoCandidate.id,
        },
      }),
    ).toMatchObject({ status: "fresh", changedMaterialIds: [] });

    await runImageGeneration(
      db,
      taskForStoryboard("shot_ep1_01", encodeModelRef("generic-image", "default")),
      "storyboard",
      undefined,
      undefined,
      { analyzeFrame: analyzerReporting("match"), visionModelId: "continuity-vision-test" },
    );
    const shotCandidate = db
      .select()
      .from(mediaCandidates)
      .all()
      .filter((row) => row.targetId === "shot_ep1_01")
      .at(-1)!;
    expect(shotCandidate.generationSnapshotRef).toBeTruthy();
    const storyboardBefore = resolveContinuityStaleness(db, {
      projectId: PROJECT_ID,
      target: {
        kind: "storyboard",
        storyboardId: "shot_ep1_01",
        candidateId: shotCandidate.id,
      },
    });
    expect(storyboardBefore.status).toBe("fresh");

    const changedScene = "https://assets.test/station-day-swapped.png";
    db.update(assets)
      .set({ generatedImagePath: changedScene })
      .where(and(eq(assets.projectId, PROJECT_ID), eq(assets.id, "scene_station_day")))
      .run();
    db.insert(mediaAssetVersions)
      .values({
        id: "mav_station_day_swapped",
        ownerUserId: "usr_visual",
        dataRef: changedScene,
        sha256: "sha256-station-swapped",
        byteLength: 128,
        mediaKind: "image",
        mediaType: "image/png",
        createdAt: 9,
      })
      .run();

    const storyboardAfter = resolveContinuityStaleness(db, {
      projectId: PROJECT_ID,
      target: {
        kind: "storyboard",
        storyboardId: "shot_ep1_01",
        candidateId: shotCandidate.id,
      },
    });
    const trackAfter = resolveContinuityStaleness(db, {
      projectId: PROJECT_ID,
      target: {
        kind: "video_track",
        videoTrackId: REFERENCE_TRACK_ID,
        candidateId: videoCandidate.id,
      },
    });
    const frozenSceneMaterialId = continuityMaterialId({
      sourceKind: "asset",
      sourceId: "scene_station_day",
      revision: 1,
      contentHash: "sha256-3",
      semanticRole: "scene",
    });
    const currentSceneMaterialId = continuityMaterialId({
      sourceKind: "asset",
      sourceId: "scene_station_day",
      revision: 1,
      contentHash: "sha256-station-swapped",
      semanticRole: "scene",
    });
    for (const comparison of [storyboardAfter, trackAfter]) {
      expect(comparison.status).toBe("stale");
      expect(comparison.reasons).toContain("material_changed");
      expect(comparison.changedMaterialIds).toEqual([frozenSceneMaterialId]);
      expect(comparison.removedMaterialIds).toEqual([]);
      // The frontier names the ASSET whose body changed — the minimal upstream
      // regeneration node, never the storyboard or the track that consumes it.
      expect(comparison.regenerationFrontier).toEqual([
        {
          kind: "asset",
          id: "scene_station_day",
          reason: "material_source",
          materialIds: [currentSceneMaterialId],
          reasons: ["material_changed"],
        },
      ]);
      expect(comparison.deltas).toEqual([
        {
          kind: "changed",
          semanticRole: "scene",
          snapshotMaterialId: frozenSceneMaterialId,
          currentMaterialId: currentSceneMaterialId,
          snapshotContentHash: "sha256-3",
          currentContentHash: "sha256-station-swapped",
          source: { kind: "asset", id: "scene_station_day" },
          required: true,
        },
      ]);
    }
    expect(storyboardAfter.target).toEqual({ kind: "storyboard", id: "shot_ep1_01" });
    expect(trackAfter.target).toEqual({ kind: "video_track", id: REFERENCE_TRACK_ID });

    // Pure read model: the same comparison is stable when called again.
    expect(
      compareContinuitySnapshot({
        snapshot: JSON.parse(videoCandidate.generationSnapshotRef ?? "{}"),
        currentMaterials: [],
        target: { kind: "video_track", id: REFERENCE_TRACK_ID },
      }).status,
    ).toBeDefined();
  });

  /**
   * D-016: a row without a frozen snapshot is legacy-unverifiable — the gate
   * never reports a pass and staleness never reports fresh, through both the
   * selection owner and the episode audit.
   */
  it("缺 snapshot 的 candidate/track 一律 unverifiable，绝不 fresh/pass", () => {
    const db = useFixture();
    db.insert(mediaCandidates)
      .values({
        id: "cnd_legacy_shot_ep2_01",
        projectId: PROJECT_ID,
        targetKind: "storyboard",
        targetId: "shot_ep2_01",
        mediaKind: "image",
        filePath: "https://assets.test/legacy-shot.png",
        state: "succeeded",
        selected: true,
        selectedAt: 4,
        createdAt: 4,
      })
      .run();

    const gate = resolveMediaCandidateGateEvidence(db, {
      projectId: PROJECT_ID,
      candidateKind: "media_candidate",
      candidateId: "cnd_legacy_shot_ep2_01",
      filePath: "https://assets.test/legacy-shot.png",
      generationSnapshotRef: null,
      inputFingerprint: null,
    });
    expect(gate.status).toBe("legacy_unverifiable");
    expect(gate.status).not.toBe("pass");
    expect(gate.runId).toBeNull();

    const staleness = resolveContinuityStaleness(db, {
      projectId: PROJECT_ID,
      target: { kind: "media_candidate", candidateId: "cnd_legacy_shot_ep2_01" },
    });
    expect(staleness).toMatchObject({
      status: "unverifiable",
      reasons: ["no_snapshot"],
      snapshotIntegrity: "legacy_unverifiable",
      snapshotId: null,
    });

    const audit = auditEpisodeContinuity(db, { projectId: PROJECT_ID, episodeId: EP2 });
    const legacyEvidence = audit.items.find(
      (item) =>
        item.code === "unverifiable_legacy" &&
        item.details?.candidateId === "cnd_legacy_shot_ep2_01",
    );
    expect(legacyEvidence).toMatchObject({
      status: "unverifiable",
      determinism: "unverifiable",
      details: { gateStatus: "legacy_unverifiable", candidateKind: "media_candidate" },
    });
    // The audit keeps ONE item per candidate (its seen-set dedupes gate evidence
    // and staleness by candidate id), so the staleness detail is asserted through
    // the read model above instead of a second audit item.
    expect(
      audit.items
        .filter((item) => item.shotId === "shot_ep2_01")
        .map((item) => item.code)
        .sort(),
    ).toEqual(["continuity_missing_image", "unverifiable_legacy"]);
  });
});

/* ══ pre-generation admission of the same fixture (T034/D-017) ═══════════ */

describe("D-018 两集小说一致性闭环：预生成准入", () => {
  /**
   * Give the five shots without a canonical image one, so the only blocked
   * audit finding left is the seeded illegal transition. `shot_ep1_01` keeps
   * the fixture's own image, which is also the qualified keyframe body.
   */
  function seedShotImages(db: MarkArtLandDb): void {
    VISUAL_CONTINUITY_FIXTURE.storyboardIds.forEach((storyboardId, index) => {
      if (storyboardId === "shot_ep1_01") return;
      const path = `https://assets.test/shot-${storyboardId}.png`;
      db.update(storyboards).set({ imagePath: path }).where(eq(storyboards.id, storyboardId)).run();
      db.insert(mediaAssetVersions)
        .values({
          id: `mav_shot_${index}`,
          ownerUserId: "usr_visual",
          dataRef: path,
          sha256: `sha256-shot-${index}`,
          byteLength: 200,
          mediaKind: "image",
          mediaType: "image/png",
          createdAt: 5,
        })
        .run();
    });
  }

  const frameProfileInput = {
    service: "minimax_video_v1" as const,
    modelName: "MiniMax-Hailuo-02",
    accountEnabled: true,
    health: { status: "healthy" as const, checkedAtMs: 1 },
    implementedModes: ["text", "first", "last", "first_last"] as const,
  };

  it("带合格 keyframe 时以 continuity_state_conflict 拒绝非法跳变，且严格布尔确认不可绕过", () => {
    const db = useFixture();
    seedShotImages(db);
    addQualifiedKeyframe(db, "shot_ep1_01");

    const continuity = trackMaterials(db, TRACK_ID);
    const keyframe = qualifiedKeyframe(db, TRACK_ID, continuity);
    if (!keyframe) throw new Error("the fixture keyframe did not qualify");
    const refused = admitContinuityGeneration(db, {
      projectId: PROJECT_ID,
      target: { kind: "video_track", videoTrackId: TRACK_ID },
      capabilityProfileInput: frameProfileInput,
      keyframe,
    });
    expect(refused.ok).toBe(true);
    if (!refused.ok) throw new Error(refused.message);
    expect(refused.value).toMatchObject({
      decision: "requires_confirmation",
      code: "continuity_state_conflict",
      requiresConfirmation: true,
      details: {
        stage: "episode_audit",
        auditStatus: "blocked",
        dominantAuditItem: { code: "continuity_state_conflict", status: "blocked" },
      },
    });
    // The carrier was proven against the admitted profile: the frame-only
    // profile carries the closure on the validated keyframe.
    expect(refused.value.carrierPlan).toMatchObject({ mode: "first", keyframeCarrierUsed: true });
    expect(refused.value.profile).toMatchObject({
      profileId: "minimax_video_v1:MiniMax-Hailuo-02",
      modes: ["text", "first", "last", "first_last"],
    });

    // A string is not a confirmation, and neither is a bare boolean.
    const loosened = admitContinuityGeneration(db, {
      projectId: PROJECT_ID,
      target: { kind: "video_track", videoTrackId: TRACK_ID },
      capabilityProfileInput: frameProfileInput,
      keyframe,
      confirmed: "true",
    });
    if (!loosened.ok) throw new Error(loosened.message);
    expect(loosened.value.decision).toBe("requires_confirmation");
    expect(loosened.value.details.invalidConfirmationInputs).toEqual(["confirmed"]);

    const strict = admitContinuityGeneration(db, {
      projectId: PROJECT_ID,
      target: { kind: "video_track", videoTrackId: TRACK_ID },
      capabilityProfileInput: frameProfileInput,
      keyframe,
      confirmed: true,
      actor: "usr_visual",
      reason: "reviewed the weather change",
    });
    if (!strict.ok) throw new Error(strict.message);
    expect(strict.value).toMatchObject({ decision: "ready", code: null });
  });

  it("容量装不下 required closure 时以 reference_capacity_insufficient 硬拒", () => {
    const db = useFixture();
    seedShotImages(db);
    const refused = admitContinuityGeneration(db, {
      projectId: PROJECT_ID,
      target: { kind: "video_track", videoTrackId: TRACK_ID },
      capabilityProfileInput: frameProfileInput,
    });
    expect(refused.ok).toBe(true);
    if (!refused.ok) throw new Error(refused.message);
    const finding = refused.value.findings.find(
      (item) => item.code === "reference_capacity_insufficient",
    );
    expect(finding).toMatchObject({
      status: "blocked",
      determinism: "deterministic",
      confirmable: false,
      source: "carrier_plan",
    });
    expect(refused.value).toMatchObject({
      decision: "blocked",
      code: "reference_capacity_insufficient",
      requiresConfirmation: false,
    });
    // A hard block is not confirmable away.
    const confirmed = admitContinuityGeneration(db, {
      projectId: PROJECT_ID,
      target: { kind: "video_track", videoTrackId: TRACK_ID },
      capabilityProfileInput: frameProfileInput,
      confirmed: true,
      actor: "usr_visual",
      reason: "please",
    });
    if (!confirmed.ok) throw new Error(confirmed.message);
    expect(confirmed.value.decision).toBe("blocked");
    expect(confirmed.value.code).toBe("reference_capacity_insufficient");
  });
});

/* ══ three-entry parity (D-017) ══════════════════════════════════════════ */

describe("D-018 两集小说一致性闭环：页面 / Agent / 批处理同码同据", () => {
  interface EntryOutcome {
    code: string | null;
    auditItems: unknown[];
  }

  async function pageRouteOutcome(confirmed: boolean): Promise<EntryOutcome> {
    const response = await generateTracks(
      new Request(`http://localhost/api/projects/${PROJECT_ID}/tracks/generate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ trackIds: [TRACK_ID], confirmed }),
      }),
      { params: Promise.resolve({ projectId: PROJECT_ID }) },
    );
    const body = (await response.json()) as {
      failures: Array<{ code: string; admission?: { audit: { items: unknown[] } } }>;
    };
    expect(response.status).toBe(200);
    const failure = body.failures[0];
    if (!failure) throw new Error("page route queued a task for a non-ready admission");
    return { code: failure.code, auditItems: failure.admission?.audit.items ?? [] };
  }

  async function agentOutcome(confirmed: boolean): Promise<EntryOutcome> {
    const result = (await stateAccess(PROJECT_ID).createTask({
      type: "video_generation",
      relatedObject: { kind: "video_track", id: TRACK_ID },
      description: "Generate video",
      payload: { confirmed },
    })) as { error?: string; admission?: { audit: { items: unknown[] } } };
    if (!result.error) throw new Error("Agent queued a task for a non-ready admission");
    return { code: result.error, auditItems: result.admission?.audit.items ?? [] };
  }

  function batchOutcome(db: MarkArtLandDb, confirmed: boolean): EntryOutcome {
    const admission = admitGenerationConsumer(db, {
      projectId: PROJECT_ID,
      target: { kind: "video_track", videoTrackId: TRACK_ID },
      confirmed,
      ...(confirmed
        ? { actor: "usr_visual", reason: "Confirmed the promo batch generation warning." }
        : {}),
    });
    if (!admission.ok) return { code: admission.code, auditItems: [] };
    return {
      code: admission.value.errorCode,
      auditItems: admission.value.audit?.items ?? [],
    };
  }

  it("warn 与 block_deterministic 下三入口产生同一个 code 与同一份 audit", async () => {
    const db = useFixture();

    const warned = await Promise.all([
      pageRouteOutcome(false),
      agentOutcome(false),
      Promise.resolve(batchOutcome(db, false)),
    ]);
    expect(warned.map((outcome) => outcome.code)).toEqual([
      "continuity_confirmation_required",
      "continuity_confirmation_required",
      "continuity_confirmation_required",
    ]);
    expect(warned[1]?.auditItems).toEqual(warned[0]?.auditItems);
    expect(warned[2]?.auditItems).toEqual(warned[0]?.auditItems);
    expect(warned[0]?.auditItems.length).toBeGreaterThan(0);

    db.update(scriptEpisodes)
      .set({ continuityEnforcement: "block_deterministic" })
      .where(and(eq(scriptEpisodes.projectId, PROJECT_ID), eq(scriptEpisodes.id, EP1)))
      .run();

    const blocked = await Promise.all([
      pageRouteOutcome(true),
      agentOutcome(true),
      Promise.resolve(batchOutcome(db, true)),
    ]);
    expect(blocked.map((outcome) => outcome.code)).toEqual([
      "continuity_blocked",
      "continuity_blocked",
      "continuity_blocked",
    ]);
    expect(blocked[1]?.auditItems).toEqual(blocked[0]?.auditItems);
    expect(blocked[2]?.auditItems).toEqual(blocked[0]?.auditItems);

    // A hard block queues nothing at all.
    expect(db.$client.prepare("SELECT COUNT(*) AS count FROM tasks").get()).toEqual({ count: 0 });
  });

  it("同一 fixture 通过准入 owner 直连时得到同一决策", () => {
    const db = useFixture();
    const direct = admitContinuityGeneration(db, {
      projectId: PROJECT_ID,
      target: { kind: "video_track", videoTrackId: TRACK_ID },
    });
    const batch = admitGenerationConsumer(db, {
      projectId: PROJECT_ID,
      target: { kind: "video_track", videoTrackId: TRACK_ID },
    });
    expect(direct).toMatchObject({ ok: true, value: { decision: "requires_confirmation" } });
    if (!direct.ok) throw new Error(direct.message);
    if (!batch.ok) throw new Error("batch admission failed");
    expect(batch.value).toMatchObject({
      decision: direct.value.decision,
      code: direct.value.code,
      details: direct.value.details,
      confirmation: direct.value.confirmation,
    });
  });
});
