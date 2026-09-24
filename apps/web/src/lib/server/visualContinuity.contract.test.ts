import {
  type MarkArtLandDb,
  deliveryGateRuns,
  mediaCandidates,
  providerConfigs,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import {
  type CompiledRequest,
  type ContinuityCarrierPlan,
  type ContinuityKeyframeCandidate,
  type VideoJobParams,
  buildHailuoV2Body,
  compileProductionRequest,
  planContinuityCarriers,
  resolveCapabilityProfile,
} from "@markartland/providers";
import {
  type CapabilityProfile,
  type GenerationIntent,
  GenerationIntentSchema,
  type MaterialManifest,
} from "@markartland/shared";
import { and, asc, desc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  VISUAL_CONTINUITY_FIXTURE,
  createVisualContinuityNovelFixture,
} from "./__fixtures__/visualContinuityNovel";

const vendorCapture = vi.hoisted(() => ({ params: null as VideoJobParams | null }));

vi.mock("@markartland/providers", async () => {
  const actual =
    await vi.importActual<typeof import("@markartland/providers")>("@markartland/providers");
  return {
    ...actual,
    runVendorVideoJob: vi.fn(async (...args: unknown[]) => {
      vendorCapture.params = args[3] as VideoJobParams;
      return "https://result.test/visual-continuity.mp4";
    }),
  };
});

vi.mock("./storage", async () => {
  const actual = await vi.importActual<typeof import("./storage")>("./storage");
  return {
    ...actual,
    storeRemoteAsset: vi.fn(async (_db: unknown, value: string) => value),
  };
});

import {
  type CompiledContinuityMaterials,
  compileContinuityMaterials,
} from "./continuityMaterialCompiler";
import {
  type LegacyIntentProjectionDiagnostic,
  resolveStoryboardContinuityMaterial,
  resolveVideoTrackContinuityMaterial,
} from "./continuityResolver";
import {
  compileImageGenerationIntent,
  compileImageGenerationRequest,
} from "./promptInjectionPolicy";
import { type ResolvedJobProvider, dispatchJob, resolveJobProvider } from "./workers";

/** The three episode-1 shots every track in this contract is cut from. */
const TRACK_STORYBOARD_IDS = VISUAL_CONTINUITY_FIXTURE.storyboardIds.slice(0, 3);
/** A second track over the same shots, without any explicit frame link. */
const REFERENCE_ONLY_TRACK_ID = "track_ep1_reference_only";

/**
 * The owner's Hailuo connection exactly as `provider_configs` stores it:
 * `baseUrl` and `apiKey` live in `inputValues`, which is where the vendor
 * transport reads them (`packages/providers/src/vendorVideo.ts` `resolve`) and
 * where `providerBaseUrl` looks them up. Nothing here is hand-assembled: the
 * connection is resolved by the production resolver below.
 */
function addHailuoConnection(db: MarkArtLandDb): void {
  db.insert(providerConfigs)
    .values({
      id: "pcf_visual_h3",
      providerId: "hailuo-minimax",
      userId: "usr_visual",
      enabled: true,
      inputValues: { apiKey: "fixture-only", baseUrl: "https://api.minimaxi.com" },
      enabledModels: [],
    })
    .run();
}

function resolvedHailuoVideo(db: MarkArtLandDb): ResolvedJobProvider {
  return resolveJobProvider(db, VISUAL_CONTINUITY_FIXTURE.projectId, "video", "MiniMax-H3");
}

/**
 * The H3 cloud contract the design enforces (production admission resolver,
 * `packages/providers/src/productionProfiles.ts`): FL2VA first/last frames and
 * Ref2VA references are both declared, and `exclusiveModePairs` makes them
 * mutually exclusive — at most 9 images. `workers.ts`'s own
 * `videoCapabilityProfile` is module-private, so the contract is admitted here
 * through the production profile resolver instead of being hand-built.
 */
function h3Profile(): CapabilityProfile {
  const admitted = resolveCapabilityProfile({
    service: "minimax_h3_v2",
    modelName: "MiniMax-H3",
    accountEnabled: true,
    health: { status: "healthy", checkedAtMs: 1 },
    implementedModes: ["text", "first", "last", "first_last", "reference"],
  });
  if (admitted.status !== "available" || admitted.profile === null) {
    throw new Error(
      `fixture H3 capability profile is not admitted: ${admitted.gaps
        .map((gap) => gap.code)
        .join(",")}`,
    );
  }
  return admitted.profile;
}

/**
 * A track over the same three shots with no `video_track_references` frame
 * link: its manifest carries the generic required references only
 * (scene + characters + prop, no first/last-frame material), so the carrier
 * planner must ride the reference carrier.
 */
function addReferenceOnlyTrack(db: MarkArtLandDb): void {
  db.insert(videoTracks)
    .values({
      id: REFERENCE_ONLY_TRACK_ID,
      projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
      scriptEpisodeId: "ep_visual_1",
      order: 1,
      prompt: "林砚与乔在旧站台寻找黄铜钥匙",
      durationSec: 6,
      model: "MiniMax-H3",
      createdAt: 2,
      updatedAt: 2,
    })
    .run();
  db.insert(videoTrackStoryboards)
    .values(
      TRACK_STORYBOARD_IDS.map((storyboardId, order) => ({
        id: `vts_reference_only_${order}`,
        projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
        videoTrackId: REFERENCE_ONLY_TRACK_ID,
        storyboardId,
        order,
      })),
    )
    .run();
}

/** The selected, gate-passed storyboard candidate a frame carrier needs. */
function addPassedKeyframeGate(db: MarkArtLandDb, storyboardId: string): void {
  db.insert(mediaCandidates)
    .values({
      id: `cnd_${storyboardId}`,
      projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
      targetKind: "storyboard",
      targetId: storyboardId,
      mediaKind: "image",
      filePath: VISUAL_CONTINUITY_FIXTURE.images.shotEp1_01,
      state: "succeeded",
      selected: true,
      createdAt: 1,
      selectedAt: 1,
    })
    .run();
  db.insert(deliveryGateRuns)
    .values({
      id: `gate_${storyboardId}`,
      projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
      candidateKind: "media_candidate",
      candidateId: `cnd_${storyboardId}`,
      policyVersion: "continuity-v1",
      sourceFingerprint: "frame-body-and-snapshot",
      status: "pass",
      createdAt: 1,
      updatedAt: 1,
      completedAt: 1,
    })
    .run();
}

function compileTrackContinuity(db: MarkArtLandDb, trackId: string): CompiledContinuityMaterials {
  const continuity = compileContinuityMaterials(db, {
    projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
    target: { kind: "video_track", id: trackId },
  });
  if (!continuity.ok) throw new Error(`${continuity.code}:${continuity.message}`);
  return continuity.value;
}

/**
 * The caller-side keyframe qualification production performs before the
 * planner sees a carrier (`workers.ts` `qualifiedTrackKeyframe`): the manifest's
 * first-frame material, the track's explicit first-frame storyboard link, that
 * storyboard's selected succeeded candidate and its pass gate. The verdict is
 * READ from the gate run, so a fixture without real gate evidence cannot reach
 * the frame carrier at all.
 */
function qualifiedKeyframe(
  db: MarkArtLandDb,
  trackId: string,
  continuity: CompiledContinuityMaterials,
): ContinuityKeyframeCandidate | undefined {
  const frame = continuity.manifest.materials.find(
    (material) => material.semanticRole === "first_frame",
  );
  if (!frame?.contentHash) return undefined;
  const location = continuity.locations[frame.materialId];
  if (!location) return undefined;
  const trackRef = db
    .select({ storyboardId: videoTrackReferences.sourceId })
    .from(videoTrackReferences)
    .where(
      and(
        eq(videoTrackReferences.projectId, VISUAL_CONTINUITY_FIXTURE.projectId),
        eq(videoTrackReferences.videoTrackId, trackId),
        eq(videoTrackReferences.sourceKind, "storyboard_image"),
        eq(videoTrackReferences.role, "first_frame"),
      ),
    )
    .orderBy(asc(videoTrackReferences.order))
    .get();
  if (!trackRef) return undefined;
  const candidate = db
    .select({ id: mediaCandidates.id })
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, VISUAL_CONTINUITY_FIXTURE.projectId),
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
        eq(deliveryGateRuns.projectId, VISUAL_CONTINUITY_FIXTURE.projectId),
        eq(deliveryGateRuns.candidateKind, "media_candidate"),
        eq(deliveryGateRuns.candidateId, candidate.id),
        eq(deliveryGateRuns.status, "pass"),
      ),
    )
    .orderBy(desc(deliveryGateRuns.updatedAt))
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

interface CompiledTrackRequest {
  compiled: CompiledRequest;
  plan: ContinuityCarrierPlan;
  manifest: MaterialManifest;
  locations: Record<string, string>;
}

/**
 * The production composition for one track shot: compile the continuity
 * materials, plan the carrier against the admitted profile and the qualified
 * keyframe, then compile the frozen request (D-009/D-011/D-013). The fixture
 * track declares neither resolution nor aspect ratio, so the profile's first
 * resolution and the H3 profile's 16:9 apply, exactly as `runVideoGeneration`
 * derives them.
 */
function compileTrackRequest(
  db: MarkArtLandDb,
  trackId: string,
  input: {
    profile: CapabilityProfile;
    continuity: CompiledContinuityMaterials;
    keyframe: ContinuityKeyframeCandidate | undefined;
  },
): CompiledTrackRequest {
  const plan = planContinuityCarriers({
    manifest: input.continuity.manifest,
    profile: input.profile,
    ...(input.keyframe ? { keyframe: input.keyframe } : {}),
  });
  if (!plan.ok) throw new Error(`${plan.code}:${plan.message}`);
  const track = db.select().from(videoTracks).where(eq(videoTracks.id, trackId)).get();
  const compiled = compileProductionRequest({
    planRef: { planId: input.continuity.manifest.manifestId, revision: 0 },
    groupId: `${trackId}:shot:0`,
    manifest: input.continuity.manifest,
    profile: input.profile,
    slice: input.continuity.slice,
    carrierPlan: plan.value,
    options: {
      targetDurationMs: Math.round((track?.durationSec ?? 6) * 1000),
      resolution: input.profile.constraints.resolutions[0],
      aspectRatio: "16:9",
      generateAudio: true,
    },
  });
  if (!compiled.ok) throw new Error(`${compiled.code}:${compiled.message}`);
  return {
    compiled: compiled.value,
    plan: plan.value,
    manifest: input.continuity.manifest,
    locations: input.continuity.locations,
  };
}

/**
 * The intent production passes beside the compiled request
 * (`workers.ts` `selectedVideoIntent`). On the compiled branch `dispatchJob`
 * derives the vendor body only from the compiled input, so this argument is the
 * same projection production builds — never the source of the asserted body.
 */
function projectedIntent(request: CompiledTrackRequest): GenerationIntent {
  const material = request.compiled.references.flatMap(
    (reference): GenerationIntent["material"] => {
      const value = request.locations[reference.materialId];
      if (!value) return [];
      if (reference.providerRole === "first_frame" || reference.providerRole === "last_frame") {
        return [{ role: reference.providerRole, value }];
      }
      if (reference.providerRole !== "reference_image") return [];
      return [
        { role: "identity_ref", value, label: `${reference.semanticRole}:${reference.materialId}` },
      ];
    },
  );
  return GenerationIntentSchema.parse({
    modality: "video",
    content: {
      text: request.compiled.prompt,
      ...(request.compiled.negative ? { negative: request.compiled.negative } : {}),
    },
    material,
    durationSec: request.compiled.snapshot.parameters.providerDurationSec,
    aspect: request.compiled.snapshot.parameters.aspectRatio ?? undefined,
    resolution: request.compiled.snapshot.parameters.resolution ?? undefined,
  });
}

function dispatchCompiledTrack(
  db: MarkArtLandDb,
  resolved: ResolvedJobProvider,
  profile: CapabilityProfile,
  request: CompiledTrackRequest,
): Promise<string> {
  return dispatchJob(db, resolved, "video", projectedIntent(request), undefined, undefined, {
    compiled: request.compiled,
    profile,
    materialLocations: request.locations,
  });
}

/** The video params the vendor transport actually received. */
function capturedVendorParams(): VideoJobParams {
  if (vendorCapture.params === null) {
    throw new Error("the vendor transport received no video params");
  }
  return vendorCapture.params;
}

/** The image slots of the serialized H3 body, in wire order. */
function imageSlots(body: Record<string, unknown>): { url: string; role: string }[] {
  const content = Array.isArray(body.content) ? body.content : [];
  return content.flatMap((entry) => {
    const slot = entry as { type?: string; role?: string; image_url?: { url?: string } };
    if (slot.type !== "image_url" || typeof slot.image_url?.url !== "string") return [];
    return [{ url: slot.image_url.url, role: slot.role ?? "" }];
  });
}

describe("小说到连续剧视觉一致性红合同", () => {
  beforeEach(() => {
    vendorCapture.params = null;
  });

  /**
   * The scene and prop references a fully linked storyboard carries must reach
   * the storyboard image request, through both the canonical projection and the
   * legacy `IntentMaterial` boundary. The canonical resolution keeps
   * `scene`/`prop`; the legacy projection reports that it maps them onto
   * `identity_ref` instead of dropping them.
   */
  it("保留分镜中的场景、有效人物变体和道具引用", () => {
    const db = createVisualContinuityNovelFixture({ withMediaHashes: true });
    const projectionDiagnostics: LegacyIntentProjectionDiagnostic[] = [];
    const material = resolveStoryboardContinuityMaterial(
      db,
      {
        projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
        storyboardId: "shot_ep1_01",
      },
      projectionDiagnostics,
    );

    expect(material.map((item) => item.value)).toEqual([
      VISUAL_CONTINUITY_FIXTURE.images.stationDay,
      VISUAL_CONTINUITY_FIXTURE.images.linRaincoat,
      VISUAL_CONTINUITY_FIXTURE.images.qiao,
      VISUAL_CONTINUITY_FIXTURE.images.brassKey,
    ]);
    expect(projectionDiagnostics).toEqual([
      expect.objectContaining({ code: "semantic_role_projected", semanticRole: "scene" }),
      expect.objectContaining({ code: "semantic_role_projected", semanticRole: "prop" }),
    ]);

    const intent = compileImageGenerationIntent(db, {
      projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
      targetKind: "storyboard",
      targetId: "shot_ep1_01",
    });
    expect(intent.material.map((item) => item.value)).toEqual(material.map((item) => item.value));

    // The canonical path is the one that resolved: the manifest keeps scene and
    // prop as their own semantic roles, and every required image body carries
    // its immutable content hash (an unhashed fixture body fails closed as
    // `reference_unavailable` instead).
    const request = compileImageGenerationRequest(db, {
      projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
      targetKind: "storyboard",
      targetId: "shot_ep1_01",
    });
    expect(request.continuity?.manifest.materials.map((item) => item.semanticRole)).toEqual([
      "scene",
      "identity",
      "identity",
      "prop",
    ]);
    expect(
      request.continuity?.manifest.materials.every(
        (item) => item.required && typeof item.contentHash === "string",
      ),
    ).toBe(true);
  });

  /**
   * The reference carrier (D-008/D-009). A track whose closure is generic
   * references only sends every required subject as a reference image in
   * manifest order (scene → characters → prop) with its semantic duty
   * preserved, and rides no frame slot at all. The legacy dispatch instead put
   * the last material into `lastFrame`; `lastFrame` staying undefined while
   * every required body rides a reference slot is the point of this case.
   */
  it("把身份、场景和道具作为 referenceImages 实发而不是伪装成尾帧", async () => {
    const db = createVisualContinuityNovelFixture({ withMediaHashes: true });
    addHailuoConnection(db);
    addReferenceOnlyTrack(db);
    const resolved = resolvedHailuoVideo(db);
    const profile = h3Profile();
    const continuity = compileTrackContinuity(db, REFERENCE_ONLY_TRACK_ID);
    const request = compileTrackRequest(db, REFERENCE_ONLY_TRACK_ID, {
      profile,
      continuity,
      keyframe: qualifiedKeyframe(db, REFERENCE_ONLY_TRACK_ID, continuity),
    });

    // The premise of the case: this closure carries no frame material at all.
    expect(
      request.manifest.materials.every(
        (material) =>
          material.semanticRole !== "first_frame" && material.semanticRole !== "last_frame",
      ),
    ).toBe(true);
    expect(request.plan.mode).toBe("reference");
    expect(request.plan.keyframeCarrierUsed).toBe(false);

    const expectedReferences = [
      { url: VISUAL_CONTINUITY_FIXTURE.images.stationDay, role: "scene" },
      { url: VISUAL_CONTINUITY_FIXTURE.images.linRaincoat, role: "identity" },
      { url: VISUAL_CONTINUITY_FIXTURE.images.qiao, role: "identity" },
      { url: VISUAL_CONTINUITY_FIXTURE.images.brassKey, role: "prop" },
    ];
    const requiredLocations = request.manifest.materials.flatMap((material) => {
      if (!material.required || material.modality !== "image") return [];
      const location = request.locations[material.materialId];
      return location ? [location] : [];
    });

    await dispatchCompiledTrack(db, resolved, profile, request);

    const params = capturedVendorParams();
    expect(params.mode).toBe("reference");
    expect(params.referenceImages).toEqual(expectedReferences);
    // Every required reference body really rode a reference slot.
    expect(params.referenceImages?.map((reference) => reference.url).sort()).toEqual(
      [...requiredLocations].sort(),
    );
    expect(params.firstFrame).toBeUndefined();
    // A generic reference is never disguised as the tail frame.
    expect(params.lastFrame).toBeUndefined();
    // The serialized H3 body carries the same slots with the same duties.
    expect(imageSlots(buildHailuoV2Body(params))).toEqual(expectedReferences);
  });

  /**
   * The frame carrier (D-009 FL2VA / MiniMax H3). When a gate-passed storyboard
   * keyframe covers every required subject, the request rides the frame slot
   * alone: mode `first`, the storyboard body in the first frame and no generic
   * reference media, so the mutual exclusion holds in this direction too — the
   * H3 transport rejects frame inputs combined with reference images.
   */
  it("合格关键帧载体只占首帧槽，不再附带 generic referenceImages", async () => {
    const db = createVisualContinuityNovelFixture({ withMediaHashes: true });
    addHailuoConnection(db);
    addPassedKeyframeGate(db, "shot_ep1_01");
    const resolved = resolvedHailuoVideo(db);
    const profile = h3Profile();
    const continuity = compileTrackContinuity(db, VISUAL_CONTINUITY_FIXTURE.trackId);
    const keyframe = qualifiedKeyframe(db, VISUAL_CONTINUITY_FIXTURE.trackId, continuity);
    if (!keyframe) {
      throw new Error("the fixture keyframe did not qualify: gate or candidate row is missing");
    }

    const requiredSubjects = [
      ...new Set(
        continuity.manifest.materials
          .filter((material) => material.required && material.modality !== "text")
          .flatMap((material) => material.subjectIds),
      ),
    ];
    expect(requiredSubjects.length).toBeGreaterThan(0);
    expect(requiredSubjects.every((subjectId) => keyframe.subjectIds.includes(subjectId))).toBe(
      true,
    );
    expect(keyframe.imagePath).toBe(VISUAL_CONTINUITY_FIXTURE.images.shotEp1_01);

    const request = compileTrackRequest(db, VISUAL_CONTINUITY_FIXTURE.trackId, {
      profile,
      continuity,
      keyframe,
    });
    expect(request.plan.mode).toBe("first");
    expect(request.plan.keyframeCarrierUsed).toBe(true);
    expect(request.plan.dischargedByKeyframe.length).toBeGreaterThan(0);
    expect(request.compiled.references.map((reference) => reference.providerRole)).toEqual([
      "first_frame",
    ]);

    await dispatchCompiledTrack(db, resolved, profile, request);

    const params = capturedVendorParams();
    expect(params.mode).toBe("first");
    expect(params.firstFrame).toBe(VISUAL_CONTINUITY_FIXTURE.images.shotEp1_01);
    expect(params.lastFrame).toBeUndefined();
    // No generic reference rides beside the frame slot.
    expect(params.referenceImages).toBeUndefined();
    expect(imageSlots(buildHailuoV2Body(params))).toEqual([
      { url: VISUAL_CONTINUITY_FIXTURE.images.shotEp1_01, role: "first_frame" },
    ]);
  });

  it("fixture 固定为两集、六镜头、两人物、两场景和两道具", () => {
    const db = createVisualContinuityNovelFixture();
    expect(VISUAL_CONTINUITY_FIXTURE.episodeIds).toHaveLength(2);
    expect(VISUAL_CONTINUITY_FIXTURE.storyboardIds).toHaveLength(6);
    expect(VISUAL_CONTINUITY_FIXTURE.characterIds).toHaveLength(2);
    expect(VISUAL_CONTINUITY_FIXTURE.sceneIds).toHaveLength(2);
    expect(VISUAL_CONTINUITY_FIXTURE.propIds).toHaveLength(2);

    const trackMaterial = resolveVideoTrackContinuityMaterial(db, {
      projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
      videoTrackId: VISUAL_CONTINUITY_FIXTURE.trackId,
    });
    expect(trackMaterial.some((item) => item.role === "first_frame")).toBe(true);
  });
});
