/**
 * 小说到连续剧的视觉一致性红合同：真实解析链（连续性编译 → 载体规划 → 编译请求 → 厂商 body）
 * 的端到端断言。
 *
 * 守护的契约：分镜带的场景/人物/道具引用必须到达图片与视频请求；只有通用引用的轨道走 reference 载体、
 * 保留语义职责且不占帧槽；有合格关键帧时只占首帧槽、不带参考图（H3 的帧与参考图互斥）；关键帧资格只从
 * `deliveryGateRuns` 的门结果读。fixture 形状（两集六镜头两人物两场景两道具）由最后一个用例锁定。
 * fixture 说明：厂商传输与存储都被 mock，`runVendorVideoJob` 捕获实际发出的 body。
 * 来源：docs/designs/2026-09-21-小说到连续剧视觉一致性闭环.md（D-008、D-009、D-011、D-013）。
 */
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

/** 本合同里每条轨道都取自这三个第 1 集镜头。 */
const TRACK_STORYBOARD_IDS = VISUAL_CONTINUITY_FIXTURE.storyboardIds.slice(0, 3);
/** 第二条轨道，用同样的镜头，但没有任何显式帧链接。 */
const REFERENCE_ONLY_TRACK_ID = "track_ep1_reference_only";

/**
 * owner 的 Hailuo 连接，字段形状与 `provider_configs` 里存的一致：`baseUrl` 与 `apiKey` 放在
 * `inputValues`，厂商传输层就从这里读（`packages/providers/src/vendorVideo.ts` 的 `resolve`），
 * `providerBaseUrl` 也在这里查。连接不是手搭的，由下面的生产 resolver 解析。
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
 * 设计要求的 H3 云端契约（生产准入 resolver，`packages/providers/src/productionProfiles.ts`）：
 * FL2VA 的首/尾帧与 Ref2VA 的参考图都声明了，`exclusiveModePairs` 让两者互斥——最多 9 张图。
 * `workers.ts` 自己的 `videoCapabilityProfile` 是模块私有的，所以这里走生产 profile resolver 取契约，
 * 不手写一份。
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
 * 用同样三个镜头、但没有 `video_track_references` 帧链接的轨道：它的 manifest 只带通用必需引用
 * （场景 + 人物 + 道具，没有首/尾帧素材），因此载体规划必须走 reference 载体。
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

/** 帧载体所需的、已选中且通过视觉门的分镜候选。 */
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
 * 载体规划之前，调用方要做的关键帧资格审查（`workers.ts` 的 `qualifiedTrackKeyframe`）：
 * manifest 里有首帧素材、轨道有显式的首帧分镜链接、该分镜有选中且成功的候选、并且有通过的视觉门。
 * 结论从 gate run 读，因此没有真实门证据的 fixture 根本到不了帧载体。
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
 * 一条轨道镜头的生产组合：编译连续性素材、按准入的 profile 与合格关键帧规划载体、再编译冻结请求
 * （D-009、D-011、D-013）。fixture 轨道既没声明分辨率也没声明画幅，因此取 profile 的第一个分辨率与
 * H3 profile 的 16:9，与 `runVideoGeneration` 的推导一致。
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
 * 生产在编译请求旁边一起传的 intent（`workers.ts` 的 `selectedVideoIntent`）。走编译分支时
 * `dispatchJob` 只从编译输入推导厂商 body，因此这个参数与生产构造的投影一致，不是被断言 body 的来源。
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

/** 厂商传输层实际收到的视频参数。 */
function capturedVendorParams(): VideoJobParams {
  if (vendorCapture.params === null) {
    throw new Error("the vendor transport received no video params");
  }
  return vendorCapture.params;
}

/** 序列化后 H3 body 里的图片槽位，按线上顺序。 */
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
   * 完整链接的分镜带有的场景与道具引用，必须同时经规范投影和遗留的 `IntentMaterial` 边界到达分镜图片
   * 请求。规范解析保留 `scene`/`prop`；遗留投影会报告把它们映射成 `identity_ref`，而不是丢掉。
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

    // 命中解析的是规范路径：manifest 保留场景与道具各自的语义角色，每个必需图片素材都带不可变
    // content hash（没有 hash 的 fixture 素材会以 `reference_unavailable` 失败关闭）。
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
   * reference 载体（D-008、D-009）。闭包只有通用引用的轨道，会把每个必需主体按 manifest 顺序
   * （场景 → 人物 → 道具）作为参考图发出并保留语义职责，完全不占帧槽位。遗留派发会把最后一个素材塞进
   * `lastFrame`；本用例要验的就是「每个必需素材都走参考槽、`lastFrame` 保持 undefined」。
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

    // 用例前提：这个闭包完全不含帧素材。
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
    // 每个必需的引用素材确实都走了参考槽。
    expect(params.referenceImages?.map((reference) => reference.url).sort()).toEqual(
      [...requiredLocations].sort(),
    );
    expect(params.firstFrame).toBeUndefined();
    // 通用引用不会被伪装成尾帧。
    expect(params.lastFrame).toBeUndefined();
    // 序列化后的 H3 body 带同样的槽位与职责。
    expect(imageSlots(buildHailuoV2Body(params))).toEqual(expectedReferences);
  });

  /**
   * 帧载体（D-009 FL2VA / MiniMax H3）。当通过视觉门的分镜关键帧覆盖全部必需主体时，请求只占帧槽位：
   * 模式 `first`、首帧放分镜图、不带任何通用参考图，互斥在这个方向也成立——H3 传输层拒绝帧输入与
   * 参考图同时出现。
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
    // 帧槽旁边不带任何通用参考图。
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
