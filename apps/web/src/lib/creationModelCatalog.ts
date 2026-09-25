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
    deployment: "local",
    rank: 10,
    recommended: { aspect: "9:16", resolution: "768P", durationSec: 5 },
    tierNotes: { "480P": "draft", "768P": "native", "2K": "upscaled" },
    matches: (providerId, modelName) =>
      providerId === "comfyui" && modelName.startsWith("comfyui-minimax-h3"),
  },
  {
    id: "comfyui-image-local",
    deployment: "local",
    rank: 10,
    recommended: { aspect: "9:16", resolution: "768P" },
    tierNotes: { "480P": "draft", "768P": "native" },
    matches: (providerId, modelName) =>
      providerId === "comfyui" && modelName.startsWith("comfyui-image"),
  },
  {
    id: "minimax-h3-cloud",
    deployment: "cloud",
    rank: 20,
    recommended: { aspect: "9:16", resolution: "768P", durationSec: 5 },
    tierNotes: { "768P": "native", "2K": "hd" },
    matches: (providerId, modelName) =>
      providerId === "hailuo-minimax" && modelName === "MiniMax-H3",
  },
  {
    id: "minimax-h3-max-cloud",
    deployment: "cloud",
    rank: 21,
    recommended: { aspect: "9:16", resolution: "768P", durationSec: 5 },
    tierNotes: { "480P": "draft", "768P": "native" },
    matches: (providerId, modelName) =>
      providerId === "hailuo-minimax" && modelName === "MiniMax-H3-Max",
  },
  {
    id: "seedance-2-5",
    deployment: "cloud",
    rank: 30,
    recommended: { aspect: "9:16", resolution: "720p", durationSec: 5 },
    tierNotes: { "480p": "draft", "720p": "native", "1080p": "hd" },
    matches: (providerId, modelName) =>
      providerId === "seedance-volcengine" && modelName.startsWith("doubao-seedance-2-5"),
  },
  {
    id: "seedance-2-0",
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

/** Family metadata for a concrete profile; unknown profiles form their own family. */
export function creationModelFamilyFor(
  capability: Pick<CatalogCapability, "providerId" | "modelName" | "modality">,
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
    deployment: capability.providerId === "comfyui" ? "local" : "cloud",
    rank: 99,
    tierNotes: {},
    recommended:
      capability.modality === "video"
        ? { aspect: "9:16", resolution: "720p", durationSec: 5 }
        : { aspect: "9:16", resolution: "768P" },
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
