import type {
  CapabilityProfile,
  GenerationMode,
  MaterialSemanticRole,
  SnapshotReference,
} from "@markartland/shared";
import { describe, expect, it } from "vitest";
import type { CompiledRequest } from "../productionPromptCompiler.js";
import {
  VendorRequestError,
  type VendorVideoTransport,
  buildHailuoV2Body,
  buildSeedanceBody,
  buildViduRequest,
  buildWanBody,
  mapCompiledVideoRequestToParams,
} from "../vendorVideo.js";

function profile(
  overrides: Partial<CapabilityProfile> & Pick<CapabilityProfile, "modelId" | "service" | "modes">,
): CapabilityProfile {
  return {
    profileId: `profile:${overrides.modelId}`,
    profileVersion: 3,
    provider: "test",
    promptStage: "creative_instruction",
    exclusiveModePairs: [],
    accountEnabled: true,
    health: { status: "healthy", checkedAtMs: 1 },
    constraints: {
      minDurationMs: 1000,
      maxDurationMs: 30_000,
      maxImages: 30,
      maxVideos: 10,
      maxAudios: 10,
      maxTotalReferences: 50,
      audio: "optional",
      resolutions: ["720p", "768P"],
      aspectRatios: ["16:9"],
    },
    ...overrides,
  };
}

function reference(
  materialId: string,
  order: number,
  semanticRole: MaterialSemanticRole,
  providerRole?: string,
): SnapshotReference {
  return {
    materialId,
    contentHash: `sha-${materialId}`,
    semanticRole,
    ...(providerRole ? { providerRole } : {}),
    order,
  };
}

function compiled(
  activeProfile: CapabilityProfile,
  mode: GenerationMode,
  references: SnapshotReference[],
  keyframeCarrier: CompiledRequest["continuity"]["keyframeCarrier"] = null,
): CompiledRequest {
  return {
    body: {},
    prompt: "hero crosses the rain-lit rooftop",
    negative: "identity drift",
    mode,
    references,
    continuity: {
      source: "carrier_plan",
      mode,
      keyframeCarrierUsed: keyframeCarrier !== null,
      coverage: {},
      requiredSubjects: [],
      dischargedByKeyframe: [],
      keyframeCarrier,
    },
    preservedConstraints: [],
    optionalReductions: [],
    snapshot: {
      snapshotId: "snapshot-1",
      mode,
      planRef: { planId: "plan-1", revision: 1 },
      groupId: "group-1",
      profileRef: {
        profileId: activeProfile.profileId,
        profileVersion: activeProfile.profileVersion,
      },
      adapter: "productionPromptCompiler@1.0.0",
      prompt: {
        stage: activeProfile.promptStage,
        final: "hero crosses the rain-lit rooftop",
        negative: "identity drift",
      },
      parameters: {
        targetDurationMs: 5000,
        providerDurationSec: 5,
        resolution: "720p",
        aspectRatio: "16:9",
        seed: null,
        generateAudio: false,
        frameCount: null,
      },
      references,
      canonicalHash: "stable-frozen",
    },
  };
}

const runtime = {
  durationSec: 5,
  resolution: "720p",
  aspect: "16:9",
  generateAudio: false,
};

function map(
  transport: VendorVideoTransport,
  activeProfile: CapabilityProfile,
  request: CompiledRequest,
  materialLocations: Record<string, string>,
) {
  return mapCompiledVideoRequestToParams({
    transport,
    profile: activeProfile,
    compiled: request,
    materialLocations,
    params: runtime,
  });
}

describe("compiled continuity references -> vendor video transport", () => {
  it("preserves MiniMax H3 identity/scene/prop duties and compiler order", () => {
    const activeProfile = profile({
      modelId: "MiniMax-H3",
      service: "minimax_h3_v2",
      modes: ["ref2va"],
      constraints: {
        ...profile({ modelId: "base", service: "base", modes: ["text"] }).constraints,
        maxImages: 9,
        maxVideos: 3,
        maxAudios: 3,
        maxTotalReferences: 12,
      },
    });
    const request = compiled(activeProfile, "ref2va", [
      reference("prop", 30, "prop", "reference_image"),
      reference("identity", 10, "identity", "reference_image"),
      reference("scene", 20, "scene", "reference_image"),
    ]);
    const params = map("minimax_video", activeProfile, request, {
      identity: "https://media/identity.png",
      scene: "https://media/scene.png",
      prop: "https://media/prop.png",
    });

    expect(params.mode).toBe("ref2va");
    expect(params.firstFrame).toBeUndefined();
    expect(params.lastFrame).toBeUndefined();
    expect(params.referenceImages).toEqual([
      { url: "https://media/identity.png", role: "identity" },
      { url: "https://media/scene.png", role: "scene" },
      { url: "https://media/prop.png", role: "prop" },
    ]);
    expect(buildHailuoV2Body(params)).toMatchObject({
      model: "MiniMax-H3",
      content: [
        { type: "text", text: request.prompt },
        {
          type: "image_url",
          image_url: { url: "https://media/identity.png" },
          role: "identity",
        },
        {
          type: "image_url",
          image_url: { url: "https://media/scene.png" },
          role: "scene",
        },
        {
          type: "image_url",
          image_url: { url: "https://media/prop.png" },
          role: "prop",
        },
      ],
    });
  });

  it("maps Seedance image/video/audio references by providerRole only", () => {
    const activeProfile = profile({
      modelId: "doubao-seedance-2-5-260628",
      service: "volcengine_ark",
      modes: ["reference"],
    });
    const request = compiled(activeProfile, "reference", [
      reference("voice", 4, "voice", "reference_audio"),
      reference("hero", 1, "identity", "reference_image"),
      reference("motion", 3, "motion_reference", "reference_video"),
      reference("rooftop", 2, "scene", "reference_image"),
    ]);
    const params = map("seedance_ark", activeProfile, request, {
      hero: "hero.png",
      rooftop: "rooftop.png",
      motion: "motion.mp4",
      voice: "voice.wav",
    });

    expect(buildSeedanceBody(params).content).toEqual([
      { type: "text", text: request.prompt },
      { type: "image_url", image_url: { url: "hero.png" }, role: "identity" },
      { type: "image_url", image_url: { url: "rooftop.png" }, role: "scene" },
      { type: "video_url", video_url: { url: "motion.mp4" }, role: "motion_reference" },
      { type: "audio_url", audio_url: { url: "voice.wav" }, role: "voice" },
    ]);
  });

  it("uses an admitted keyframe path for Vidu first-frame mode", () => {
    const activeProfile = profile({
      modelId: "viduq3-pro",
      service: "vidu_ent_v2",
      modes: ["first"],
      constraints: {
        ...profile({ modelId: "base", service: "base", modes: ["text"] }).constraints,
        maxImages: 1,
        maxVideos: 0,
        maxAudios: 0,
        maxTotalReferences: 1,
      },
    });
    const request = compiled(
      activeProfile,
      "first",
      [reference("storyboard-7", 0, "first_frame", "first_frame")],
      {
        storyboardId: "storyboard-7",
        role: "first_frame",
        contentHash: "sha-storyboard-7",
        imagePath: "C:\\frames\\storyboard-7.png",
        subjectIds: ["hero"],
      },
    );
    const params = map("vidu_video", activeProfile, request, {});

    expect(params.firstFrame).toBe("C:\\frames\\storyboard-7.png");
    expect(params.referenceImages).toBeUndefined();
    expect(buildViduRequest(params)).toMatchObject({
      path: "/img2video",
      body: { images: ["C:\\frames\\storyboard-7.png"] },
    });
  });

  it("maps Wan first_last frames without positional inference", () => {
    const activeProfile = profile({
      modelId: "wan2.2-i2v-plus",
      service: "dashscope_video",
      modes: ["first_last"],
      constraints: {
        ...profile({ modelId: "base", service: "base", modes: ["text"] }).constraints,
        maxImages: 2,
        maxVideos: 0,
        maxAudios: 0,
        maxTotalReferences: 2,
      },
    });
    const request = compiled(activeProfile, "first_last", [
      reference("end", 99, "last_frame", "last_frame"),
      reference("start", 1, "first_frame", "first_frame"),
    ]);
    const params = map("dashscope_video", activeProfile, request, {
      start: "start.png",
      end: "end.png",
    });
    expect(params).toMatchObject({ firstFrame: "start.png", lastFrame: "end.png" });
    expect(buildWanBody(params).input).toMatchObject({
      first_frame_url: "start.png",
      last_frame_url: "end.png",
    });
  });

  it("never turns a trailing identity reference into lastFrame", () => {
    const activeProfile = profile({
      modelId: "doubao-seedance-2-5-260628",
      service: "volcengine_ark",
      modes: ["reference"],
    });
    const params = map(
      "seedance_ark",
      activeProfile,
      compiled(activeProfile, "reference", [
        reference("scene", 1, "scene", "reference_image"),
        reference("identity", 999, "identity", "reference_image"),
      ]),
      { scene: "scene.png", identity: "identity.png" },
    );
    expect(params.lastFrame).toBeUndefined();
    expect(params.referenceImages?.at(-1)).toEqual({ url: "identity.png", role: "identity" });
  });

  it("fails closed for mixed modes, missing bodies and profile capacity", () => {
    const activeProfile = profile({
      modelId: "doubao-seedance-2-5-260628",
      service: "volcengine_ark",
      modes: ["reference"],
      constraints: {
        ...profile({ modelId: "base", service: "base", modes: ["text"] }).constraints,
        maxImages: 2,
        maxTotalReferences: 2,
      },
    });
    const mixed = compiled(activeProfile, "reference", [
      reference("frame", 0, "first_frame", "first_frame"),
      reference("identity", 1, "identity", "reference_image"),
    ]);
    expect(() => map("seedance_ark", activeProfile, mixed, { frame: "f", identity: "i" })).toThrow(
      expect.objectContaining({ code: "mode_reference_mismatch" }),
    );

    const missing = compiled(activeProfile, "reference", [
      reference("identity", 1, "identity", "reference_image"),
    ]);
    expect(() => map("seedance_ark", activeProfile, missing, {})).toThrow(
      expect.objectContaining({ code: "reference_unavailable" }),
    );

    const overCapacity = compiled(activeProfile, "reference", [
      reference("identity", 1, "identity", "reference_image"),
      reference("scene", 2, "scene", "reference_image"),
      reference("prop", 3, "prop", "reference_image"),
    ]);
    expect(() =>
      map("seedance_ark", activeProfile, overCapacity, {
        identity: "i",
        scene: "s",
        prop: "p",
      }),
    ).toThrow(expect.objectContaining({ code: "reference_capacity_insufficient" }));
  });

  it("rejects missing provider roles and generic references on frame-only transports", () => {
    const vidu = profile({
      modelId: "viduq3-pro",
      service: "vidu_ent_v2",
      modes: ["reference"],
    });
    expect(() =>
      map("vidu_video", vidu, compiled(vidu, "reference", [reference("identity", 1, "identity")]), {
        identity: "identity.png",
      }),
    ).toThrow(expect.objectContaining({ code: "provider_role_missing" }));

    const wan = profile({
      modelId: "wan2.2-i2v-plus",
      service: "dashscope_video",
      modes: ["reference"],
    });
    expect(() =>
      map(
        "dashscope_video",
        wan,
        compiled(wan, "reference", [reference("identity", 1, "identity", "reference_image")]),
        { identity: "identity.png" },
      ),
    ).toThrow(expect.objectContaining({ code: "unsupported_reference_modality" }));
  });

  it("surfaces stable mapper error codes", () => {
    const activeProfile = profile({
      modelId: "MiniMax-H3",
      service: "minimax_h3_v2",
      modes: ["ref2va"],
    });
    try {
      map(
        "minimax_video",
        activeProfile,
        compiled(activeProfile, "ref2va", [reference("hero", 1, "identity")]),
        { hero: "hero.png" },
      );
      throw new Error("expected mapper to reject a missing provider role");
    } catch (error) {
      expect(error).toBeInstanceOf(VendorRequestError);
      expect((error as VendorRequestError).code).toBe("provider_role_missing");
    }
  });
});
