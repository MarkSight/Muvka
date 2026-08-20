import type { DeliverySpecProfile } from "./deliverySpecPolicy";

/** Stable delivery dimensions. They describe delivery fan-out, never an experiment axis. */
export const DELIVERY_ASPECT_RATIOS = ["16:9", "9:16"] as const;
export type DeliveryAspectRatio = (typeof DELIVERY_ASPECT_RATIOS)[number];

/** Native generation remains the default; reframing is always an explicit choice. */
export const DELIVERY_MODES = ["native_generate", "master_reframe"] as const;
export type DeliveryMode = (typeof DELIVERY_MODES)[number];

export type DeliveryProfileId = "delivery-landscape-hd" | "delivery-portrait-hd";

export interface DeliveryFrameSize {
  width: number;
  height: number;
}

/** Normalized insets let a later reframe owner recompute a safe area at any output size. */
export interface DeliverySafeArea {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface DeliveryProfile {
  id: DeliveryProfileId;
  version: "1";
  aspectRatio: DeliveryAspectRatio;
  resolution: DeliveryFrameSize;
  safeArea: DeliverySafeArea;
  /** The only media-policy binding for this delivery target. */
  spec: DeliverySpecProfile;
}

export type MasterReframeQuality = "sufficient" | "insufficient" | "unknown";
export type MasterReframeGateStatus = "pass" | "manual" | "unchecked" | "stale" | "fail";

export interface MasterReframeSource {
  quality: MasterReframeQuality;
  gateStatus: MasterReframeGateStatus;
}

export interface ResolveDeliveryProfileInput {
  profileId: string;
  /** Missing mode intentionally resolves to the legacy native-generation path. */
  mode?: string | null;
  /** Required only for the explicit master-reframe path. */
  master?: MasterReframeSource | null;
}

export interface ResolvedDeliveryProfile {
  profile: DeliveryProfile;
  mode: DeliveryMode;
}

const REQUIRED_VIDEO = { required: true, codecs: ["h264", "hevc"] } as const;
const REQUIRED_AUDIO = {
  required: true,
  codecs: ["aac"],
  channels: { min: 2, max: 2 },
} as const;
const REQUIRED_SUBTITLES = { required: true, validateCues: true } as const;

const LANDSCAPE_SPEC: DeliverySpecProfile = {
  id: "delivery-landscape-hd",
  version: "1",
  container: ["mp4", "mov"],
  video: {
    ...REQUIRED_VIDEO,
    resolution: { width: { min: 1920, max: 1920 }, height: { min: 1080, max: 1080 } },
    displayAspectRatio: { value: 16 / 9, tolerance: 0.001 },
    sampleAspectRatio: { value: 1, tolerance: 0.001 },
  },
  audio: REQUIRED_AUDIO,
  subtitles: REQUIRED_SUBTITLES,
};

const PORTRAIT_SPEC: DeliverySpecProfile = {
  id: "delivery-portrait-hd",
  version: "1",
  container: ["mp4", "mov"],
  video: {
    ...REQUIRED_VIDEO,
    resolution: { width: { min: 1080, max: 1080 }, height: { min: 1920, max: 1920 } },
    displayAspectRatio: { value: 9 / 16, tolerance: 0.001 },
    sampleAspectRatio: { value: 1, tolerance: 0.001 },
  },
  audio: REQUIRED_AUDIO,
  subtitles: REQUIRED_SUBTITLES,
};

/**
 * Channel targets are data, rather than duplicated conditionals in export, UI, and reframe code.
 * Safe-area values preserve the established overlay margins for each delivery aspect.
 */
export const DELIVERY_PROFILES: Readonly<Record<DeliveryProfileId, DeliveryProfile>> = {
  "delivery-landscape-hd": {
    id: "delivery-landscape-hd",
    version: "1",
    aspectRatio: "16:9",
    resolution: { width: 1920, height: 1080 },
    safeArea: { left: 0.08, right: 0.08, top: 0.08, bottom: 0.08 },
    spec: LANDSCAPE_SPEC,
  },
  "delivery-portrait-hd": {
    id: "delivery-portrait-hd",
    version: "1",
    aspectRatio: "9:16",
    resolution: { width: 1080, height: 1920 },
    safeArea: { left: 0.08, right: 0.08, top: 0.1, bottom: 0.1 },
    spec: PORTRAIT_SPEC,
  },
};

function isDeliveryMode(value: string): value is DeliveryMode {
  return (DELIVERY_MODES as readonly string[]).includes(value);
}

function isDeliveryProfileId(value: string): value is DeliveryProfileId {
  return Object.hasOwn(DELIVERY_PROFILES, value);
}

/** Resolves the one configurable profile owner and fails closed for an unknown target. */
export function deliveryProfile(profileId: string): DeliveryProfile {
  if (!isDeliveryProfileId(profileId)) throw new Error("delivery_profile_unknown");
  return DELIVERY_PROFILES[profileId];
}

/** Returns the configured target for a supported output aspect, or no target for non-delivery ratios. */
export function deliveryProfileForAspect(aspectRatio: string): DeliveryProfile | null {
  return (
    Object.values(DELIVERY_PROFILES).find((profile) => profile.aspectRatio === aspectRatio) ?? null
  );
}

/**
 * Keeps legacy native generation as the default. Reframing may only consume a source already
 * judged sufficient by its quality owner and whose delivery gate has not failed.
 */
export function resolveDeliveryProfile(
  input: ResolveDeliveryProfileInput,
): ResolvedDeliveryProfile {
  const profile = deliveryProfile(input.profileId);
  const mode = input.mode ?? "native_generate";
  if (!isDeliveryMode(mode)) throw new Error("delivery_mode_invalid");
  if (mode === "master_reframe") {
    if (!input.master || input.master.quality !== "sufficient") {
      throw new Error("delivery_master_quality_insufficient");
    }
    if (input.master.gateStatus === "fail") throw new Error("delivery_master_gate_failed");
  }
  return { profile, mode };
}
