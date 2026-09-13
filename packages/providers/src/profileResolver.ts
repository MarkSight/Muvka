import {
  type GenerationCapabilityConflict,
  type GenerationCapabilityProfile,
  GenerationCapabilityProfileSchema,
  type GenerationRecipe,
  normalizeGenerationRecipe,
  validateGenerationRecipeCapability,
} from "@markartland/shared";
import { z } from "zod";

export const GenerationProviderAvailabilitySchema = z
  .object({
    providerId: z.string().trim().min(1),
    state: z.enum(["connected", "degraded", "unavailable"]),
    qualityScore: z.number().finite().default(0),
    costScore: z.number().finite().nonnegative().default(0),
    speedScore: z.number().finite().default(0),
  })
  .strict();
export type GenerationProviderAvailability = z.infer<typeof GenerationProviderAvailabilitySchema>;
export type GenerationProviderAvailabilityInput = z.input<
  typeof GenerationProviderAvailabilitySchema
>;

export type GenerationProfileResolutionTrace = {
  profileRef: string;
  stage: "capability" | "availability" | "pin" | "ranking";
  outcome: "accepted" | "rejected" | "selected";
  reasons: readonly string[];
};

export type ResolvedGenerationProfile = {
  profile: GenerationCapabilityProfile;
  availability: GenerationProviderAvailability;
};

export type GenerationProfileResolution =
  | {
      ok: true;
      normalizedRecipe: GenerationRecipe;
      chosen: ResolvedGenerationProfile;
      alternatives: ResolvedGenerationProfile[];
      trace: GenerationProfileResolutionTrace[];
    }
  | {
      ok: false;
      normalizedRecipe: GenerationRecipe;
      conflicts: Array<{
        profileRef: string;
        conflicts: GenerationCapabilityConflict[];
      }>;
      trace: GenerationProfileResolutionTrace[];
    };

function profileRef(profile: GenerationCapabilityProfile): string {
  return `${profile.providerId}:${profile.modelName}:${profile.profileVersion}`;
}

function compareResolvedProfiles(
  modality: GenerationRecipe["modality"],
  left: ResolvedGenerationProfile,
  right: ResolvedGenerationProfile,
): number {
  const minimaxPreference = (entry: ResolvedGenerationProfile) =>
    modality === "video" &&
    entry.profile.providerId.toLowerCase().includes("minimax") &&
    entry.profile.modelName.toLowerCase().startsWith("minimax-h3")
      ? 1
      : 0;
  // Within the H3 family the base model stays the default pick; -Max is an
  // explicit upgrade, never an automatic substitution.
  const h3BasePreference = (entry: ResolvedGenerationProfile) =>
    entry.profile.modelName.toLowerCase() === "minimax-h3" ? 1 : 0;
  const health = (entry: ResolvedGenerationProfile) =>
    entry.availability.state === "connected" ? 1 : 0;
  return (
    minimaxPreference(right) - minimaxPreference(left) ||
    h3BasePreference(right) - h3BasePreference(left) ||
    health(right) - health(left) ||
    right.availability.qualityScore - left.availability.qualityScore ||
    left.availability.costScore - right.availability.costScore ||
    right.availability.speedScore - left.availability.speedScore ||
    profileRef(left.profile).localeCompare(profileRef(right.profile))
  );
}

/** Pure, deterministic resolution. Callers provide current account/health/cost facts. */
export function resolveGenerationProfile(input: {
  recipe: GenerationRecipe;
  profiles: readonly GenerationCapabilityProfile[];
  availability: readonly GenerationProviderAvailabilityInput[];
  inputFacts?: ReadonlyArray<{ mediaVersionId: string; durationSec?: number }>;
}): GenerationProfileResolution {
  const normalizedRecipe = normalizeGenerationRecipe(input.recipe);
  const profiles = input.profiles.map((profile) =>
    GenerationCapabilityProfileSchema.parse(profile),
  );
  const availabilityByProvider = new Map(
    input.availability.map((entry) => {
      const parsed = GenerationProviderAvailabilitySchema.parse(entry);
      return [parsed.providerId, parsed] as const;
    }),
  );
  const trace: GenerationProfileResolutionTrace[] = [];
  const conflicts: Array<{ profileRef: string; conflicts: GenerationCapabilityConflict[] }> = [];
  const capable: GenerationCapabilityProfile[] = [];

  for (const profile of profiles) {
    const ref = profileRef(profile);
    const profileConflicts = validateGenerationRecipeCapability({
      recipe: normalizedRecipe,
      profile,
      inputFacts: input.inputFacts,
    });
    if (profileConflicts.length > 0) {
      conflicts.push({ profileRef: ref, conflicts: profileConflicts });
      trace.push({
        profileRef: ref,
        stage: "capability",
        outcome: "rejected",
        reasons: profileConflicts.map((entry) => entry.code),
      });
      continue;
    }
    capable.push(profile);
    trace.push({ profileRef: ref, stage: "capability", outcome: "accepted", reasons: [] });
  }

  const available: ResolvedGenerationProfile[] = [];
  for (const profile of capable) {
    const ref = profileRef(profile);
    const account = availabilityByProvider.get(profile.providerId);
    if (!account || account.state === "unavailable") {
      trace.push({
        profileRef: ref,
        stage: "availability",
        outcome: "rejected",
        reasons: [account ? "provider_unavailable" : "provider_connection_missing"],
      });
      continue;
    }
    available.push({ profile, availability: account });
    trace.push({
      profileRef: ref,
      stage: "availability",
      outcome: "accepted",
      reasons: account.state === "degraded" ? ["provider_degraded"] : [],
    });
  }

  let eligible = available;
  const selection = normalizedRecipe.selection;
  if (selection.policy === "pinned" && "providerId" in selection) {
    const { providerId, modelName } = selection;
    eligible = available.filter(
      (entry) => entry.profile.providerId === providerId && entry.profile.modelName === modelName,
    );
    for (const entry of available) {
      const selected = eligible.includes(entry);
      trace.push({
        profileRef: profileRef(entry.profile),
        stage: "pin",
        outcome: selected ? "accepted" : "rejected",
        reasons: selected ? [] : ["not_user_pinned_profile"],
      });
    }
  }

  if (eligible.length === 0) {
    return { ok: false, normalizedRecipe, conflicts, trace };
  }

  const ranked = [...eligible].sort((left, right) =>
    compareResolvedProfiles(normalizedRecipe.modality, left, right),
  );
  const [chosen, ...alternatives] = ranked;
  if (!chosen) {
    return { ok: false, normalizedRecipe, conflicts, trace };
  }
  trace.push({
    profileRef: profileRef(chosen.profile),
    stage: "ranking",
    outcome: "selected",
    reasons:
      normalizedRecipe.modality === "video" &&
      chosen.profile.providerId.toLowerCase().includes("minimax") &&
      chosen.profile.modelName.toLowerCase().startsWith("minimax-h3")
        ? ["minimax_h3_video_preference"]
        : ["quality_cost_speed_order"],
  });
  return { ok: true, normalizedRecipe, chosen, alternatives, trace };
}
