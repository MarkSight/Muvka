/**
 * Creation-home model catalog (首页生成卡 · 模型目录).
 *
 * Isomorphic (server builds it, the composer renders it): a *family* is what
 * a creator picks — "MiniMax H3 · 本地" — while the resolver works on concrete
 * capability profiles (the local H3 family is two ComfyUI workflows: I2V for
 * text/first-frame, Ref2VA for multi-reference). The composer groups profiles
 * by family, derives the mode list from the family's union, and pins the
 * family's profile that serves the current mode.
 *
 * Cloud families (MiniMax H3/H3-Max cloud, Seedance 2.x) are declared here
 * already so enabling them is a registry change only (see
 * lib/server/creationGenerationRegistry.ts): their labels, deployment badge
 * and recommended defaults are ready, the composer needs no new branching.
 */

import type { GenerationModality, projectGenerationCapabilityForUi } from "@markartland/shared";

export type CatalogCapability = ReturnType<typeof projectGenerationCapabilityForUi>;

export type CreationModelDeployment = "local" | "cloud";
export type CreationModelAvailability = "connected" | "degraded" | "unavailable";

/** Defaults a family starts from — real production values, not format fallbacks. */
export interface CreationModelRecommendation {
  aspect: string;
  resolution: string;
  /** Video only. */
  durationSec?: number;
}

/**
 * What a resolution tier means for this family, shown under the tier:
 * draft = fast preview, native = the model's own tier, hd = native high
 * definition, upscaled = native render + upscale to the tier (local 2K).
 */
export type ResolutionTierNote = "draft" | "native" | "hd" | "upscaled";

export interface CreationModelCatalogEntry {
  capability: CatalogCapability;
  familyId: string;
  /**
   * Display name of the family ("MiniMax H3" / "ComfyUI 图像" / "Seedance 2.5")
   * — what the composer's model dropdown shows as ONE row per family
   * (20260926 反馈: 模型一栏只显示一个模型总称). Localized server-side so the
   * client never has to derive a brand name from a raw profile id.
   */
  familyLabel: string;
  /** Provider display name backing the family (fallback for unknown families). */
  familyProviderName: string;
  deployment: CreationModelDeployment;
  availability: CreationModelAvailability;
  /** Lower ranks first inside a modality (the composer's default pick). */
  rank: number;
  recommended: CreationModelRecommendation;
  tierNotes: Record<string, ResolutionTierNote>;
}

export interface CreationModelCatalogResponse {
  models: CreationModelCatalogEntry[];
}

interface FamilyDeclaration {
  id: string;
  /**
   * Display name of the whole family — the ONE label the composer's model
   * dropdown shows for every profile the family bundles (a runtime picker
   * would otherwise print raw profile ids like
   * `comfyui:comfyui-minimax-h3-configa-ref2va:cwf_…`).
   */
  label: string;
  deployment: CreationModelDeployment;
  rank: number;
  recommended: CreationModelRecommendation;
  tierNotes: Record<string, ResolutionTierNote>;
  matches: (providerId: string, modelName: string) => boolean;
}

/*
 * Comic-drama production defaults: vertical 9:16 (the project default ratio,
 * DEFAULT_VIDEO_RATIO) and a 5 s shot — inside every family's legal window.
 */
const FAMILY_DECLARATIONS: readonly FamilyDeclaration[] = [
  {
    id: "minimax-h3-local",
    label: "MiniMax H3",
    deployment: "local",
    rank: 10,
    recommended: { aspect: "9:16", resolution: "768P", durationSec: 5 },
    tierNotes: { "480P": "draft", "768P": "native", "2K": "upscaled" },
    matches: (providerId, modelName) =>
      providerId === "comfyui" && modelName.startsWith("comfyui-minimax-h3"),
  },
  {
    id: "comfyui-image-local",
    label: "ComfyUI 图像",
    deployment: "local",
    rank: 10,
    // 20260926 图片规格对齐即梦: K ladder 标清 1.5K / 高清 2K / 超清 4K, default
    // 高清 2K (the reference panel's selected tier); every tier is the native
    // render + ffmpeg still upscale (LOCAL_UPSCALED_IMAGE_TIERS).
    recommended: { aspect: "9:16", resolution: "2K" },
    tierNotes: { "1.5K": "upscaled", "2K": "upscaled", "4K": "upscaled" },
    matches: (providerId, modelName) =>
      providerId === "comfyui" && modelName.startsWith("comfyui-image"),
  },
  {
    // 20260926: the Ark Seedream builtin (openai_image) joined the creation
    // registry — the family bundles every declared Seedream model profile.
    id: "doubao-seedream-image",
    label: "Seedream 图像",
    deployment: "cloud",
    rank: 20,
    recommended: { aspect: "9:16", resolution: "2K" },
    tierNotes: { "1K": "draft", "2K": "native", "4K": "hd" },
    matches: (providerId, modelName) =>
      providerId === "doubao-seedream" && modelName.startsWith("doubao-seedream-"),
  },
  {
    id: "minimax-h3-cloud",
    label: "MiniMax H3（云端）",
    deployment: "cloud",
    rank: 20,
    recommended: { aspect: "9:16", resolution: "768P", durationSec: 5 },
    tierNotes: { "768P": "native", "2K": "hd" },
    matches: (providerId, modelName) =>
      providerId === "hailuo-minimax" && modelName === "MiniMax-H3",
  },
  {
    id: "minimax-h3-max-cloud",
    label: "MiniMax H3-Max",
    deployment: "cloud",
    rank: 21,
    recommended: { aspect: "9:16", resolution: "768P", durationSec: 5 },
    tierNotes: { "480P": "draft", "768P": "native" },
    matches: (providerId, modelName) =>
      providerId === "hailuo-minimax" && modelName === "MiniMax-H3-Max",
  },
  {
    id: "seedance-2-5",
    label: "Seedance 2.5",
    deployment: "cloud",
    rank: 30,
    recommended: { aspect: "9:16", resolution: "720p", durationSec: 5 },
    tierNotes: { "480p": "draft", "720p": "native", "1080p": "hd" },
    matches: (providerId, modelName) =>
      providerId === "seedance-volcengine" && modelName.startsWith("doubao-seedance-2-5"),
  },
  {
    id: "seedance-2-0",
    label: "Seedance 2.0",
    deployment: "cloud",
    rank: 31,
    recommended: { aspect: "9:16", resolution: "720p", durationSec: 5 },
    tierNotes: { "480p": "draft", "720p": "native", "1080p": "hd" },
    matches: (providerId, modelName) =>
      providerId === "seedance-volcengine" && modelName.startsWith("doubao-seedance-2-0"),
  },
];

/** Families the i18n dictionary has a display label for. */
export const KNOWN_CREATION_MODEL_FAMILIES = FAMILY_DECLARATIONS.map((family) => family.id);

/**
 * Family metadata for a concrete profile; unknown (self-registered) profiles
 * form their own family. `providerName` is required for those: the fallback
 * label is built from it instead of the raw profile id.
 */
export function creationModelFamilyFor(
  capability: Pick<CatalogCapability, "providerId" | "modelName" | "modality">,
  providerName = capability.providerId,
): Omit<FamilyDeclaration, "matches"> {
  const declared = FAMILY_DECLARATIONS.find((family) =>
    family.matches(capability.providerId, capability.modelName),
  );
  if (declared) {
    const { matches: _matches, ...meta } = declared;
    return meta;
  }
  return {
    id: `${capability.providerId}:${capability.modelName}`,
    label: `${providerName} · ${capability.modelName}`,
    deployment: capability.providerId === "comfyui" ? "local" : "cloud",
    rank: 99,
    tierNotes: {},
    recommended:
      capability.modality === "video"
        ? { aspect: "9:16", resolution: "720p", durationSec: 5 }
        : { aspect: "9:16", resolution: "2K" },
  };
}

/** Deterministic catalog order: connected first, then family rank, then modality. */
export function sortCatalog(entries: readonly CreationModelCatalogEntry[]) {
  const availabilityOrder: Record<CreationModelAvailability, number> = {
    connected: 0,
    degraded: 1,
    unavailable: 2,
  };
  return [...entries].sort(
    (left, right) =>
      availabilityOrder[left.availability] - availabilityOrder[right.availability] ||
      left.rank - right.rank ||
      left.capability.profileRef.localeCompare(right.capability.profileRef),
  );
}

export function catalogForModality(
  entries: readonly CreationModelCatalogEntry[],
  modality: GenerationModality,
): CreationModelCatalogEntry[] {
  return entries.filter((entry) => entry.capability.modality === modality);
}

/**
 * The composer's visible catalog (20260926 可见性规则): a model family shows
 * in the dropdown iff its provider connection is enabled for this user —
 * availability !== "unavailable". (`degraded` still counts as enabled.)
 *
 * The shell runs the raw `GET /api/generations/catalog` response through this
 * ONCE, before it feeds the dropdown, the boot recommendation, the reconcile
 * path and the capability projection — so a disabled model can neither be
 * offered nor stay pinned, and the trigger can never disagree with the menu.
 */
export function visibleCreationCatalog(
  entries: readonly CreationModelCatalogEntry[],
): CreationModelCatalogEntry[] {
  return entries.filter((entry) => entry.availability !== "unavailable");
}
