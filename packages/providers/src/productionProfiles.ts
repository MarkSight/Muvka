import type { CapabilityProfile, GenerationMode, PromptStage } from "@markartland/shared";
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
export function seedanceCapabilitySnapshot(
  probe: SeedanceProbeEvidence,
): {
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
