import {
  type CapabilityProfile,
  type GenerationCapabilityProfile,
  GenerationCapabilityProfileSchema,
  type GenerationMode,
  type PromptStage,
} from "@markartland/shared";
import { z } from "zod";

/**
 * B-01 — deployment admission for production capability profiles.
 *
 * A usable capability is the INTERSECTION of five layers (design §18):
 * official contract × implemented transport × account permission × local
 * node/workflow probe × live health. Catalog labels alone never make a model
 * "available": an unknown account, an unprobed local workflow or an unprobed
 * health state produce an explicit gap instead of a runnable profile.
 *
 * Pure and synchronous — this NEVER performs paid probing; callers feed in
 * account config and previously observed health/probe evidence.
 */

// ---------------------------------------------------------------------------
// Service families — each pins the exact official contract baseline
// ---------------------------------------------------------------------------

export const PRODUCTION_SERVICE_FAMILIES = [
  "minimax_h3_v2",
  "minimax_video_v1",
  "volcengine_ark",
  "comfyui_local",
] as const;
export type ProductionServiceFamily = (typeof PRODUCTION_SERVICE_FAMILIES)[number];

const H3_CLOUD_DURATION_MS = [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15].map((s) => s * 1000);
const HAILUO_V1_DURATION_MS = [6_000, 10_000];
const ARK_DURATION_MS = Array.from({ length: 27 }, (_, index) => (index + 4) * 1000);

interface ServiceBaseline {
  minDurationMs: number;
  maxDurationMs: number;
  resolutions: readonly string[];
  maxImages: number;
  maxVideos: number;
  maxAudios: number;
  maxTotalReferences: number;
  audio: "none" | "optional" | "always";
  modes: readonly GenerationMode[];
  promptStage: PromptStage;
  aspectRatios: readonly string[];
  /** When true, this baseline describes modes/services that must not be
   * newly created in the new workflow graph. Retained for historical/API
   * compatibility with existing projects. */
  legacyOnly?: boolean;
}

const MODEL_SERVICE_MATCH: Record<ProductionServiceFamily, readonly string[]> = {
  minimax_h3_v2: ["MiniMax-H3"],
  minimax_video_v1: ["MiniMax-Hailuo-2.3", "MiniMax-Hailuo-02"],
  volcengine_ark: ["doubao-seedance-2-5-260628"],
  comfyui_local: ["comfyui-minimax-h3-fl2va", "comfyui-minimax-h3-ref2va"],
};

const CLOUD_H3_BASELINE: ServiceBaseline = {
  minDurationMs: 4000,
  maxDurationMs: 15000,
  resolutions: ["768P", "2K"],
  maxImages: 9,
  maxVideos: 0,
  maxAudios: 0,
  maxTotalReferences: 9,
  audio: "optional",
  // H3 multi-reference and first/last-frame roles are mutually exclusive.
  modes: ["text", "first", "last", "first_last", "reference"],
  promptStage: "creative_instruction",
  aspectRatios: ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
};

const HAILUO_V1_BASELINE: ServiceBaseline = {
  minDurationMs: 6000,
  maxDurationMs: 10000,
  resolutions: ["512P", "768P", "1080P"],
  maxImages: 2,
  maxVideos: 0,
  maxAudios: 0,
  maxTotalReferences: 2,
  audio: "none",
  modes: ["text", "first", "last", "first_last"],
  promptStage: "creative_instruction",
  aspectRatios: ["16:9", "4:3", "1:1", "3:4", "9:16"],
};

/**
 * Seedance 2.5 (Volcengine Ark) capability baseline.
 *
 * Reference limits (per the official Seedance 2.5 product spec):
 * - maxImages: 30 (first/last frame inputs count toward this limit)
 * - maxVideos: 10 (reference clips used for motion or edit/extend source)
 * - maxAudios: 10 (reference audio clips)
 * - maxTotalReferences: 50 (combined total of all reference modalities)
 *
 * Modes:
 * - `text`: Text-to-video, no reference material required
 * - `first`/`last`: Text + single frame as visual anchor
 * - `first_last`: Text + start and end frames
 * - `reference`: Multi-modal references (images, videos, audio)
 * - `edit`: Source video + prompt + optional references; duration=-1 (auto)
 * - `extend`: Source video + prompt + optional references; duration=-1 (auto)
 *
 * Edit/extend constraints:
 * - Requires an explicit reference video (source to edit or extend)
 * - `durationSec` must be -1 (auto-detect from source) — validated by
 *   `validateVendorVideoParams` in vendorVideo.ts
 * - These modes are only advertised when the capability probe confirms them;
 *   unknown API accounts expose only text/reference modes.
 */
const ARK_BASELINE: ServiceBaseline = {
  minDurationMs: 4000,
  maxDurationMs: 30000,
  resolutions: ["480p", "720p", "1080p"],
  maxImages: 30,
  maxVideos: 10,
  maxAudios: 10,
  maxTotalReferences: 50,
  audio: "optional",
  // Seedance 2.5 supports edit/extend with a reference video and duration=-1.
  modes: ["text", "first", "last", "first_last", "reference", "edit", "extend"],
  promptStage: "creative_instruction",
  aspectRatios: ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
};

/** Local H3 base is a DIFFERENT capability: own durations, own prompt stage,
 * resolutions come from the workflow probe — never inherited from the cloud. */
const LOCAL_H3_BASELINE: ServiceBaseline = {
  minDurationMs: 4000,
  maxDurationMs: 15000,
  resolutions: ["768P"],
  maxImages: 9,
  maxVideos: 0,
  maxAudios: 0,
  maxTotalReferences: 9,
  audio: "optional",
  modes: ["text", "first", "last", "first_last", "reference"],
  promptStage: "h3_rewrite",
  aspectRatios: ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
};

function baselineFor(service: ProductionServiceFamily, modelName: string): ServiceBaseline {
  if (service === "minimax_h3_v2") return CLOUD_H3_BASELINE;
  if (service === "volcengine_ark") return ARK_BASELINE;
  if (service === "comfyui_local") return LOCAL_H3_BASELINE;
  // v1 Hailuo family — the two legacy declarations keep their exact contract.
  if (modelName === "MiniMax-Hailuo-2.3") {
    return { ...HAILUO_V1_BASELINE, modes: ["text", "first"] };
  }
  return HAILUO_V1_BASELINE;
}

// ---------------------------------------------------------------------------
// Admission evidence
// ---------------------------------------------------------------------------

export const ProfileHealthSchema = z
  .object({
    status: z.enum(["unknown", "healthy", "degraded", "down"]),
    checkedAtMs: z.number().int().nonnegative(),
  })
  .strict();

export const WorkflowProbeSchema = z
  .object({
    workflowId: z.string().min(1),
    workflowHash: z.string().min(1).max(256),
    nodeMappingVersion: z.string().min(1).max(100),
    /** Resolutions the probed graph actually produces (e.g. 2K regen loop). */
    resolutions: z.array(z.string().min(1)).min(1),
  })
  .strict();
export type WorkflowProbe = z.infer<typeof WorkflowProbeSchema>;

export interface ResolveCapabilityProfileInput {
  service: ProductionServiceFamily;
  /** Exact provider model id, e.g. "MiniMax-H3" / "doubao-seedance-2-5-260628". */
  modelName: string;
  /** Human-facing label for the profile. */
  label?: string;
  /** True only when a working provider account/config is present. */
  accountEnabled?: boolean;
  /** Previously observed health — defaults to unknown, which blocks. */
  health?: z.infer<typeof ProfileHealthSchema>;
  /** Required for comfyui_local; comes from B-04's real node probe. */
  workflowProbe?: WorkflowProbe;
  /** Runtime narrowing of the baseline modes (transport implementation). */
  implementedModes?: readonly GenerationMode[];
}

export type ProfileAdmissionGap =
  | { code: "model_not_declared"; detail: string }
  | { code: "workflow_no_supported_resolution"; detail: string }
  | { code: "account_not_configured"; detail: string }
  | { code: "health_unknown"; detail: string }
  | { code: "health_down"; detail: string }
  | { code: "workflow_not_probed"; detail: string }
  | { code: "adapter_modes_unverified"; detail: string }
  | { code: "mode_not_implemented"; detail: string };

export interface ResolvedCapabilityProfile {
  status: "available" | "unavailable";
  profile: CapabilityProfile | null;
  gaps: ProfileAdmissionGap[];
  /** Frozen contract version — fixed per run, NOT the health timestamp. */
  profileVersion: number;
}

export const PRODUCTION_PROFILE_VERSION = 1;

/**
 * Resolve one deployment's admission. Deterministic, network-free: identical
 * inputs always produce the identical profile (stable content fingerprints).
 */
export function resolveCapabilityProfile(
  input: ResolveCapabilityProfileInput,
): ResolvedCapabilityProfile {
  const gaps: ProfileAdmissionGap[] = [];
  const baseline = baselineFor(input.service, input.modelName);

  if (!MODEL_SERVICE_MATCH[input.service].includes(input.modelName)) {
    gaps.push({
      code: "model_not_declared",
      detail: `${input.modelName} is not declared for ${input.service}`,
    });
  }

  if (input.accountEnabled !== true) {
    gaps.push({
      code: "account_not_configured",
      detail: `no working account for ${input.service}/${input.modelName}`,
    });
  }
  const health = input.health ?? { status: "unknown" as const, checkedAtMs: 0 };
  if (health.status === "unknown") {
    gaps.push({ code: "health_unknown", detail: "no health evidence has been observed" });
  } else if (health.status === "down") {
    gaps.push({ code: "health_down", detail: "deployment observed down" });
  }

  let workflow: CapabilityProfile["workflow"];
  if (input.service === "comfyui_local") {
    if (!input.workflowProbe) {
      gaps.push({
        code: "workflow_not_probed",
        detail: "local H3 needs a real node/workflow probe before admission",
      });
    } else {
      workflow = {
        workflowId: input.workflowProbe.workflowId,
        workflowHash: input.workflowProbe.workflowHash,
        nodeMappingVersion: input.workflowProbe.nodeMappingVersion,
      };
    }
  }

  // The official baseline is not evidence that this adapter has implemented
  // every mode. Callers must provide the transport's observed mode set; an
  // omitted set is an admission gap rather than a silent capability claim.
  const implemented = input.implementedModes ?? [];
  if (input.implementedModes === undefined) {
    gaps.push({
      code: "adapter_modes_unverified",
      detail: "transport adapter mode support has not been verified",
    });
  } else if (implemented.length === 0) {
    gaps.push({
      code: "adapter_modes_unverified",
      detail: "transport adapter reported no implemented modes",
    });
  }
  const unsupported = implemented.filter((mode) => !baseline.modes.includes(mode));
  for (const mode of unsupported) {
    gaps.push({
      code: "mode_not_implemented",
      detail: `mode ${mode} is not in the ${input.service} official contract`,
    });
  }

  if (gaps.length > 0) {
    return {
      status: "unavailable",
      profile: null,
      gaps,
      profileVersion: PRODUCTION_PROFILE_VERSION,
    };
  }

  const resolutions =
    input.service === "comfyui_local" && input.workflowProbe
      ? input.workflowProbe.resolutions.filter((resolution) =>
          baseline.resolutions.includes(resolution),
        )
      : [...baseline.resolutions];

  if (input.service === "comfyui_local" && input.workflowProbe && resolutions.length === 0) {
    gaps.push({
      code: "workflow_no_supported_resolution",
      detail: "local workflow probe exposes no resolution in the model contract",
    });
  }

  if (gaps.length > 0) {
    return {
      status: "unavailable",
      profile: null,
      gaps,
      profileVersion: PRODUCTION_PROFILE_VERSION,
    };
  }

  const profile: CapabilityProfile = {
    profileId: `${input.service}:${input.modelName}`,
    profileVersion: PRODUCTION_PROFILE_VERSION,
    provider: input.service.split("_")[0] ?? input.service,
    service: input.service,
    modelId: input.modelName,
    modes: [...implemented.filter((mode) => baseline.modes.includes(mode))],
    promptStage: baseline.promptStage,
    constraints: {
      minDurationMs: baseline.minDurationMs,
      maxDurationMs: baseline.maxDurationMs,
      maxImages: baseline.maxImages,
      maxVideos: baseline.maxVideos,
      maxAudios: baseline.maxAudios,
      maxTotalReferences: baseline.maxTotalReferences,
      audio: baseline.audio,
      // A local deployment never inherits resolutions it did not probe; the
      // fallback keeps the schema's min(1) without granting unprobed formats.
      resolutions: resolutions.length > 0 ? resolutions : [...baseline.resolutions],
      aspectRatios: [...baseline.aspectRatios],
    },
    exclusiveModePairs:
      input.service === "minimax_h3_v2" || input.service === "comfyui_local"
        ? [
            ["first_last", "reference"],
            ["first", "reference"],
            ["last", "reference"],
          ]
        : [],
    accountEnabled: true,
    health,
    ...(workflow ? { workflow } : {}),
  };

  return { status: "available", profile, gaps: [], profileVersion: PRODUCTION_PROFILE_VERSION };
}

// ---------------------------------------------------------------------------
// Seedance 2.5 capability snapshot
// ---------------------------------------------------------------------------

/**
 * Evidence from probing a Seedance 2.5 (Volcengine Ark) account. The probe is
 * run once when an account is first configured, and refreshed periodically.
 * Unknown/unprobed capabilities are never advertised as available.
 */
export interface SeedanceProbeEvidence {
  /** Whether the account has been successfully probed with a real API call. */
  accountProbed: boolean;
  /** Modes verified working via the probe. */
  verifiedModes: readonly GenerationMode[];
  /** Maximum duration in seconds observed from a successful generation. */
  maxObservedDurationSec?: number;
}

/**
 * Snapshot of the current Seedance 2.5 capability state. This is the
 * intersection of the official contract baseline and what the account probe has
 * verified. The caller uses this to populate `implementedModes` and to
 * constrain duration limits in `ResolveCapabilityProfileInput`.
 *
 * @param probe - Current probe evidence for the account
 * @returns An object with the modes currently available, the effective max
 *   duration, and the reference limits from the baseline contract.
 */
export function seedanceCapabilitySnapshot(probe: SeedanceProbeEvidence): {
  modes: readonly GenerationMode[];
  maxDurationMs: number;
  maxImages: number;
  maxVideos: number;
  maxAudios: number;
  maxTotalReferences: number;
  editExtendAvailable: boolean;
} {
  // Start with the always-available modes (text and single-frame modes are
  // part of the core Seedance contract, not an optional feature).
  const modes: GenerationMode[] = ["text", "first", "last", "first_last"];

  // Reference mode is always available (images/video/audio references are
  // fundamental to Seedance 2.5).
  modes.push("reference");

  // Edit/extend modes require a verified probe — they depend on the specific
  // API channel supporting them and a valid account with the right permissions.
  const verifiedSet = new Set(probe.verifiedModes);
  const editExtendAvailable =
    probe.accountProbed && verifiedSet.has("edit") && verifiedSet.has("extend");
  if (editExtendAvailable) {
    modes.push("edit", "extend");
  }

  // Duration: use the probe-observed max if available, capped by the baseline
  // contract (30 seconds / 30000 ms).
  const maxDurationSec = Math.min(
    probe.maxObservedDurationSec ?? ARK_BASELINE.maxDurationMs / 1000,
    ARK_BASELINE.maxDurationMs / 1000,
  );

  return {
    modes,
    maxDurationMs: Math.round(maxDurationSec * 1000),
    maxImages: ARK_BASELINE.maxImages,
    maxVideos: ARK_BASELINE.maxVideos,
    maxAudios: ARK_BASELINE.maxAudios,
    maxTotalReferences: ARK_BASELINE.maxTotalReferences,
    editExtendAvailable,
  };
}

export const DURATION_MS_BY_SERVICE = {
  minimax_h3_v2: H3_CLOUD_DURATION_MS,
  minimax_video_v1: HAILUO_V1_DURATION_MS,
  volcengine_ark: ARK_DURATION_MS,
  comfyui_local: H3_CLOUD_DURATION_MS,
} as const;

// ---------------------------------------------------------------------------
// Creation-home combination capability profiles (首页会话式生成与项目选择 D-018)
//
// These are the NEW-STYLE `GenerationCapabilityProfile` declarations consumed
// by `resolveGenerationProfile` and the validate API. They express legal
// COMBINATIONS per mode — never a cartesian product of flat per-modality
// caps. Official contract (verified 2026-09-12, see
// .markgate/research/2026-09-11-首页会话式生成与项目选择/notes.md):
// - MiniMax-H3: 768P/2K, integer 4–15 s, native 24 fps 32 kHz stereo audio.
//   Output audio is ALWAYS on — the official V2 API defines no audio switch,
//   so the adapter must never send one.
// - FL2VA: 0–2 first/last frame images (modes first/last/first_last).
// - Ref2VA: ≤9 images, ≤3 videos, ≤3 audios, mixed total ≤12; mutually
//   exclusive with FL2VA (separate recipe modes, so exclusivity is structural).
// - MiniMax-H3-Max: 480P/768P, 5–15 s; NO multimodal references.
// ----------------------------------------------------------------------------

export const MINIMAX_H3_MODEL = "MiniMax-H3";
export const MINIMAX_H3_MAX_MODEL = "MiniMax-H3-Max";
/** V2 create/query contract served by /v2/video_generation endpoints. */
export const MINIMAX_VIDEO_V2_RESPONSE_CONTRACT = "minimax_video_v2";
export const MINIMAX_VIDEO_V2_CREATE_ENDPOINT = "/v2/video_generation";
export const MINIMAX_VIDEO_V2_QUERY_ENDPOINT = "/v2/query/video_generation";

export const MINIMAX_CLOUD_CHANNEL = "minimax_h3_v2";
export const MINIMAX_GENERATION_PROVIDER_ID = "hailuo-minimax";

const MINIMAX_ASPECT_RATIOS = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"] as const;
const H3_DURATIONS_SEC = Array.from({ length: 12 }, (_, index) => index + 4); // 4..15
const H3_MAX_DURATIONS_SEC = Array.from({ length: 11 }, (_, index) => index + 5); // 5..15

function h3ResolutionDurations(durationsSec: number[]) {
  return [
    { resolution: "768P", durationsSec },
    { resolution: "2K", durationsSec },
  ];
}

function h3MaxResolutionDurations(durationsSec: number[]) {
  return [
    { resolution: "480P", durationsSec },
    { resolution: "768P", durationsSec },
  ];
}

function h3FrameModeCapability(
  mode: "first" | "last" | "first_last",
  durationsSec: number[],
  resolutions: ReturnType<typeof h3ResolutionDurations>,
): GenerationCapabilityProfile["modes"][number] {
  const inputs =
    mode === "first"
      ? [{ role: "first_frame" as const, min: 1, max: 1 }]
      : mode === "last"
        ? [{ role: "last_frame" as const, min: 1, max: 1 }]
        : [
            { role: "first_frame" as const, min: 1, max: 1 },
            { role: "last_frame" as const, min: 1, max: 1 },
          ];
  return {
    mode,
    endpoint: MINIMAX_VIDEO_V2_CREATE_ENDPOINT,
    inputs,
    maxMixedInputs: mode === "first_last" ? 2 : 1,
    aspect: { kind: "adaptive_or_fixed", values: [...MINIMAX_ASPECT_RATIOS] },
    resolutionDurations: resolutions,
    audioOutput: "always",
    frameRatePolicies: ["provider_native", "24fps"],
    economyMode: false,
  };
}

const MINIMAX_H3_TEXT_MODE: GenerationCapabilityProfile["modes"][number] = {
  mode: "text",
  endpoint: MINIMAX_VIDEO_V2_CREATE_ENDPOINT,
  inputs: [],
  maxMixedInputs: 0,
  // Text mode requires a fixed ratio (D-018): adaptive is a field-level error.
  aspect: { kind: "fixed", values: [...MINIMAX_ASPECT_RATIOS] },
  resolutionDurations: h3ResolutionDurations(H3_DURATIONS_SEC),
  audioOutput: "always",
  frameRatePolicies: ["provider_native", "24fps"],
  economyMode: false,
};

const MINIMAX_H3_REFERENCE_MODE: GenerationCapabilityProfile["modes"][number] = {
  mode: "reference",
  endpoint: MINIMAX_VIDEO_V2_CREATE_ENDPOINT,
  // Ref2VA: ≤9 images, ≤3 videos, ≤3 audios; mixed total ≤ 12. Official
  // format/size/duration limits are enforced at upload/compile time, not as a
  // fabricated duration cap here.
  inputs: [
    { role: "reference_image", min: 0, max: 9 },
    { role: "reference_video", min: 0, max: 3 },
    { role: "reference_audio", min: 0, max: 3 },
  ],
  maxMixedInputs: 12,
  // Reference mode accepts adaptive or a fixed ratio per the official spec.
  aspect: { kind: "adaptive_or_fixed", values: [...MINIMAX_ASPECT_RATIOS] },
  resolutionDurations: h3ResolutionDurations(H3_DURATIONS_SEC),
  audioOutput: "always",
  frameRatePolicies: ["provider_native", "24fps"],
  economyMode: false,
};

/**
 * MiniMax-H3 cloud profile. Parsed at module load so an invalid declaration
 * crashes startup instead of silently offering an illegal combination.
 */
export const MINIMAX_H3_GENERATION_PROFILE: GenerationCapabilityProfile =
  GenerationCapabilityProfileSchema.parse({
    providerId: MINIMAX_GENERATION_PROVIDER_ID,
    modelName: MINIMAX_H3_MODEL,
    profileVersion: "2026-09-h3-v2",
    modality: "video",
    channel: MINIMAX_CLOUD_CHANNEL,
    responseContract: MINIMAX_VIDEO_V2_RESPONSE_CONTRACT,
    modes: [
      MINIMAX_H3_TEXT_MODE,
      h3FrameModeCapability("first", H3_DURATIONS_SEC, h3ResolutionDurations(H3_DURATIONS_SEC)),
      h3FrameModeCapability("last", H3_DURATIONS_SEC, h3ResolutionDurations(H3_DURATIONS_SEC)),
      h3FrameModeCapability(
        "first_last",
        H3_DURATIONS_SEC,
        h3ResolutionDurations(H3_DURATIONS_SEC),
      ),
      MINIMAX_H3_REFERENCE_MODE,
    ],
  });

/**
 * MiniMax-H3-Max cloud profile: higher quality tier, shorter floor duration,
 * and explicitly NO multimodal reference support — it must not inherit the
 * H3 reference matrix.
 */
export const MINIMAX_H3_MAX_GENERATION_PROFILE: GenerationCapabilityProfile =
  GenerationCapabilityProfileSchema.parse({
    providerId: MINIMAX_GENERATION_PROVIDER_ID,
    modelName: MINIMAX_H3_MAX_MODEL,
    profileVersion: "2026-09-h3-max-v2",
    modality: "video",
    channel: MINIMAX_CLOUD_CHANNEL,
    responseContract: MINIMAX_VIDEO_V2_RESPONSE_CONTRACT,
    modes: [
      {
        mode: "text",
        endpoint: MINIMAX_VIDEO_V2_CREATE_ENDPOINT,
        inputs: [],
        maxMixedInputs: 0,
        aspect: { kind: "fixed", values: [...MINIMAX_ASPECT_RATIOS] },
        resolutionDurations: h3MaxResolutionDurations(H3_MAX_DURATIONS_SEC),
        audioOutput: "always",
        frameRatePolicies: ["provider_native", "24fps"],
        economyMode: false,
      },
      h3FrameModeCapability(
        "first",
        H3_MAX_DURATIONS_SEC,
        h3MaxResolutionDurations(H3_MAX_DURATIONS_SEC),
      ),
      h3FrameModeCapability(
        "last",
        H3_MAX_DURATIONS_SEC,
        h3MaxResolutionDurations(H3_MAX_DURATIONS_SEC),
      ),
      h3FrameModeCapability(
        "first_last",
        H3_MAX_DURATIONS_SEC,
        h3MaxResolutionDurations(H3_MAX_DURATIONS_SEC),
      ),
    ],
  });

/** All MiniMax cloud generation profiles for the resolver registry. */
export const MINIMAX_GENERATION_PROFILES: readonly GenerationCapabilityProfile[] = [
  MINIMAX_H3_GENERATION_PROFILE,
  MINIMAX_H3_MAX_GENERATION_PROFILE,
];

// ---------------------------------------------------------------------------
// Vidu Q3 combination capability profiles (首页会话式生成与项目选择 D-019)
//
// Official contract verified 2026-09-12 against the platform.vidu.com endpoint
// pages (text2video / img2video / start-end2video / reference2video):
// - wire model id 官方全小写：viduq3-turbo / viduq3-pro（builtin 已从混用大小写
//   校正；展示 label "Vidu Q3 Turbo/Pro" 保持不变）。账号/地区侧实际接受值未用
//   真实凭据验证，canary 复核。
// - 540p/720p/1080p；text/img/start-end 官方 1–16 秒；reference 各端点页之间
//   不一致（turbo 3–16、pro 未在 model 值列表确认），保守声明 4–8 秒并以官方
//   端点页为准，canary 复核。
// - audio 参数仅 q3 支持且默认 true 可关 → text/img/start-end 声明 optional；
//   reference 两个变体的音频参数表不一致（Q3 reference 音频支持未验证），保守
//   声明 none，canary 复核。
// - off_peak 在 text/img/start-end 三个端点页确认支持（无模型限制）；reference
//   端点页表述与音频交互未验证，保守声明 false，canary 复核。off_peak 最长
//   48 小时，UI 必须显式提示，不得作为普通速度档静默启用。
// - img/start-end 官方无 aspect_ratio 参数（输出跟随输入帧）→ input_derived；
//   text 固定五档画幅；reference 输出跟随参考图且端点页未列 aspect_ratio，
//   保守 input_derived，canary 复核。
// - BGM 是独立能力且官方明确 q3 不支持 bgm，不能与音画同步混为一个开关，
//   因此不进入本 profile。
// ----------------------------------------------------------------------------

export const VIDU_GENERATION_PROVIDER_ID = "vidu";
export const VIDU_ENT_V2_CHANNEL = "vidu_ent_v2";
export const VIDU_VIDEO_V2_RESPONSE_CONTRACT = "vidu_video_v2";
export const VIDU_Q3_TURBO_MODEL = "viduq3-turbo";
export const VIDU_Q3_PRO_MODEL = "viduq3-pro";

/** 完整端点路径（builtin baseUrl 已含 /ent/v2，profile 声明完整路径便于审计）。 */
export const VIDU_TEXT2VIDEO_ENDPOINT = "/ent/v2/text2video";
export const VIDU_IMG2VIDEO_ENDPOINT = "/ent/v2/img2video";
export const VIDU_START_END2VIDEO_ENDPOINT = "/ent/v2/start-end2video";
export const VIDU_REFERENCE2VIDEO_ENDPOINT = "/ent/v2/reference2video";

const VIDU_ASPECT_RATIOS = ["16:9", "9:16", "3:4", "4:3", "1:1"] as const;
const VIDU_Q3_DURATIONS_SEC = Array.from({ length: 16 }, (_, index) => index + 1); // 1..16
// reference mode 保守窗口 4..8：以官方端点页为准，canary 复核。
const VIDU_Q3_REFERENCE_DURATIONS_SEC = Array.from({ length: 5 }, (_, index) => index + 4); // 4..8

function viduResolutionDurations(durationsSec: number[]) {
  return [
    { resolution: "540p", durationsSec },
    { resolution: "720p", durationsSec },
    { resolution: "1080p", durationsSec },
  ];
}

function viduQ3Modes(): GenerationCapabilityProfile["modes"] {
  return [
    {
      mode: "text",
      endpoint: VIDU_TEXT2VIDEO_ENDPOINT,
      inputs: [],
      maxMixedInputs: 0,
      aspect: { kind: "fixed", values: [...VIDU_ASPECT_RATIOS] },
      resolutionDurations: viduResolutionDurations(VIDU_Q3_DURATIONS_SEC),
      audioOutput: "optional",
      frameRatePolicies: ["provider_native"],
      // off_peak 最长 48 小时，UI 必须显式提示。
      economyMode: true,
    },
    {
      mode: "first",
      endpoint: VIDU_IMG2VIDEO_ENDPOINT,
      inputs: [{ role: "first_frame", min: 1, max: 1 }],
      maxMixedInputs: 1,
      // img2video 无 aspect_ratio 参数，输出画幅跟随输入图。
      aspect: { kind: "input_derived", values: [] },
      resolutionDurations: viduResolutionDurations(VIDU_Q3_DURATIONS_SEC),
      audioOutput: "optional",
      frameRatePolicies: ["provider_native"],
      // off_peak 最长 48 小时，UI 必须显式提示。
      economyMode: true,
    },
    {
      mode: "first_last",
      endpoint: VIDU_START_END2VIDEO_ENDPOINT,
      inputs: [
        { role: "first_frame", min: 1, max: 1 },
        { role: "last_frame", min: 1, max: 1 },
      ],
      maxMixedInputs: 2,
      // start-end2video 无 aspect_ratio 参数，输出画幅跟随首尾帧。
      aspect: { kind: "input_derived", values: [] },
      resolutionDurations: viduResolutionDurations(VIDU_Q3_DURATIONS_SEC),
      audioOutput: "optional",
      frameRatePolicies: ["provider_native"],
      // off_peak 最长 48 小时，UI 必须显式提示。
      economyMode: true,
    },
    {
      mode: "reference",
      endpoint: VIDU_REFERENCE2VIDEO_ENDPOINT,
      // 官方 subjects 上限高于本值；保守沿用 builtin maxReferenceImages=2，
      // canary 复核。
      inputs: [{ role: "reference_image", min: 1, max: 2 }],
      maxMixedInputs: 2,
      // reference 输出画幅跟随参考图，端点页未列 aspect_ratio，canary 复核。
      aspect: { kind: "input_derived", values: [] },
      // reference 时长保守声明 4–8 秒：官方端点页之间不一致，以官方端点页为准，
      // canary 复核。
      resolutionDurations: viduResolutionDurations(VIDU_Q3_REFERENCE_DURATIONS_SEC),
      // Q3 reference 音频支持未验证（两个变体的参数表不一致），保守声明 none，
      // canary 复核。
      audioOutput: "none",
      frameRatePolicies: ["provider_native"],
      // off_peak 在 reference 端点页的表述与音频交互未验证，保守关闭，canary 复核。
      economyMode: false,
    },
  ];
}

function viduQ3Profile(modelName: string): GenerationCapabilityProfile {
  return GenerationCapabilityProfileSchema.parse({
    providerId: VIDU_GENERATION_PROVIDER_ID,
    modelName,
    profileVersion: "2026-09-vidu-q3",
    modality: "video",
    channel: VIDU_ENT_V2_CHANNEL,
    responseContract: VIDU_VIDEO_V2_RESPONSE_CONTRACT,
    modes: viduQ3Modes(),
  });
}

export const VIDU_Q3_TURBO_GENERATION_PROFILE = viduQ3Profile(VIDU_Q3_TURBO_MODEL);
export const VIDU_Q3_PRO_GENERATION_PROFILE = viduQ3Profile(VIDU_Q3_PRO_MODEL);

/** All Vidu Q3 cloud generation profiles for the resolver registry. */
export const VIDU_Q3_GENERATION_PROFILES: readonly GenerationCapabilityProfile[] = [
  VIDU_Q3_TURBO_GENERATION_PROFILE,
  VIDU_Q3_PRO_GENERATION_PROFILE,
];

// ---------------------------------------------------------------------------
// Seedance 2.0 / 2.5 combination capability profiles (首页会话式生成与项目选择 D-020)
//
// Two INDEPENDENT profiles — 2.0 and 2.5 never share a wide duration cap:
// - 2.0: 4–15 秒；modes 保守声明 text/first/first_last/reference，edit/extend
//   待 2.0 端点确认后版本化追加。
// - 2.5: 4–30 秒；modes text/first/first_last/reference/edit/extend。
// Official contract verified 2026-09-12 against the BytePlus video_gen_enhanced
// page (Volcengine Ark 国际站同模型家族；Ark 中国站文档页 JS 渲染无法抓取，参数
// 面以国际站 + builtin 既有声明交叉核对，canary 复核):
// - 分辨率 480p/720p 声明给全部 mode×时长；1080p 仅声明给 text/first/first_last
//   ——官方"1080p 不支持参考图场景"，edit/extend 输出跟随源视频也保守不声明。
// - 4K 整体不声明：仅国际站对 2.0 列出 4k（10-bit），mode×时长组合无法核实，
//   canary 复核。
// - audioOutput optional：generate_audio 官方可开可关。
// - frameRatePolicies 仅 provider_native：官方固定 24fps 输出且暂不支持帧率调节。
// - economyMode false：Ark 端点无 off_peak。
// ----------------------------------------------------------------------------

export const SEEDANCE_GENERATION_PROVIDER_ID = "seedance-volcengine";
export const SEEDANCE_ARK_CHANNEL = "volcengine_ark";
export const VOLCENGINE_ARK_VIDEO_RESPONSE_CONTRACT = "volcengine_ark_video";
export const VOLCENGINE_ARK_VIDEO_ENDPOINT = "/api/v3/contents/generations/tasks";
export const SEEDANCE_2_0_MODEL = "doubao-seedance-2-0-260128";
export const SEEDANCE_2_5_MODEL = "doubao-seedance-2-5-260628";

/**
 * return_last_frame 由编译层/worker 消费，不进 capability schema。
 * 官方 video_gen_enhanced 将 return_last_frame 列为任务级参数（Seedance 2.x
 * 系列确认支持）；1.5 Pro 未出现在该文档的模型列表，保守声明 false，canary 复核。
 * generic-video 模板的 "seedance-2-0" 属 generic_async_job 传输而非
 * seedance-volcengine provider，不进入此映射。
 */
export const SEEDANCE_RETURN_LAST_FRAME_SUPPORT: Readonly<Record<string, boolean>> = {
  [SEEDANCE_2_5_MODEL]: true,
  [SEEDANCE_2_0_MODEL]: true,
  "doubao-seedance-1-5-pro-251215": false,
};

const SEEDANCE_2_0_DURATIONS_SEC = Array.from({ length: 12 }, (_, index) => index + 4); // 4..15
const SEEDANCE_2_5_DURATIONS_SEC = Array.from({ length: 27 }, (_, index) => index + 4); // 4..30
const SEEDANCE_ASPECT_RATIOS = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"] as const;

function seedanceResolutionDurations(
  durationsSec: number[],
  options: { with1080p: boolean },
): GenerationCapabilityProfile["modes"][number]["resolutionDurations"] {
  const entries: GenerationCapabilityProfile["modes"][number]["resolutionDurations"] = [
    { resolution: "480p", durationsSec },
    { resolution: "720p", durationsSec },
  ];
  if (options.with1080p) {
    entries.push({ resolution: "1080p", durationsSec });
  }
  return entries;
}

function seedanceTextMode(durationsSec: number[]): GenerationCapabilityProfile["modes"][number] {
  return {
    mode: "text",
    endpoint: VOLCENGINE_ARK_VIDEO_ENDPOINT,
    inputs: [],
    maxMixedInputs: 0,
    aspect: { kind: "fixed", values: [...SEEDANCE_ASPECT_RATIOS] },
    resolutionDurations: seedanceResolutionDurations(durationsSec, { with1080p: true }),
    audioOutput: "optional",
    frameRatePolicies: ["provider_native"],
    economyMode: false,
  };
}

function seedanceFrameMode(
  mode: "first" | "first_last",
  durationsSec: number[],
): GenerationCapabilityProfile["modes"][number] {
  const inputs =
    mode === "first"
      ? [{ role: "first_frame" as const, min: 1, max: 1 }]
      : [
          { role: "first_frame" as const, min: 1, max: 1 },
          { role: "last_frame" as const, min: 1, max: 1 },
        ];
  return {
    mode,
    endpoint: VOLCENGINE_ARK_VIDEO_ENDPOINT,
    inputs,
    maxMixedInputs: mode === "first" ? 1 : 2,
    aspect: { kind: "adaptive_or_fixed", values: [...SEEDANCE_ASPECT_RATIOS] },
    resolutionDurations: seedanceResolutionDurations(durationsSec, { with1080p: true }),
    audioOutput: "optional",
    frameRatePolicies: ["provider_native"],
    economyMode: false,
  };
}

function seedance20ReferenceMode(): GenerationCapabilityProfile["modes"][number] {
  return {
    mode: "reference",
    endpoint: VOLCENGINE_ARK_VIDEO_ENDPOINT,
    // 保守沿用 builtin maxReferenceImages=1；2.0 的多模态视频/音频参考未验证，
    // 不声明对应 input role，canary 复核。
    inputs: [{ role: "reference_image", min: 1, max: 1 }],
    maxMixedInputs: 1,
    aspect: { kind: "adaptive_or_fixed", values: [...SEEDANCE_ASPECT_RATIOS] },
    // reference 不声明 1080p：官方"1080p 不支持参考图场景"。
    resolutionDurations: seedanceResolutionDurations(SEEDANCE_2_0_DURATIONS_SEC, {
      with1080p: false,
    }),
    audioOutput: "optional",
    frameRatePolicies: ["provider_native"],
    economyMode: false,
  };
}

function seedance25ReferenceMode(): GenerationCapabilityProfile["modes"][number] {
  return {
    mode: "reference",
    endpoint: VOLCENGINE_ARK_VIDEO_ENDPOINT,
    // 官方 Seedance 2.5 参考上限：30 图 / 10 视频 / 10 音频 / 混合总 50（与
    // builtin 及 ARK_BASELINE 同源），canary 复核账号差异。
    inputs: [
      { role: "reference_image", min: 0, max: 30 },
      { role: "reference_video", min: 0, max: 10 },
      { role: "reference_audio", min: 0, max: 10 },
    ],
    maxMixedInputs: 50,
    aspect: { kind: "adaptive_or_fixed", values: [...SEEDANCE_ASPECT_RATIOS] },
    // reference 不声明 1080p：官方"1080p 不支持参考图场景"。
    resolutionDurations: seedanceResolutionDurations(SEEDANCE_2_5_DURATIONS_SEC, {
      with1080p: false,
    }),
    audioOutput: "optional",
    frameRatePolicies: ["provider_native"],
    economyMode: false,
  };
}

function seedance25EditModes(): GenerationCapabilityProfile["modes"] {
  return [
    {
      mode: "edit",
      endpoint: VOLCENGINE_ARK_VIDEO_ENDPOINT,
      inputs: [{ role: "edit_target", min: 1, max: 1 }],
      maxMixedInputs: 1,
      // edit/extend 输出画幅与时长跟随源视频（官方 duration=-1 自动），capability
      // schema 暂无法表达 auto：此处时长范围仅是输出包络上限，实际由编译层覆写
      // （见 ARK_BASELINE 与 vendorVideo 的 validateVendorVideoParams），canary 复核。
      aspect: { kind: "input_derived", values: [] },
      resolutionDurations: seedanceResolutionDurations(SEEDANCE_2_5_DURATIONS_SEC, {
        with1080p: false,
      }),
      audioOutput: "optional",
      frameRatePolicies: ["provider_native"],
      economyMode: false,
    },
    {
      mode: "extend",
      endpoint: VOLCENGINE_ARK_VIDEO_ENDPOINT,
      inputs: [
        { role: "edit_target", min: 0, max: 1 },
        { role: "reference_video", min: 0, max: 1 },
      ],
      maxMixedInputs: 1,
      aspect: { kind: "input_derived", values: [] },
      resolutionDurations: seedanceResolutionDurations(SEEDANCE_2_5_DURATIONS_SEC, {
        with1080p: false,
      }),
      audioOutput: "optional",
      frameRatePolicies: ["provider_native"],
      economyMode: false,
    },
  ];
}

export const SEEDANCE_2_0_GENERATION_PROFILE: GenerationCapabilityProfile =
  GenerationCapabilityProfileSchema.parse({
    providerId: SEEDANCE_GENERATION_PROVIDER_ID,
    modelName: SEEDANCE_2_0_MODEL,
    profileVersion: "2026-09-seedance-2-0",
    modality: "video",
    channel: SEEDANCE_ARK_CHANNEL,
    responseContract: VOLCENGINE_ARK_VIDEO_RESPONSE_CONTRACT,
    modes: [
      seedanceTextMode(SEEDANCE_2_0_DURATIONS_SEC),
      seedanceFrameMode("first", SEEDANCE_2_0_DURATIONS_SEC),
      seedanceFrameMode("first_last", SEEDANCE_2_0_DURATIONS_SEC),
      seedance20ReferenceMode(),
    ],
  });

export const SEEDANCE_2_5_GENERATION_PROFILE: GenerationCapabilityProfile =
  GenerationCapabilityProfileSchema.parse({
    providerId: SEEDANCE_GENERATION_PROVIDER_ID,
    modelName: SEEDANCE_2_5_MODEL,
    profileVersion: "2026-09-seedance-2-5",
    modality: "video",
    channel: SEEDANCE_ARK_CHANNEL,
    responseContract: VOLCENGINE_ARK_VIDEO_RESPONSE_CONTRACT,
    modes: [
      seedanceTextMode(SEEDANCE_2_5_DURATIONS_SEC),
      seedanceFrameMode("first", SEEDANCE_2_5_DURATIONS_SEC),
      seedanceFrameMode("first_last", SEEDANCE_2_5_DURATIONS_SEC),
      seedance25ReferenceMode(),
      ...seedance25EditModes(),
    ],
  });

/** All Seedance 2.x generation profiles for the resolver registry (1.5 Pro 另行声明). */
export const SEEDANCE_GENERATION_PROFILES: readonly GenerationCapabilityProfile[] = [
  SEEDANCE_2_0_GENERATION_PROFILE,
  SEEDANCE_2_5_GENERATION_PROFILE,
];

// ---------------------------------------------------------------------------
// Volcengine Ark Doubao Seedream — cloud image generation profiles
// ---------------------------------------------------------------------------
//
// 2026-09-26: the creation-home composer's image modality only ever listed the
// local ComfyUI image workflow. These profiles register the Ark Seedream
// models (the same `doubao-seedream` builtin definition, `openai_image`
// transport) so a connected personal Ark key serves the creation home exactly
// like the legacy project pages already do via `dispatchJob` → runOpenAiImage.
//
// Honesty rules mirrored from the local image profile: the composer's fixed
// ratios are REALLY sent (dispatch computes Ark's explicit `size` pixel pair
// from aspect + tier), and the tier list is exactly what the model declares
// (Flash tops at 2K, the rest at 4K) — a tier label never promises pixels the
// endpoint does not produce.

export const DOUBAO_SEEDREAM_GENERATION_PROVIDER_ID = "doubao-seedream";
const SEEDREAM_IMAGE_CHANNEL = "ark_openai_image";
const SEEDREAM_IMAGE_ENDPOINT = "https://ark.cn-beijing.volces.com/api/v3/images/generations";
const SEEDREAM_IMAGE_RESPONSE_CONTRACT = "openai_image_sync";

/** Ark Seedream 4.0+ accepts up to 10 reference images on /images/generations. */
const SEEDREAM_MAX_REFERENCE_IMAGES = 10;

const SEEDREAM_IMAGE_ASPECT_RATIOS = [
  "1:1",
  "3:4",
  "16:9",
  "4:3",
  "9:16",
  "2:3",
  "3:2",
  "21:9",
] as const;

const SEEDREAM_IMAGE_TIERS_4K = [
  { resolution: "1K", durationsSec: [1] },
  { resolution: "2K", durationsSec: [1] },
  { resolution: "4K", durationsSec: [1] },
];
/** Seedream 5.0 Flash declares 1K/2K only (no 4K tier). */
const SEEDREAM_IMAGE_TIERS_2K = SEEDREAM_IMAGE_TIERS_4K.slice(0, 2);

function seedreamImageMode(
  mode: "text" | "first" | "reference",
  tiers: readonly { resolution: string; durationsSec: number[] }[],
): GenerationCapabilityProfile["modes"][number] {
  const inputs =
    mode === "text"
      ? []
      : mode === "first"
        ? [{ role: "first_frame" as const, min: 0, max: 1 }]
        : [{ role: "reference_image" as const, min: 1, max: SEEDREAM_MAX_REFERENCE_IMAGES }];
  return {
    mode,
    endpoint: SEEDREAM_IMAGE_ENDPOINT,
    inputs,
    maxMixedInputs: mode === "reference" ? SEEDREAM_MAX_REFERENCE_IMAGES : 1,
    aspect: { kind: "adaptive_or_fixed", values: [...SEEDREAM_IMAGE_ASPECT_RATIOS] },
    resolutionDurations: tiers.map((tier) => ({ ...tier, durationsSec: [1] })),
    audioOutput: "none",
    frameRatePolicies: ["provider_native"],
    economyMode: false,
  };
}

function seedreamProfile(
  modelName: string,
  tiers: readonly { resolution: string; durationsSec: number[] }[],
): GenerationCapabilityProfile {
  return GenerationCapabilityProfileSchema.parse({
    providerId: DOUBAO_SEEDREAM_GENERATION_PROVIDER_ID,
    modelName,
    profileVersion: "2026-09-seedream-image-v1",
    modality: "image",
    channel: SEEDREAM_IMAGE_CHANNEL,
    responseContract: SEEDREAM_IMAGE_RESPONSE_CONTRACT,
    modes: [
      seedreamImageMode("text", tiers),
      seedreamImageMode("first", tiers),
      seedreamImageMode("reference", tiers),
    ],
  });
}

/**
 * One profile per declared builtin model (the recipe pins a concrete
 * (providerId, modelName) — resolveJobProviderForOwner matches the frozen
 * model name against the enabled connection's declared models).
 */
export const DOUBAO_SEEDREAM_5_0_PRO_GENERATION_PROFILE = seedreamProfile(
  "doubao-seedream-5-0-pro-260628",
  SEEDREAM_IMAGE_TIERS_4K,
);
export const DOUBAO_SEEDREAM_5_0_GENERATION_PROFILE = seedreamProfile(
  "doubao-seedream-5-0-260128",
  SEEDREAM_IMAGE_TIERS_4K,
);
export const DOUBAO_SEEDREAM_5_0_FLASH_GENERATION_PROFILE = seedreamProfile(
  "doubao-seedream-5-0-flash-260915",
  SEEDREAM_IMAGE_TIERS_2K,
);
export const DOUBAO_SEEDREAM_4_5_GENERATION_PROFILE = seedreamProfile(
  "doubao-seedream-4-5-251128",
  SEEDREAM_IMAGE_TIERS_4K,
);
export const DOUBAO_SEEDREAM_4_0_GENERATION_PROFILE = seedreamProfile(
  "doubao-seedream-4-0-250828",
  SEEDREAM_IMAGE_TIERS_4K,
);

/** All Doubao Seedream generation profiles for the creation-home resolver registry. */
export const DOUBAO_SEEDREAM_GENERATION_PROFILES: readonly GenerationCapabilityProfile[] = [
  DOUBAO_SEEDREAM_5_0_PRO_GENERATION_PROFILE,
  DOUBAO_SEEDREAM_5_0_GENERATION_PROFILE,
  DOUBAO_SEEDREAM_5_0_FLASH_GENERATION_PROFILE,
  DOUBAO_SEEDREAM_4_5_GENERATION_PROFILE,
  DOUBAO_SEEDREAM_4_0_GENERATION_PROFILE,
];

// ---------------------------------------------------------------------------
// Local ComfyUI (MiniMax H3 Config A) — creation-home generation profiles
// ---------------------------------------------------------------------------
//
// 2026-09-13: the creation-home composer previously offered ONLY the three
// cloud vendor profiles above, none of which had a configured connection —
// every image/video submission failed with capability_conflict or
// provider_unavailable. This is the SAME local ComfyUI deployment the legacy
// project production pages already dispatch to via `resolveJobProvider` +
// `dispatchJob` (apps/web/src/lib/server/workers.ts) — not a new transport,
// not the separate/unfinished `comfyui_local` admission scaffold above (that
// is a different in-progress feature — a real node/workflow probe gate — and
// is left untouched here).
//
// `modelName` intentionally carries a `:<comfyApiFileId>` suffix (the SAME
// convention `model_bindings` already uses, see workers.ts `parseModelSelection`)
// so the frozen attempt pins one exact registered ComfyUI workflow — never an
// ambiguous "most recently uploaded workflow of this kind" fallback. If the
// workflow is ever re-registered in Settings → ComfyUI, its id changes and
// these constants must be updated to match (identical caveat to model_bindings).

export const COMFYUI_GENERATION_PROVIDER_ID = "comfyui";
const COMFYUI_LOCAL_CHANNEL = "local_comfyui_workflow";
const COMFYUI_LOCAL_ENDPOINT = "local://comfyui/workflow";
const COMFYUI_LOCAL_RESPONSE_CONTRACT = "comfyui_local_dispatch";

/**
 * The deployment's canonical ComfyUI workflows (2026-09-24, Config A on the
 * Tailscale H3 server — see packages/providers/comfy-workflows/README.md).
 * The files are committed byte-for-byte as validated on the server; a
 * workflow's id is content-addressed (comfyWorkflowStableId(kind, name, json)),
 * so registering these exact files under these exact names on any
 * MarkArtLand instance yields exactly the ids pinned below.
 */
export const COMFYUI_LOCAL_WORKFLOW_FILES = [
  {
    key: "image",
    kind: "image",
    name: "MiniMax H3 Config A · 文生图",
    file: "h3-configA-t2i-api.json",
  },
  {
    key: "h3ConfigAT2v",
    kind: "video",
    name: "MiniMax H3 Config A · 文生视频",
    file: "h3-configA-t2v-api.json",
  },
  {
    key: "h3ConfigAI2v",
    kind: "video",
    name: "MiniMax H3 Config A · 图生视频",
    file: "h3-configA-i2v-api.json",
  },
  {
    key: "h3ConfigARef2va",
    kind: "video",
    name: "MiniMax H3 Config A · 多参考",
    file: "h3-configA-ref2va-api.json",
  },
] as const;

/** Registered `comfy_api_files` ids this deployment pins to (see the manifest above). */
export const COMFYUI_LOCAL_WORKFLOW_IDS = {
  image: "cwf_9f4be9f18d185bba",
  h3ConfigAT2v: "cwf_9dd4d011930123fe",
  h3ConfigAI2v: "cwf_ac71479c7b68ba6c",
  h3ConfigARef2va: "cwf_bedf35b0276603a7",
} as const;

/**
 * Image modality has no duration axis — every resolution entry still carries a
 * structurally valid (functionally unused) duration. 20260926 图片规格对齐即梦
 * (reference panel): the aspect set grows to the 即梦 ladder (adaptive 智能 +
 * 8 fixed ratios incl. 2:3 / 3:2) and the tiers become the 即梦 K ladder
 * 标清 1.5K / 高清 2K / 超清 4K. The local graph still renders at its trained
 * pixel area (~1 MP, see comfy.ts H3_MAX_PIXELS), so EVERY tier is delivered
 * through the ffmpeg still upscale to its real short edge
 * (apps/web creationHdUpscale.ts LOCAL_UPSCALED_IMAGE_TIERS) — a tier label
 * never promises pixels the pipeline does not produce.
 */
const COMFYUI_IMAGE_ASPECT_RATIOS = [
  "1:1",
  "3:4",
  "16:9",
  "4:3",
  "9:16",
  "2:3",
  "3:2",
  "21:9",
] as const;
const COMFYUI_IMAGE_RESOLUTION_DURATIONS = [
  { resolution: "1.5K", durationsSec: [1] },
  { resolution: "2K", durationsSec: [1] },
  { resolution: "4K", durationsSec: [1] },
];

function comfyuiImageMode(
  mode: "text" | "first" | "last",
): GenerationCapabilityProfile["modes"][number] {
  const inputs =
    mode === "text"
      ? []
      : mode === "first"
        ? [{ role: "first_frame" as const, min: 0, max: 1 }]
        : [{ role: "last_frame" as const, min: 0, max: 1 }];
  return {
    mode,
    endpoint: COMFYUI_LOCAL_ENDPOINT,
    inputs,
    maxMixedInputs: 1,
    aspect: { kind: "adaptive_or_fixed", values: [...COMFYUI_IMAGE_ASPECT_RATIOS] },
    resolutionDurations: COMFYUI_IMAGE_RESOLUTION_DURATIONS,
    audioOutput: "none",
    frameRatePolicies: ["provider_native"],
    economyMode: false,
  };
}

/** Local ComfyUI image workflow — text-to-image, optionally first/last-frame conditioned. */
export const COMFYUI_IMAGE_GENERATION_PROFILE: GenerationCapabilityProfile =
  GenerationCapabilityProfileSchema.parse({
    providerId: COMFYUI_GENERATION_PROVIDER_ID,
    modelName: `comfyui-image:${COMFYUI_LOCAL_WORKFLOW_IDS.image}`,
    profileVersion: "2026-09-comfyui-image-h3t2i",
    modality: "image",
    channel: COMFYUI_LOCAL_CHANNEL,
    responseContract: COMFYUI_LOCAL_RESPONSE_CONTRACT,
    modes: [comfyuiImageMode("text"), comfyuiImageMode("first"), comfyuiImageMode("last")],
  });

const H3_CONFIG_A_DURATIONS_SEC = Array.from({ length: 12 }, (_, index) => index + 4); // 4..15
// Local H3 renders at its trained pixel area (768×1344, see comfy.ts
// H3_MAX_PIXELS; `fitDimensions` scales larger requests back down):
// - 480P: a genuinely smaller render — the fast preview tier;
// - 768P: the native tier;
// - 2K: native render + ffmpeg upscale to a real 1440p short edge
//   (apps/web creationHdUpscale.ts). A native 2K pass needs the
//   Context-IR → 768P → Regenerate-2K pipeline, which is not deployed; the
//   composer labels this tier "768P 生成 + 超分" so it is never mistaken for it.
const H3_CONFIG_A_RESOLUTION_DURATIONS = [
  { resolution: "480P", durationsSec: H3_CONFIG_A_DURATIONS_SEC },
  { resolution: "768P", durationsSec: H3_CONFIG_A_DURATIONS_SEC },
  { resolution: "2K", durationsSec: H3_CONFIG_A_DURATIONS_SEC },
];
// H3 always renders audio+video in one pass (native, not an optional add-on) —
// see comfyAdapt.ts `isNativeAudioVideoOperation`.
const H3_CONFIG_A_AUDIO_OUTPUT = "always" as const;

/** MiniMax H3 Config A, text-to-video (its own graph — no first-frame input). */
export const COMFYUI_H3_CONFIG_A_T2V_GENERATION_PROFILE: GenerationCapabilityProfile =
  GenerationCapabilityProfileSchema.parse({
    providerId: COMFYUI_GENERATION_PROVIDER_ID,
    modelName: `comfyui-minimax-h3-configa-t2v:${COMFYUI_LOCAL_WORKFLOW_IDS.h3ConfigAT2v}`,
    profileVersion: "2026-09-comfyui-h3-configa-t2v",
    modality: "video",
    channel: COMFYUI_LOCAL_CHANNEL,
    responseContract: COMFYUI_LOCAL_RESPONSE_CONTRACT,
    modes: [
      {
        mode: "text",
        endpoint: COMFYUI_LOCAL_ENDPOINT,
        inputs: [],
        maxMixedInputs: 0,
        aspect: { kind: "adaptive_or_fixed", values: [...MINIMAX_ASPECT_RATIOS] },
        resolutionDurations: H3_CONFIG_A_RESOLUTION_DURATIONS,
        audioOutput: H3_CONFIG_A_AUDIO_OUTPUT,
        frameRatePolicies: ["provider_native", "24fps"],
        economyMode: false,
      },
    ],
  });

/**
 * MiniMax H3 Config A, image-to-video from one first frame. Text-only drafts
 * route to the dedicated t2v graph above: this graph's LoadImage needs a frame.
 */
export const COMFYUI_H3_CONFIG_A_I2V_GENERATION_PROFILE: GenerationCapabilityProfile =
  GenerationCapabilityProfileSchema.parse({
    providerId: COMFYUI_GENERATION_PROVIDER_ID,
    modelName: `comfyui-minimax-h3-configa-i2v:${COMFYUI_LOCAL_WORKFLOW_IDS.h3ConfigAI2v}`,
    profileVersion: "2026-09-comfyui-h3-configa-i2v-v3",
    modality: "video",
    channel: COMFYUI_LOCAL_CHANNEL,
    responseContract: COMFYUI_LOCAL_RESPONSE_CONTRACT,
    modes: [
      {
        mode: "first",
        endpoint: COMFYUI_LOCAL_ENDPOINT,
        inputs: [{ role: "first_frame", min: 1, max: 1 }],
        maxMixedInputs: 1,
        aspect: { kind: "adaptive_or_fixed", values: [...MINIMAX_ASPECT_RATIOS] },
        resolutionDurations: H3_CONFIG_A_RESOLUTION_DURATIONS,
        audioOutput: H3_CONFIG_A_AUDIO_OUTPUT,
        frameRatePolicies: ["provider_native", "24fps"],
        economyMode: false,
      },
    ],
  });

/** MiniMax H3 Config A, reference-conditioned: up to 9 identity/style images. */
export const COMFYUI_H3_CONFIG_A_REF2VA_GENERATION_PROFILE: GenerationCapabilityProfile =
  GenerationCapabilityProfileSchema.parse({
    providerId: COMFYUI_GENERATION_PROVIDER_ID,
    modelName: `comfyui-minimax-h3-configa-ref2va:${COMFYUI_LOCAL_WORKFLOW_IDS.h3ConfigARef2va}`,
    profileVersion: "2026-09-comfyui-h3-configa-ref2va-v3",
    modality: "video",
    channel: COMFYUI_LOCAL_CHANNEL,
    responseContract: COMFYUI_LOCAL_RESPONSE_CONTRACT,
    modes: [
      {
        mode: "reference",
        endpoint: COMFYUI_LOCAL_ENDPOINT,
        inputs: [{ role: "reference_image", min: 1, max: 9 }],
        maxMixedInputs: 9,
        aspect: { kind: "adaptive_or_fixed", values: [...MINIMAX_ASPECT_RATIOS] },
        resolutionDurations: H3_CONFIG_A_RESOLUTION_DURATIONS,
        audioOutput: H3_CONFIG_A_AUDIO_OUTPUT,
        frameRatePolicies: ["provider_native", "24fps"],
        economyMode: false,
      },
    ],
  });

/** All local-ComfyUI generation profiles for the creation-home resolver registry. */
export const COMFYUI_LOCAL_GENERATION_PROFILES: readonly GenerationCapabilityProfile[] = [
  COMFYUI_IMAGE_GENERATION_PROFILE,
  COMFYUI_H3_CONFIG_A_T2V_GENERATION_PROFILE,
  COMFYUI_H3_CONFIG_A_I2V_GENERATION_PROFILE,
  COMFYUI_H3_CONFIG_A_REF2VA_GENERATION_PROFILE,
];
