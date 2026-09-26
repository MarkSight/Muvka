import {
  type CreationModelCatalogEntry,
  creationModelFamilyFor,
  sortCatalog,
} from "@/lib/creationModelCatalog";
import { enabledProviderConfigsForOwner } from "@/lib/server/providerConfigResolution";
import { findVisibleProviderDefinition } from "@/lib/server/providerDefinitions";
import type { MarkArtLandDb } from "@markartland/db";
import {
  COMFYUI_LOCAL_GENERATION_PROFILES,
  DOUBAO_SEEDREAM_GENERATION_PROFILES,
  type GenerationProviderAvailabilityInput,
} from "@markartland/providers";
import {
  type GenerationCapabilityProfile,
  GenerationRecipeSchema,
  projectGenerationCapabilityForUi,
  resolutionShortEdge,
  validateGenerationRecipeCapability,
} from "@markartland/shared";

/**
 * Creation-home generation registry — the ONE list of capability profiles the
 * validate API, the submit API and the model catalog all read, so the composer
 * can never offer a combination the submit resolver would not consider.
 *
 * 2026-09-24: this round connects the local MiniMax H3 ComfyUI deployment
 * (Config A I2V + Ref2VA workflows) and the local ComfyUI image workflow.
 *
 * 2026-09-26: the cloud image extension connects the Ark Seedream models —
 * the same `doubao-seedream` builtin the legacy project pages already dispatch
 * through `dispatchJob` (openai_image synchronous surface). Availability is
 * resolved per user below, the catalog labels/defaults live in
 * lib/creationModelCatalog.ts, and the composer needs no change.
 *
 * Cloud extension point: the vendor profiles already exist in
 * @markartland/providers and the creation worker already has their transports
 * (`CREATION_VIDEO_TRANSPORT_BY_PROVIDER`: hailuo-minimax → minimax_video,
 * seedance-volcengine → seedance_ark). Enabling one is a single entry here, e.g.
 *   ...MINIMAX_GENERATION_PROFILES, ...SEEDANCE_GENERATION_PROFILES
 * — availability is resolved per user below, the catalog labels/defaults live
 * in lib/creationModelCatalog.ts, and the composer needs no change.
 */
const CREATION_CLOUD_PROFILE_EXTENSIONS: readonly GenerationCapabilityProfile[] = [
  ...DOUBAO_SEEDREAM_GENERATION_PROFILES,
];

export const CREATION_GENERATION_PROFILE_REGISTRY: readonly GenerationCapabilityProfile[] = [
  ...COMFYUI_LOCAL_GENERATION_PROFILES,
  ...CREATION_CLOUD_PROFILE_EXTENSIONS,
];

/**
 * Real availability, scoped to the signed-in user's own tier (personal →
 * system fallback — same precedence as every other job dispatch, see
 * docs/designs/2026-08-20-用户绑定LLM连接隔离.md). A registry provider is
 * "connected" only when it actually has an enabled provider_configs row for
 * this user.
 */
export function resolveCreationAvailability(
  db: MarkArtLandDb,
  userId: string,
): GenerationProviderAvailabilityInput[] {
  const enabled = new Set(
    enabledProviderConfigsForOwner(db, userId).map((entry) => entry.config.providerId),
  );
  return [
    ...new Set(CREATION_GENERATION_PROFILE_REGISTRY.map((profile) => profile.providerId)),
  ].map((providerId) => ({
    providerId,
    state: enabled.has(providerId) ? ("connected" as const) : ("unavailable" as const),
  }));
}

/**
 * The composer's model catalog: every registry profile's UI projection plus
 * its family, deployment badge, per-user availability and recommended
 * defaults. Read-only; never probes providers.
 *
 * Each row carries the family's display label (and the backing provider's
 * name) so the composer's model dropdown renders ONE row per family
 * ("MiniMax H3", "ComfyUI 图像", "Seedance 2.5") instead of one row per raw
 * profile id (20260926 反馈).
 */
export function buildCreationModelCatalog(
  db: MarkArtLandDb,
  userId: string,
): CreationModelCatalogEntry[] {
  const availability = new Map(
    resolveCreationAvailability(db, userId).map((entry) => [entry.providerId, entry.state]),
  );
  return sortCatalog(
    CREATION_GENERATION_PROFILE_REGISTRY.map((profile) => {
      const capability = projectGenerationCapabilityForUi(profile);
      // A provider the user registered themselves is "visible" to them only;
      // an unknown id falls back to the raw id, never to a foreign name.
      const providerName =
        findVisibleProviderDefinition(db, userId, profile.providerId)?.name ?? profile.providerId;
      const family = creationModelFamilyFor(capability, providerName);
      return {
        capability,
        familyId: family.id,
        familyLabel: family.label,
        familyProviderName: providerName,
        deployment: family.deployment,
        availability: availability.get(profile.providerId) ?? "unavailable",
        rank: family.rank,
        recommended: family.recommended,
        tierNotes: family.tierNotes,
      };
    }),
  );
}

function nearestTier(tiers: readonly string[], resolution: string): string | undefined {
  const target = resolutionShortEdge(resolution);
  return [...tiers].sort(
    (left, right) =>
      Math.abs(resolutionShortEdge(left) - target) - Math.abs(resolutionShortEdge(right) - target),
  )[0];
}

/**
 * Moves a FROZEN recipe's output spec onto the registry's current tiers so
 * history stays derivable after a profile correction (2026-09-24: local H3
 * "2K" rendered as 768P anyway; local image `adaptive`/`1024x1024` rendered as
 * 9:16 × 720p). Resolution snaps to the nearest declared short edge, an
 * unsupported aspect falls back to 9:16 (what the legacy compile produced),
 * an unsupported duration to the nearest legal one. Inputs, prompt, mode and
 * selection are never touched; a recipe already legal somewhere is returned
 * as-is.
 */
export function conformLegacyCreationOutput(
  recipe: Record<string, unknown>,
): Record<string, unknown> {
  const parsed = GenerationRecipeSchema.safeParse(recipe);
  if (!parsed.success) return recipe;
  const draft = parsed.data;
  const modeCapabilities = CREATION_GENERATION_PROFILE_REGISTRY.filter(
    (profile) => profile.modality === draft.modality,
  ).flatMap((profile) => {
    const mode = profile.modes.find((entry) => entry.mode === draft.mode);
    return mode ? [{ profile, mode }] : [];
  });
  const first = modeCapabilities[0];
  if (!first) return recipe;
  const outputCodes = new Set([
    "aspect_unsupported",
    "resolution_unsupported",
    "duration_unsupported",
  ]);
  const legalSomewhere = modeCapabilities.some(({ profile }) =>
    validateGenerationRecipeCapability({ recipe: draft, profile }).every(
      (conflict) => !outputCodes.has(conflict.code),
    ),
  );
  if (legalSomewhere) return recipe;
  const { mode } = first;
  const aspects =
    mode.aspect.kind === "fixed" || mode.aspect.kind === "adaptive_or_fixed"
      ? mode.aspect.values
      : [];
  const current = draft.modality === "video" ? draft.output.video : draft.output.image;
  const aspectLegal =
    mode.aspect.kind === "adaptive" || mode.aspect.kind === "input_derived"
      ? current.aspect === "adaptive"
      : aspects.includes(current.aspect) ||
        (mode.aspect.kind === "adaptive_or_fixed" && current.aspect === "adaptive");
  const aspect = aspectLegal
    ? current.aspect
    : aspects.length === 0
      ? "adaptive"
      : aspects.includes("9:16")
        ? "9:16"
        : (aspects[0] ?? current.aspect);
  const tiers = mode.resolutionDurations.map((entry) => entry.resolution);
  const resolution = tiers.includes(current.resolution)
    ? current.resolution
    : (nearestTier(tiers, current.resolution) ?? current.resolution);
  if (draft.modality === "image") {
    return { ...draft, output: { image: { ...draft.output.image, aspect, resolution } } };
  }
  const durations =
    mode.resolutionDurations.find((entry) => entry.resolution === resolution)?.durationsSec ?? [];
  const wanted = draft.output.video.durationSec;
  const durationSec = durations.includes(wanted)
    ? wanted
    : ([...durations].sort((a, b) => Math.abs(a - wanted) - Math.abs(b - wanted))[0] ?? wanted);
  return {
    ...draft,
    output: { video: { ...draft.output.video, aspect, resolution, durationSec } },
  };
}
